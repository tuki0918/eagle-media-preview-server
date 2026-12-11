const net = require("net");
const tls = require("tls");
const { LocalApiNoAnswerError, TailscaleAccessError, openLocalApi } = require("./tailscaleAccess.cjs");
const { classifyPort, normalizeDnsName, otherServePorts, parseServeConfig, sameServeConfig, withMapping, withTarget, withoutMapping } = require("./tailscaleServe.cjs");
const { externalUrlIsSet, normalizeExternalUrl, tailscaleNameOrigin } = require("./externalUrl.cjs");

import type { AccessOptions, AccessRefusal, AllowedBuild, LocalApi } from "./tailscaleAccess.cjs";
import type { JsonObject, ParsedServeConfig, PortState, ServeConfig } from "./tailscaleServe.cjs";
import type { TLSSocket, ConnectionOptions } from "tls";

// The Tailscale forwarding line, the Serve switch and the connection check (design §8.1–§8.3).
//
// - Reading never writes. read() makes one consistent read and returns a View: the forwarding line
//   for port P, "Also forwarded" ports, and the actions the user may take from it.
// - Each action is an Offer bound to the read it came from (§8.3 "Bound target"): identity, F, P,
//   the classification with its root target n, the viewer port and E0. act(offer) is the only
//   thing that sends POST serve-config, and only for an offer this read issued. It re-reads,
//   compares every part, and sends at most one POST with If-Match: E0.
// - Nothing here is called by the server's start, stop, quit or crash (owner decision 9).
// - One queue: reads, actions and checks run one at a time, in the order called.

/** Why the line can't read Tailscale and the panel shows the copy commands (§8.0 "Scope"). */
type CopyReason = AccessRefusal | "multiple_accounts" | "not_connected" | "account_changed";

/**
 * Reasons that put this Mac on the copy path (the HTTPS address field, review s6d-1 finding 3): the
 * plugin can't use LocalAPI here by design, so they last. Anything else, `unconfirmed` (signature,
 * credential, refused credential, an unexpected answer, no answer), `not_connected` and
 * `account_changed`, is a failed read on the verified path: a start goes without the external route
 * and the reason is shown.
 */
const COPY_PATH_REASONS: ReadonlySet<CopyReason> = new Set(["not_macos", "not_installed", "app_store", "not_allowlisted", "not_admin", "multiple_accounts"]);

function onCopyPath(reason: CopyReason) {
  return COPY_PATH_REASONS.has(reason);
}

/** The server as the forwarding line needs it: its configured port, whether it listens, the address. */
interface ServerState {
  port: number;
  /** The port the plugin's own viewer listens on now, or null when it isn't running. */
  listeningPort: number | null;
  externalUrl: string;
  /**
   * The viewer runs without the saved address as its route (it started while Tailscale's name
   * couldn't be used, review s6d-1 finding 5): nothing creates or moves a mapping to it, and Check
   * isn't offered, until a restart. Turning a mapping off is still offered.
   */
  withoutRoute?: boolean;
}

/** The saved settings the switch depends on. */
interface SavedSettings {
  port: number;
  externalUrl: string;
}

/**
 * Runs `task` with the saved settings read under the shared settings lock, held until `task`
 * returns: no settings store in any process saves meanwhile (design §4.4).
 */
type Locked = <T>(task: (saved: SavedSettings) => Promise<T>) => Promise<T>;

/**
 * Runs the final decision and the POST while this server's listener can't change (the plugin's
 * manager queue, S2). `current()` reads the settings and the listener at that moment; `locked`
 * binds the saved settings to the POST's dispatch.
 */
type Settled = <T>(task: (current: () => Promise<ServerState>, locked: Locked) => Promise<T>) => Promise<T>;

type ProbeResult = "accepted" | "refused" | "unknown";

/** The §7.1 table, one code per row. */
type LineCode =
  | "off"
  | "on"
  | "on_stopped"
  | "on_listener"
  | "other_port"
  | "null_config"
  | "funnel"
  | "services"
  | "unknown_keys"
  | "foreground"
  | "other_settings";

type ActionKind = "turn_on" | "turn_off" | "move";

interface BoundTarget {
  profileId: string;
  nodeId: string;
  /** F, normalized: this Mac's verified Tailscale name at the read. */
  host: string;
  /** P. */
  servePort: number;
  state: PortState;
  /** n, the mapping's root target, when there is one. */
  targetPort: number | null;
  /** <port> for Turn on and Move: this server's configured port when the offer was made. */
  viewerPort: number | null;
  /** E0. */
  etag: string;
}

interface Offer {
  readonly action: ActionKind;
  /** The dialog the button opens before act() (§7.5): D14 for null, D8 for another port. D7 is S6b's first-use dialog. */
  readonly confirm: "D14" | "D8" | null;
  /**
   * "configured": from the line for the configured address (or, with no address, this Mac's name on
   * 443). "old_address": from read({ externalUrl }) for an address being given up (D12, D15); only
   * Turn off is offered there.
   */
  readonly scope: "configured" | "old_address";
  readonly bound: Readonly<BoundTarget>;
}

interface CheckOffer {
  readonly bound: Readonly<{ profileId: string; nodeId: string; host: string; servePort: number; viewerPort: number; address: string; origin: string }>;
}

interface ForwardingLine {
  code: LineCode;
  style: "normal" | "warning" | "error";
  servePort: number;
  /** n for "on"/"other_port". */
  targetPort: number | null;
  /** The display probe on n, when the server doesn't hold n. */
  listener: ProbeResult | null;
  offers: Offer[];
}

type View =
  /**
   * `verified`: the plugin's verified access opened (S6d): this Mac reads its name from Tailscale,
   * so the HTTPS address field is not shown and the reason is a next step, not the copy path.
   */
  | { available: false; reason: CopyReason; commands: CopyCommands; verified?: boolean }
  | {
    available: true;
    /** `origin`: this Mac's address on 443, canonical, from a validated name (what the switch saves). */
    identity: { profileId: string; nodeId: string; dnsName: string; origin: string };
    /** The matched allowlist pair, for diagnostics (G1 item 12). */
    build: AllowedBuild | null;
    /** The address the line is for: the configured HTTPS address, else this Mac's name on 443. */
    address: { host: string; servePort: number; origin: string };
    /** The address names this Mac. Turn on, Move and the check need it saved and matching. */
    addressMatches: boolean;
    /** HTTPS Certificates are on for this Mac (§6 step 4'). Turn on and Move need it. */
    httpsReady: boolean;
    addressSet: boolean;
    forwarding: ForwardingLine;
    alsoForwarded: Array<{ servePort: number; origin: string; offer: Offer | null }>;
    check: CheckOffer | null;
    commands: CopyCommands;
  };

/**
 * What one click did (D10 rows, §7.5), by the stage it reached:
 * - before any POST: `stale`, `refused`;
 * - the POST answered: `not_changed` (412), `failed` (refused or another error status), then the
 *   after-check: `done`, `account_changed`, `unexpected_after`, or `applied_unverified` when
 *   Tailscale accepted the write but the settings couldn't be read back;
 * - the POST got no answer: `no_answer` with a trustworthy read of now, or `unknown_applied`.
 * No result is followed by a second POST.
 */
type ActResult =
  | { kind: "done"; view: View }
  | { kind: "stale"; view: View; reoffer: Offer | null }
  | { kind: "refused"; reason: CopyReason | "port_in_use" | "port_unknown" | "https_off"; view: View }
  | { kind: "not_changed"; view: View }
  | { kind: "failed"; view: View }
  | { kind: "no_answer"; view: View }
  | { kind: "unknown_applied"; view: View }
  | { kind: "account_changed"; view: View }
  | { kind: "unexpected_after"; view: View }
  | { kind: "applied_unverified"; view: View };

type CheckOutcome = "ok" | "no_answer" | "certificate" | "another_server" | "address_mismatch" | "not_offered";

interface CheckHandle {
  challenge: string;
  /** This viewer accepted this challenge on its external route, once. */
  accepted(): boolean;
  cancel(): void;
}

interface CopyCommands {
  /** The copy-path command (owner decision 7: no --bg; keep the window open). Null when the saved address can't be read. */
  serve: string | null;
  /** Always there. */
  status: string;
  /** Only for a `--bg` mapping made by hand (§7.4). Null when the saved address can't be read. */
  handMadeOff: string | null;
  appStoreCli: string;
}

interface ForwardingOptions {
  serverState: () => Promise<ServerState>;
  /**
   * Default: no serialization; `current()` and `locked` read serverState again. The plugin passes
   * the manager's queue and the settings lock (forwardingServerFromManager).
   */
  settled?: Settled;
  access?: AccessOptions;
  /** Replaces openLocalApi (tests). */
  openAccess?: () => Promise<LocalApi>;
  platform?: string;
  probe?: (port: number) => Promise<ProbeResult>;
  /** The challenge from the viewer that serves `origin` on `port` now (the manager's beginConnectionCheck). */
  beginCheck?: (target: { origin: string; port: number }) => CheckHandle | null;
  checkConnect?: (options: ConnectionOptions) => TLSSocket;
  checkCa?: string;
  checkDeadlineMs?: number;
}

const PROBE_DEADLINE_MS = 1000;
const CHECK_DEADLINE_MS = 8000;
const CHECK_RESPONSE_LIMIT = 1024;
const STATUS_COMMAND = "tailscale serve status --json";
const APP_STORE_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

function copyCommands(servePort: number | null, port: number | null): CopyCommands {
  return {
    serve: servePort !== null && port !== null ? `tailscale serve --https=${servePort} --set-path=/ http://127.0.0.1:${port}` : null,
    status: STATUS_COMMAND,
    handMadeOff: servePort !== null ? `tailscale serve --bg --https=${servePort} --set-path=/ off` : null,
    appStoreCli: APP_STORE_CLI,
  };
}

/** The origin of a saved address, "" when there is none or it can't be read. */
function originOfAddress(externalUrl: string): string {
  if (!externalUrlIsSet(externalUrl)) return "";
  try {
    return normalizeExternalUrl(externalUrl).origin as string;
  } catch {
    return "";
  }
}

/** P of the saved address: 443 without an address or a port, null when it can't be read. */
function savedServePort(externalUrl: string): number | null {
  if (!externalUrlIsSet(externalUrl)) return 443;
  try {
    return normalizeExternalUrl(externalUrl).authority.port ?? 443;
  } catch {
    return null;
  }
}

/** The one source of the copy-path commands (§7.4): from the settings when they can be read. */
function commandsFor(server: ServerState | null): CopyCommands {
  if (!server) return copyCommands(null, null);
  return copyCommands(savedServePort(server.externalUrl), server.port);
}

/**
 * One connect to 127.0.0.1:<port> that sends nothing (§8.3 step 3): refused, accepted, or unknown
 * (no result within the deadline, or any other error).
 */
function probePort(port: number, deadlineMs = PROBE_DEADLINE_MS): Promise<ProbeResult> {
  // Not a port anything can listen on: unknown on every platform, never "refused" (Linux answers
  // ECONNREFUSED for port 0, which would read as free).
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve("unknown");
  return new Promise((resolveProbe) => {
    let settled = false;
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (result: ProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(result);
    };
    const timer = setTimeout(() => finish("unknown"), deadlineMs);
    socket.once("connect", () => finish("accepted"));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED" ? "refused" : "unknown"));
  });
}

/** The Mac's own Tailscale IP for the check: CGNAT IPv4 first, then the Tailscale ULA IPv6 (§8.2). */
function chooseCheckAddress(ips: unknown): string | null {
  if (!Array.isArray(ips)) return null;
  const strings = ips.filter((ip): ip is string => typeof ip === "string");
  const v4 = strings.find((ip) => {
    if (net.isIPv4(ip) !== true) return false;
    const [a, b] = ip.split(".").map(Number);
    return a === 100 && b >= 64 && b <= 127;
  });
  if (v4) return v4;
  return strings.find((ip) => net.isIPv6(ip) === true && ip.toLowerCase().startsWith("fd7a:115c:a1e0:")) ?? null;
}

const CERTIFICATE_ERRORS = new Set([
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

/**
 * §8.2: the request is written by hand on the verified TLS socket, only after secureConnect with
 * `authorized === true`. On any error or deadline before that, the socket is destroyed and nothing
 * is written, so the challenge is never sent. At most 1 KiB is read; only the status line counts.
 */
function sendCheckRequest({ address, servePort, host, challenge, connect = tls.connect, ca, deadlineMs = CHECK_DEADLINE_MS }: {
  address: string; servePort: number; host: string; challenge: string; connect?: (options: ConnectionOptions) => TLSSocket; ca?: string; deadlineMs?: number;
}): Promise<{ kind: "status"; status: number } | { kind: "certificate" } | { kind: "no_answer" }> {
  return new Promise((resolveCheck) => {
    let settled = false;
    const socket = connect({ host: address, port: servePort, servername: host, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"], ...(ca ? { ca } : {}) });
    type Result = Awaited<ReturnType<typeof sendCheckRequest>>;
    const finish = (result: Result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveCheck(result);
    };
    const timer = setTimeout(() => finish({ kind: "no_answer" }), deadlineMs);
    socket.once("secureConnect", () => {
      if (socket.authorized !== true) {
        finish({ kind: "certificate" });
        return;
      }
      const authority = servePort === 443 ? host : `${host}:${servePort}`;
      socket.write(`GET /api/connection-check HTTP/1.1\r\nHost: ${authority}\r\nX-EMPS-Check: ${challenge}\r\nConnection: close\r\n\r\n`);
    });
    let received = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]).subarray(0, CHECK_RESPONSE_LIMIT);
      const text = received.toString("latin1");
      const end = text.indexOf("\r\n");
      if (end >= 0) {
        const match = /^HTTP\/1\.[01] ([0-9]{3})(?: |$)/.exec(text.slice(0, end));
        finish(match ? { kind: "status", status: Number(match[1]) } : { kind: "no_answer" });
      } else if (received.length >= CHECK_RESPONSE_LIMIT) {
        finish({ kind: "no_answer" });
      }
    });
    socket.once("error", (error: NodeJS.ErrnoException) => finish(CERTIFICATE_ERRORS.has(String(error.code)) ? { kind: "certificate" } : { kind: "no_answer" }));
    socket.once("close", () => finish({ kind: "no_answer" }));
  });
}

/**
 * `httpsReady`: this Mac's name is in the status's CertDomains (HTTPS Certificates on, §6 step 4').
 * `origin`: https://<dnsName> on 443 in the address grammar's canonical form; the name passed
 * tailscaleNameOrigin, so it is a valid Tailscale host name (review s6d-3 finding 3).
 */
interface Identity { profileId: string; nodeId: string; dnsName: string; origin: string; ips: unknown; httpsReady: boolean }

type ConsistentRead =
  | { ok: true; identity: Identity; parsed: ParsedServeConfig; etag: string | null }
  | { ok: false; reason: CopyReason; display?: CopyReason };

/**
 * A refusal: `reason` decides what a write's after-check reports (D10, decision 13), in the order
 * approved in S6a. `display` is what the panel's status line says instead, when it differs: a Mac
 * whose Tailscale isn't Running is "not connected" whatever its account list says (S6c 5).
 */
type Refusal = { reason: CopyReason; display?: CopyReason };

function jsonBody(response: { status: number; body: Buffer }): unknown {
  if (response.status !== 200) throw new TailscaleAccessError("unconfirmed", "Tailscale answered with an error");
  try {
    return JSON.parse(response.body.toString("utf8"));
  } catch {
    throw new TailscaleAccessError("unconfirmed", "Tailscale's answer wasn't JSON");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Identity: `profiles/`, `profiles/current`, `status` (§8.3 "Consistent read" steps 1 and 3). */
async function readIdentity(api: LocalApi): Promise<Identity | Refusal> {
  const profiles = jsonBody(await api.request("profiles"));
  const current = jsonBody(await api.request("currentProfile"));
  const status = jsonBody(await api.request("status"));
  if (!Array.isArray(profiles) || !isRecord(current) || !isRecord(status)) return { reason: "unconfirmed" };
  const self = status.Self;
  const connected = status.BackendState === "Running" && isRecord(self);
  // A signed-out Mac has no profile: shown as not connected, still refused as before (Hammer S6c 4).
  const accounts: Refusal = connected ? { reason: "multiple_accounts" } : { reason: "multiple_accounts", display: "not_connected" };
  if (profiles.length !== 1) return accounts;
  const only = profiles[0];
  const profileId = isRecord(only) && typeof only.ID === "string" ? only.ID : "";
  if (!profileId || current.ID !== profileId) return accounts;
  if (!connected) return { reason: "not_connected" };
  if (typeof self.ID !== "string" || !self.ID || typeof self.DNSName !== "string" || !self.DNSName) return { reason: "not_connected" };
  const dnsName = normalizeDnsName(self.DNSName);
  // A name outside the address grammar (or not a Tailscale name) is a failed read: nothing built from
  // it can reach the settings, a mapping or the panel.
  const origin = tailscaleNameOrigin(dnsName);
  if (!origin) return { reason: "unconfirmed" };
  const certDomains = Array.isArray(status.CertDomains) ? status.CertDomains.filter((entry): entry is string => typeof entry === "string").map(normalizeDnsName) : [];
  return { profileId, nodeId: self.ID, dnsName, origin, ips: self.TailscaleIPs, httpsReady: certDomains.includes(dnsName) };
}

function sameIdentity(a: Identity, b: Identity) {
  return a.profileId === b.profileId && a.nodeId === b.nodeId && a.dnsName === b.dnsName;
}

/** Identity, serve-config with its ETag, identity again; the read is discarded if they differ. */
async function consistentRead(api: LocalApi): Promise<ConsistentRead> {
  const first = await readIdentity(api);
  if ("reason" in first) return { ok: false, ...first };
  const response = await api.request("getServeConfig");
  if (response.status !== 200) throw new TailscaleAccessError("unconfirmed", "Tailscale answered with an error");
  const header = response.headers.etag;
  const etag = typeof header === "string" && /^[0-9a-f]{64}$/.test(header) ? header : null;
  const parsed = parseServeConfig(response.body.toString("utf8"));
  const second = await readIdentity(api);
  if ("reason" in second) return { ok: false, ...second };
  if (!sameIdentity(first, second)) return { ok: false, reason: "account_changed" };
  // A certificate name missing from either status read blocks creating a mapping.
  return { ok: true, identity: { ...second, httpsReady: first.httpsReady && second.httpsReady }, parsed, etag };
}

function lineStyle(code: LineCode): ForwardingLine["style"] {
  if (code === "on_listener") return "error";
  if (code === "other_port") return "warning";
  return "normal";
}

function originOf(host: string, servePort: number) {
  return `https://${host}${servePort === 443 ? "" : `:${servePort}`}`;
}

/** This Mac's Tailscale name as a server start uses it (S6d, design note in impl-s6d.md). */
type NameRead =
  | { kind: "name"; dnsName: string; origin: string }
  | { kind: "unusable"; reason: "not_connected" | "https_off" | "unconfirmed" | "account_changed" }
  | { kind: "copy"; reason: CopyReason };

/**
 * Reads this Mac's DNS name with the plugin's verified access: `profiles/`, `profiles/current` and
 * `status`, twice, GETs only. A name is used only when it is the one account, Running, and in
 * CertDomains in both reads, with the same account, device and name: a switch during the read is
 * `account_changed` (review s6d-1 finding 4). The origin is then https://<name> on 443. Only a
 * copy-path reason (COPY_PATH_REASONS: App Store, an unlisted app or daemon, Windows, not an admin,
 * more than one account) answers "copy", where the saved address is used as it is; every other
 * failure is "unusable" (finding 3).
 */
function createTailscaleNameReader({ access = {}, openAccess, platform = process.platform }: { access?: AccessOptions; openAccess?: () => Promise<LocalApi>; platform?: string } = {}) {
  const open = openAccess ?? (() => openLocalApi({ platform, ...access }));
  const refused = (reason: CopyReason): NameRead => onCopyPath(reason) ? { kind: "copy", reason }
    : { kind: "unusable", reason: reason === "not_connected" || reason === "account_changed" ? reason : "unconfirmed" };
  return async function readName(): Promise<NameRead> {
    if (platform !== "darwin") return { kind: "copy", reason: "not_macos" };
    try {
      const api = await open();
      const first = await readIdentity(api);
      if ("reason" in first) return refused(first.display ?? first.reason);
      const second = await readIdentity(api);
      // The first read was one account: anything else now is a change during the read.
      if ("reason" in second) return refused(second.reason === "multiple_accounts" && !second.display ? "account_changed" : second.display ?? second.reason);
      if (!sameIdentity(first, second)) return { kind: "unusable", reason: "account_changed" };
      if (!first.httpsReady || !second.httpsReady) return { kind: "unusable", reason: "https_off" };
      return { kind: "name", dnsName: second.dnsName, origin: second.origin };
    } catch (error) {
      // An access refusal before or during a request (an unlisted daemon answers with its header).
      return refused(error instanceof TailscaleAccessError ? (error as InstanceType<typeof TailscaleAccessError>).reason : "unconfirmed");
    }
  };
}

function createTailscaleForwarding({
  serverState,
  settled = (task) => task(serverState, async (inner) => inner(await serverState())),
  access = {},
  openAccess,
  platform = process.platform,
  probe = probePort,
  beginCheck = () => null,
  checkConnect,
  checkCa,
  checkDeadlineMs,
}: ForwardingOptions) {
  const issued = new WeakSet<object>();
  const open = openAccess ?? (() => openLocalApi({ platform, ...access }));

  let chain: Promise<unknown> = Promise.resolve();
  function queued<T>(task: () => Promise<T>): Promise<T> {
    const run = chain.then(task);
    chain = run.catch(() => {});
    return run;
  }

  function issue<T extends object>(value: T): T {
    const frozen = Object.freeze(value);
    issued.add(frozen);
    return frozen;
  }

  function addressFor(server: ServerState, identity: Identity, override?: { externalUrl?: string }) {
    const raw = override?.externalUrl ?? server.externalUrl;
    if (externalUrlIsSet(raw)) {
      try {
        const { authority } = normalizeExternalUrl(raw);
        const servePort = authority.port ?? 443;
        return { host: authority.host, servePort, origin: originOf(authority.host, servePort), addressSet: true, addressMatches: authority.host === identity.dnsName };
      } catch {
        // An invalid address is the start check's to report; nothing writes for it.
        return { host: identity.dnsName, servePort: 443, origin: originOf(identity.dnsName, 443), addressSet: true, addressMatches: false };
      }
    }
    return { host: identity.dnsName, servePort: 443, origin: originOf(identity.dnsName, 443), addressSet: false, addressMatches: false };
  }

  /**
   * Which buttons a line may have (§8.1, §8.3; review round 1 finding 6):
   * - creating a mapping to this server (Turn on, Move) needs the configured address, naming this Mac;
   * - Turn off, the cleanup, needs only this Mac's verified name F and the P shown: also with
   *   Tailscale mode off (no address), and for an old address being given up (D12, D15). An address
   *   that names another host has no buttons: its mapping can't be matched to this Mac.
   */
  function permissions(address: ReturnType<typeof addressFor>, scope: Offer["scope"]) {
    return {
      canCreate: scope === "configured" && address.addressSet && address.addressMatches,
      canCleanup: !address.addressSet || address.addressMatches,
    };
  }

  async function lineFor(read: Extract<ConsistentRead, { ok: true }>, servePort: number, server: ServerState, allowed: { canCreate: boolean; canCleanup: boolean }, scope: Offer["scope"]): Promise<ForwardingLine> {
    const { identity, parsed, etag } = read;
    const classification = classifyPort(parsed, servePort, identity.dnsName, server.port);
    const n = classification.targetPort;
    let listener: ProbeResult | null = null;
    // The display probe: only on the mapping's port, and only when this server doesn't hold it.
    if (n !== null && server.listeningPort !== n) listener = await probe(n);
    const code: LineCode = classification.state === "on"
      ? (server.listeningPort === n ? "on" : listener === "accepted" ? "on_listener" : "on_stopped")
      : classification.state;
    const bound = (viewerPort: number | null): Readonly<BoundTarget> => Object.freeze({
      profileId: identity.profileId,
      nodeId: identity.nodeId,
      host: identity.dnsName,
      servePort,
      state: classification.state,
      targetPort: n,
      viewerPort,
      etag: etag!,
    });
    const offers: Offer[] = [];
    if (etag) {
      const offer = (action: ActionKind, confirm: Offer["confirm"], viewerPort: number | null) => offers.push(issue({ action, confirm, scope, bound: bound(viewerPort) }));
      if (allowed.canCreate && classification.state === "off") offer("turn_on", null, server.port);
      if (allowed.canCreate && classification.state === "null_config") offer("turn_on", "D14", server.port);
      if (allowed.canCleanup && classification.state === "on") offer("turn_off", null, null);
      if (classification.state === "other_port") {
        // Change… (D8): Turn off always where cleanup is allowed; Move only where a mapping to this
        // server may be created (mode on, the address naming this Mac).
        if (allowed.canCleanup) offer("turn_off", "D8", null);
        if (allowed.canCreate) offer("move", "D8", server.port);
      }
    }
    return { code, style: lineStyle(code), servePort, targetPort: n, listener, offers };
  }

  async function viewFrom(read: ConsistentRead, server: ServerState, build: AllowedBuild | null, override?: { externalUrl?: string }): Promise<View> {
    if (!read.ok) {
      const reason = read.display ?? read.reason;
      return { available: false, reason, commands: commandsFor(server), verified: !onCopyPath(reason) };
    }
    const scope: Offer["scope"] = override ? "old_address" : "configured";
    const address = addressFor(server, read.identity, override);
    const permitted = permissions(address, scope);
    // Nothing that creates a mapping is offered until HTTPS Certificates are on (§6 step 4').
    // Nor while the running viewer doesn't answer on the address (finding 5).
    const allowed = { ...permitted, canCreate: permitted.canCreate && read.identity.httpsReady && !server.withoutRoute };
    const forwarding = await lineFor(read, address.servePort, server, allowed, scope);
    const alsoForwarded: Extract<View, { available: true }>["alsoForwarded"] = [];
    if (read.parsed.ok) {
      for (const other of otherServePorts(read.parsed.config, address.servePort)) {
        const line = await lineFor(read, other, server, { canCreate: false, canCleanup: allowed.canCleanup }, scope);
        if (line.code !== "on" && line.code !== "on_stopped" && line.code !== "on_listener") continue;
        alsoForwarded.push({ servePort: other, origin: originOf(read.identity.dnsName, other), offer: line.offers.find((offer) => offer.action === "turn_off") ?? null });
      }
    }
    const checkAddress = chooseCheckAddress(read.identity.ips);
    const check = forwarding.code === "on" && allowed.canCreate && server.listeningPort === server.port && checkAddress
      ? issue({ bound: Object.freeze({ profileId: read.identity.profileId, nodeId: read.identity.nodeId, host: read.identity.dnsName, servePort: address.servePort, viewerPort: server.port, address: checkAddress, origin: address.origin }) })
      : null;
    return {
      available: true,
      identity: { profileId: read.identity.profileId, nodeId: read.identity.nodeId, dnsName: read.identity.dnsName, origin: read.identity.origin },
      build,
      address: { host: address.host, servePort: address.servePort, origin: address.origin },
      addressMatches: address.addressMatches,
      httpsReady: read.identity.httpsReady,
      addressSet: address.addressSet,
      forwarding,
      alsoForwarded,
      check,
      // Port-specific commands only for an address that parses (savedServePort), as in an
      // unavailable view: the 443 above is a display fallback for an invalid one.
      commands: commandsFor(override?.externalUrl !== undefined ? { ...server, externalUrl: override.externalUrl } : server),
    };
  }

  async function currentServer(): Promise<ServerState | null> {
    try {
      return await serverState();
    } catch {
      return null;
    }
  }

  async function unavailable(reason: CopyReason, server?: ServerState | null): Promise<View> {
    return { available: false, reason, commands: commandsFor(server === undefined ? await currentServer() : server), verified: !onCopyPath(reason) };
  }

  function refusalReason(error: unknown): CopyReason {
    return error instanceof TailscaleAccessError ? (error as InstanceType<typeof TailscaleAccessError>).reason : "unconfirmed";
  }

  /** Opens access and makes one consistent read; never writes. */
  async function readNow(override?: { externalUrl?: string }): Promise<View> {
    if (platform !== "darwin") return unavailable("not_macos");
    let api: LocalApi;
    try {
      api = await open();
    } catch (error) {
      return unavailable(refusalReason(error));
    }
    try {
      const read = await consistentRead(api);
      return await viewFrom(read, await serverState(), api.build, override);
    } catch (error) {
      return await unavailable(refusalReason(error));
    }
  }

  function planned(action: ActionKind, config: ServeConfig, bound: BoundTarget): JsonObject {
    if (action === "turn_on") return withMapping(config, bound.servePort, bound.host, bound.viewerPort!);
    if (action === "move") return withTarget(config as JsonObject, bound.servePort, bound.host, bound.viewerPort!);
    return withoutMapping(config as JsonObject, bound.servePort, bound.host);
  }

  /** The same choice in a fresh view, when it still applies (D14 or D8 shown again with new values). */
  function reofferFrom(view: View, offer: Offer): Offer | null {
    if (!view.available) return null;
    const lines = offer.action === "turn_off"
      ? [view.forwarding, ...view.alsoForwarded.map((entry) => ({ servePort: entry.servePort, offers: entry.offer ? [entry.offer] : [] }))].filter((line) => line.servePort === offer.bound.servePort)
      // Turn on and Move go to the configured address as it is now, whatever P was offered.
      : [view.forwarding];
    for (const line of lines) {
      const again = line.offers.find((entry) => entry.action === offer.action);
      if (again && again.confirm === offer.confirm && again.bound.state === offer.bound.state) return again;
    }
    return null;
  }

  type Decision =
    | { stage: "preflight"; result: "stale" | "refused"; reason?: CopyReason | "port_in_use" | "port_unknown" | "https_off"; server: ServerState }
    | { stage: "answered"; status: number; expected: JsonObject }
    | { stage: "unanswered"; expected: JsonObject }
    | { stage: "refused_answer"; reason: CopyReason };

  async function actNow(offer: Offer): Promise<ActResult> {
    if (!issued.has(offer)) throw new Error("This action wasn't offered by a Tailscale read");
    const bound = offer.bound;
    const creates = offer.action !== "turn_off";
    // Views after the click are for the configured address, except a cleanup offered for an old one.
    const override = offer.scope === "old_address" ? { externalUrl: originOf(bound.host, bound.servePort) } : undefined;
    if (platform !== "darwin") return { kind: "refused", reason: "not_macos", view: await unavailable("not_macos") };
    let api: LocalApi;
    try {
      api = await open();
    } catch (error) {
      const reason = refusalReason(error);
      return { kind: "refused", reason, view: await unavailable(reason) };
    }
    const viewOf = async (read: ConsistentRead) => viewFrom(read, await serverState(), api.build, override);

    // Preflight: nothing is sent until every part of the bound target matches.
    let read: ConsistentRead;
    let decision: Decision;
    try {
      read = await consistentRead(api);
      const fresh = read;
      decision = await settled(async (current, locked): Promise<Decision> => {
        // The server's settings and listener now, after the consistent read; they can't change
        // until the POST has its answer.
        const server = await current();
        if (!fresh.ok) return { stage: "preflight", result: fresh.reason === "account_changed" ? "stale" : "refused", reason: fresh.reason, server };
        const now = classifyPort(fresh.parsed, bound.servePort, bound.host, server.port);
        const configured = addressFor(server, fresh.identity);
        const matches = fresh.identity.profileId === bound.profileId
          && fresh.identity.nodeId === bound.nodeId
          && fresh.identity.dnsName === bound.host
          && fresh.etag === bound.etag
          && fresh.parsed.ok
          && now.state === bound.state
          && now.targetPort === bound.targetPort
          // Turn on and Move: to this server's port at the configured address, both as confirmed.
          && (!creates || (server.port === bound.viewerPort && configured.addressSet && configured.addressMatches && configured.servePort === bound.servePort && !server.withoutRoute));
        if (!matches) return { stage: "preflight", result: "stale", server };
        // §6 step 4': no certificate for this Mac's name, nothing is written.
        if (creates && !fresh.identity.httpsReady) return { stage: "preflight", result: "refused", reason: "https_off", server };
        // Turn on step 3, Move step 1: the port must be free when this server doesn't hold it now.
        if (creates && server.listeningPort !== bound.viewerPort) {
          const result = await probe(bound.viewerPort!);
          if (result !== "refused") return { stage: "preflight", result: "refused", reason: result === "accepted" ? "port_in_use" : "port_unknown", server };
        }
        const expected = planned(offer.action, (fresh.parsed as Extract<ParsedServeConfig, { ok: true }>).config, bound);
        // The settings as saved now, under the settings lock, held until the POST's answer: another
        // settings store (the panel, the CLI) may have saved during the probe, and none can save
        // between this comparison and the POST. Nothing is sent when they differ from what the
        // decision used, or when the lock can't be had (another window is saving).
        // The POST's stage, once it was sent: an error releasing the lock afterwards can't undo it.
        let sent: Decision | null = null;
        const dispatch = async (): Promise<Decision> => {
          try {
            const response = await api.request("setServeConfig", { body: JSON.stringify(expected), ifMatch: bound.etag });
            return { stage: "answered", status: response.status, expected };
          } catch (error) {
            if (error instanceof TailscaleAccessError) return { stage: "refused_answer", reason: refusalReason(error) };
            return { stage: "unanswered", expected };
          }
        };
        try {
          return await locked(async (saved): Promise<Decision> => {
            if (saved.port !== server.port || saved.externalUrl !== server.externalUrl) {
              return { stage: "preflight", result: "stale", server: { ...server, port: saved.port, externalUrl: saved.externalUrl } };
            }
            // The one POST of this click.
            sent = { stage: "unanswered", expected };
            sent = await dispatch();
            return sent;
          });
        } catch {
          // After the POST went out (closing the lock failed), its stage stands; before it, nothing was sent.
          if (sent) return sent;
          return { stage: "preflight", result: "stale", server };
        }
      });
    } catch (error) {
      const reason = refusalReason(error);
      return { kind: "refused", reason, view: await unavailable(reason) };
    }

    if (decision.stage === "preflight") {
      const view = await viewFrom(read, decision.server, api.build, override);
      if (decision.result === "stale") return { kind: "stale", view, reoffer: reofferFrom(view, offer) };
      return { kind: "refused", reason: decision.reason!, view };
    }
    // Tailscale answered with a refusal (401, 403, an unlisted daemon): the write wasn't taken.
    if (decision.stage === "refused_answer") return { kind: "failed", view: await unavailable(decision.reason) };
    if (decision.stage === "unanswered") {
      // Only a trustworthy read of now may be shown; otherwise nobody knows.
      try {
        // Trustworthy: the same kind of read as the decision's, with a Serve config it can parse.
        const after = await consistentRead(api);
        if (after.ok && after.parsed.ok) return { kind: "no_answer", view: await viewOf(after) };
        return { kind: "unknown_applied", view: await unavailable(after.ok ? "unconfirmed" : after.display ?? after.reason) };
      } catch (error) {
        return { kind: "unknown_applied", view: await unavailable(refusalReason(error)) };
      }
    }
    if (decision.status === 412) return { kind: "not_changed", view: await readNow(override) };
    if (decision.status < 200 || decision.status > 299) return { kind: "failed", view: await readNow(override) };
    // Tailscale accepted the write. After-check: the same account, the change exactly as planned,
    // everything else unchanged. A failure to read back keeps the accepted status.
    try {
      const after = await consistentRead(api);
      if (!after.ok) {
        // The result is classed by the reason; the view shows what a read of the same state shows.
        const view = await unavailable(after.display ?? after.reason);
        return after.reason === "account_changed" || after.reason === "multiple_accounts" ? { kind: "account_changed", view } : { kind: "applied_unverified", view };
      }
      const afterView = await viewOf(after);
      if (after.identity.profileId !== bound.profileId || after.identity.nodeId !== bound.nodeId || after.identity.dnsName !== bound.host) return { kind: "account_changed", view: afterView };
      if (!after.parsed.ok || !sameServeConfig(after.parsed.config, decision.expected)) return { kind: "unexpected_after", view: afterView };
      return { kind: "done", view: afterView };
    } catch (error) {
      return { kind: "applied_unverified", view: await unavailable(refusalReason(error)) };
    }
  }

  async function checkNow(offer: CheckOffer): Promise<{ outcome: CheckOutcome; view: View }> {
    if (!issued.has(offer)) throw new Error("This check wasn't offered by a Tailscale read");
    const bound = offer.bound;
    // Profile, forwarding and the configured address are checked again at the click.
    const view = await readNow();
    const fresh = view.available ? view.check : null;
    const same = fresh
      && fresh.bound.profileId === bound.profileId && fresh.bound.nodeId === bound.nodeId
      && fresh.bound.host === bound.host && fresh.bound.servePort === bound.servePort
      && fresh.bound.viewerPort === bound.viewerPort && fresh.bound.origin === bound.origin;
    if (!fresh || !same) return { outcome: "not_offered", view };
    // The challenge comes from the viewer serving this address on this port, or there is no check.
    const handle = beginCheck({ origin: bound.origin, port: bound.viewerPort });
    if (!handle) return { outcome: "not_offered", view };
    try {
      const answer = await sendCheckRequest({ address: fresh.bound.address, servePort: bound.servePort, host: bound.host, challenge: handle.challenge, connect: checkConnect, ca: checkCa, deadlineMs: checkDeadlineMs });
      if (answer.kind !== "status") return { outcome: answer.kind, view };
      if (answer.status === 421) return { outcome: "address_mismatch", view };
      return { outcome: answer.status === 204 && handle.accepted() ? "ok" : "another_server", view };
    } finally {
      handle.cancel();
    }
  }

  return {
    /**
     * The forwarding line and its offers for the configured address. `override.externalUrl` reads it
     * for an address being given up (D12, D15): only Turn off is offered there.
     */
    read: (override?: { externalUrl?: string }) => queued(() => readNow(override)),
    /** The only write: one click on Turn on, Turn off or Move, for an offer from read(). */
    act: (offer: Offer) => queued(() => actNow(offer)),
    /** Check connection (§8.2), for view.check. */
    checkConnection: (offer: CheckOffer) => queued(() => checkNow(offer)),
    /**
     * The display probe again on the line's port n, without any Tailscale request (§7.1: every 10 s
     * while the panel is open). Returns the line with the new listener result.
     */
    refreshProbe: (view: View) => queued(async (): Promise<View> => {
      if (!view.available || view.forwarding.targetPort === null) return view;
      const server = await serverState();
      const n = view.forwarding.targetPort;
      const listener = server.listeningPort === n ? null : await probe(n);
      let code = view.forwarding.code;
      if (code === "on" || code === "on_stopped" || code === "on_listener") code = server.listeningPort === n ? "on" : listener === "accepted" ? "on_listener" : "on_stopped";
      return { ...view, forwarding: { ...view.forwarding, code, style: lineStyle(code), listener } };
    }),
  };
}

interface ManagerForForwarding {
  status(): Promise<{ state: string; port: number; settings: { port: number; externalUrl: string }; activeOrigin?: string | null }>;
  whileSettled<T>(task: (current: () => Promise<ServerState>, locked: Locked) => Promise<T>): Promise<T>;
  beginConnectionCheck(target: { origin: string; port: number }): CheckHandle | null;
}

/** The forwarding line's view of the plugin's server manager: display state, its queue, the check. */
function forwardingServerFromManager(manager: ManagerForForwarding) {
  return {
    serverState: async (): Promise<ServerState> => {
      const status = await manager.status();
      const running = status.state === "running";
      // A manager without activeOrigin (older) serves the saved address.
      const withoutRoute = running && Boolean(status.settings.externalUrl) && typeof status.activeOrigin === "string" && status.activeOrigin !== originOfAddress(status.settings.externalUrl);
      return { port: status.settings.port, listeningPort: running ? status.port : null, externalUrl: status.settings.externalUrl, withoutRoute };
    },
    settled: ((task) => manager.whileSettled(task)) as Settled,
    beginCheck: (target: { origin: string; port: number }) => manager.beginConnectionCheck(target),
  };
}

module.exports = {
  chooseCheckAddress,
  commandsFor,
  copyCommands,
  createTailscaleForwarding,
  createTailscaleNameReader,
  probePort,
  forwardingServerFromManager,
  sendCheckRequest,
};

export type { ActResult, CheckHandle, CheckOffer, CheckOutcome, CopyCommands, CopyReason, ForwardingLine, LineCode, NameRead, Offer, ServerState, Settled, View };
