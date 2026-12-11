const net = require("net");
const tls = require("tls");
const { LocalApiNoAnswerError, TailscaleAccessError, openLocalApi } = require("./tailscaleAccess.cjs");
const { classifyPort, normalizeDnsName, otherServePorts, parseServeConfig, sameServeConfig, withMapping, withTarget, withoutMapping } = require("./tailscaleServe.cjs");
const { externalUrlIsSet, normalizeExternalUrl } = require("./externalUrl.cjs");

import type { AccessOptions, AccessRefusal, LocalApi } from "./tailscaleAccess.cjs";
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

/** The server as the forwarding line needs it: its configured port, whether it listens, the address. */
interface ServerState {
  port: number;
  /** The port the plugin's own viewer listens on now, or null when it isn't running. */
  listeningPort: number | null;
  externalUrl: string;
}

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
  /** F, normalized. */
  host: string;
  /** P. */
  servePort: number;
  state: PortState;
  /** n, the mapping's root target, when there is one. */
  targetPort: number | null;
  /** <port> for Turn on and Move: this server's port when the offer was made. */
  viewerPort: number | null;
  /** E0. */
  etag: string;
}

interface Offer {
  readonly action: ActionKind;
  /** The dialog the button opens before act() (§7.5): D14 for null, D8 for another port. D7 is S6b's first-use dialog. */
  readonly confirm: "D14" | "D8" | null;
  readonly bound: Readonly<BoundTarget>;
}

interface CheckOffer {
  readonly bound: Readonly<{ profileId: string; nodeId: string; host: string; servePort: number; viewerPort: number; address: string }>;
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
  | { available: false; reason: CopyReason; commands: CopyCommands | null }
  | {
    available: true;
    identity: { profileId: string; nodeId: string; dnsName: string };
    /** The address the line is for: the configured HTTPS address, else this Mac's name on 443. */
    address: { host: string; servePort: number; origin: string };
    /** The configured address names this Mac. Without it, nothing writes (S6b saves the address first). */
    addressMatches: boolean;
    addressSet: boolean;
    forwarding: ForwardingLine;
    alsoForwarded: Array<{ servePort: number; origin: string; offer: Offer | null }>;
    check: CheckOffer | null;
    commands: CopyCommands;
  };

/** What one click did (D10 rows, §7.5). Every result carries the line as read afterwards, when it could be read. */
type ActResult =
  | { kind: "done"; view: View }
  | { kind: "stale"; view: View; reoffer: Offer | null }
  | { kind: "refused"; reason: CopyReason | "port_in_use" | "port_unknown" | "no_etag"; view: View }
  | { kind: "not_changed"; view: View }
  | { kind: "no_answer"; view: View }
  | { kind: "unknown_applied"; view: View | null }
  | { kind: "account_changed"; view: View }
  | { kind: "unexpected_after"; view: View }
  | { kind: "failed"; view: View };

type CheckOutcome = "ok" | "no_answer" | "certificate" | "another_server" | "address_mismatch" | "not_offered";

interface CheckHandle {
  challenge: string;
  /** This viewer accepted this challenge on its external route, once. */
  accepted(): boolean;
  cancel(): void;
}

interface CopyCommands {
  /** The copy-path command (owner decision 7: no --bg; keep the window open). */
  serve: string;
  status: string;
  /** Only for a `--bg` mapping made by hand (§7.4). */
  handMadeOff: string;
  appStoreCli: string;
}

interface ForwardingOptions {
  serverState: () => Promise<ServerState>;
  access?: AccessOptions;
  /** Replaces openLocalApi (tests). */
  openAccess?: () => Promise<LocalApi>;
  platform?: string;
  probe?: (port: number) => Promise<ProbeResult>;
  /** The viewer's challenge for one connection check (the server manager's beginConnectionCheck). */
  beginCheck?: () => CheckHandle | null;
  checkConnect?: (options: ConnectionOptions) => TLSSocket;
  checkCa?: string;
  checkDeadlineMs?: number;
}

const PROBE_DEADLINE_MS = 1000;
const CHECK_DEADLINE_MS = 8000;
const CHECK_RESPONSE_LIMIT = 1024;

function copyCommands(servePort: number, port: number): CopyCommands {
  return {
    serve: `tailscale serve --https=${servePort} --set-path=/ http://127.0.0.1:${port}`,
    status: "tailscale serve status --json",
    handMadeOff: `tailscale serve --bg --https=${servePort} --set-path=/ off`,
    appStoreCli: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  };
}

/**
 * One connect to 127.0.0.1:<port> that sends nothing (§8.3 step 3): refused, accepted, or unknown
 * (no result within the deadline, or any other error).
 */
function probePort(port: number, deadlineMs = PROBE_DEADLINE_MS): Promise<ProbeResult> {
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

interface Identity { profileId: string; nodeId: string; dnsName: string; ips: unknown }

type ConsistentRead =
  | { ok: true; identity: Identity; parsed: ParsedServeConfig; etag: string | null }
  | { ok: false; reason: CopyReason };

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
async function readIdentity(api: LocalApi): Promise<Identity | { reason: CopyReason }> {
  const profiles = jsonBody(await api.request("profiles"));
  const current = jsonBody(await api.request("currentProfile"));
  const status = jsonBody(await api.request("status"));
  if (!Array.isArray(profiles) || !isRecord(current) || !isRecord(status)) return { reason: "unconfirmed" };
  if (profiles.length !== 1) return { reason: "multiple_accounts" };
  const only = profiles[0];
  const profileId = isRecord(only) && typeof only.ID === "string" ? only.ID : "";
  if (!profileId || current.ID !== profileId) return { reason: "multiple_accounts" };
  const self = status.Self;
  if (status.BackendState !== "Running" || !isRecord(self)) return { reason: "not_connected" };
  if (typeof self.ID !== "string" || !self.ID || typeof self.DNSName !== "string" || !self.DNSName) return { reason: "not_connected" };
  return { profileId, nodeId: self.ID, dnsName: normalizeDnsName(self.DNSName), ips: self.TailscaleIPs };
}

function sameIdentity(a: Identity, b: Identity) {
  return a.profileId === b.profileId && a.nodeId === b.nodeId && a.dnsName === b.dnsName;
}

/** Identity, serve-config with its ETag, identity again; the read is discarded if they differ. */
async function consistentRead(api: LocalApi): Promise<ConsistentRead> {
  const first = await readIdentity(api);
  if ("reason" in first) return { ok: false, reason: first.reason };
  const response = await api.request("getServeConfig");
  if (response.status !== 200) throw new TailscaleAccessError("unconfirmed", "Tailscale answered with an error");
  const header = response.headers.etag;
  const etag = typeof header === "string" && /^[0-9a-f]{64}$/.test(header) ? header : null;
  const parsed = parseServeConfig(response.body.toString("utf8"));
  const second = await readIdentity(api);
  if ("reason" in second) return { ok: false, reason: second.reason };
  if (!sameIdentity(first, second)) return { ok: false, reason: "account_changed" };
  return { ok: true, identity: first, parsed, etag };
}

function lineStyle(code: LineCode): ForwardingLine["style"] {
  if (code === "on_listener") return "error";
  if (code === "on_stopped" || code === "other_port") return "warning";
  return "normal";
}

function originOf(host: string, servePort: number) {
  return `https://${host}${servePort === 443 ? "" : `:${servePort}`}`;
}

function createTailscaleForwarding({
  serverState,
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

  async function lineFor(read: Extract<ConsistentRead, { ok: true }>, servePort: number, server: ServerState, canWrite: boolean): Promise<ForwardingLine> {
    const { identity, parsed, etag } = read;
    const classification = classifyPort(parsed, servePort, identity.dnsName, server.port);
    const n = classification.targetPort;
    let listener: ProbeResult | null = null;
    // The display probe: only on the mapping's port, and only when this server doesn't hold it.
    if (n !== null && server.listeningPort !== n) listener = await probe(n);
    let code: LineCode;
    switch (classification.state) {
      case "on":
        code = server.listeningPort === n ? "on" : listener === "accepted" ? "on_listener" : "on_stopped";
        break;
      default:
        code = classification.state;
    }
    const bound = (viewerPort: number | null): BoundTarget => ({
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
    if (canWrite && etag) {
      if (classification.state === "off") offers.push(issue({ action: "turn_on", confirm: null, bound: Object.freeze(bound(server.port)) }));
      if (classification.state === "null_config") offers.push(issue({ action: "turn_on", confirm: "D14", bound: Object.freeze(bound(server.port)) }));
      if (classification.state === "on") offers.push(issue({ action: "turn_off", confirm: null, bound: Object.freeze(bound(null)) }));
      if (classification.state === "other_port") {
        offers.push(issue({ action: "turn_off", confirm: "D8", bound: Object.freeze(bound(null)) }));
        offers.push(issue({ action: "move", confirm: "D8", bound: Object.freeze(bound(server.port)) }));
      }
    }
    return { code, style: lineStyle(code), servePort, targetPort: n, listener, offers };
  }

  async function viewFrom(read: ConsistentRead, server: ServerState, override?: { externalUrl?: string }): Promise<View> {
    if (!read.ok) return { available: false, reason: read.reason, commands: null };
    const address = addressFor(server, read.identity, override);
    const canWrite = address.addressMatches;
    const forwarding = await lineFor(read, address.servePort, server, canWrite);
    const alsoForwarded: Extract<View, { available: true }>["alsoForwarded"] = [];
    if (read.parsed.ok) {
      for (const other of otherServePorts(read.parsed.config, address.servePort)) {
        const line = await lineFor(read, other, server, canWrite);
        if (line.code !== "on" && line.code !== "on_stopped" && line.code !== "on_listener") continue;
        alsoForwarded.push({ servePort: other, origin: originOf(read.identity.dnsName, other), offer: line.offers.find((offer) => offer.action === "turn_off") ?? null });
      }
    }
    const checkAddress = chooseCheckAddress(read.identity.ips);
    const check = forwarding.code === "on" && canWrite && server.listeningPort === server.port && checkAddress
      ? issue({ bound: Object.freeze({ profileId: read.identity.profileId, nodeId: read.identity.nodeId, host: read.identity.dnsName, servePort: address.servePort, viewerPort: server.port, address: checkAddress }) })
      : null;
    return {
      available: true,
      identity: { profileId: read.identity.profileId, nodeId: read.identity.nodeId, dnsName: read.identity.dnsName },
      address: { host: address.host, servePort: address.servePort, origin: address.origin },
      addressMatches: address.addressMatches,
      addressSet: address.addressSet,
      forwarding,
      alsoForwarded,
      check,
      commands: copyCommands(address.servePort, server.port),
    };
  }

  async function unavailable(reason: CopyReason): Promise<View> {
    let commands: CopyCommands | null = null;
    try {
      const server = await serverState();
      const servePort = externalUrlIsSet(server.externalUrl) ? (normalizeExternalUrl(server.externalUrl).authority.port ?? 443) : 443;
      commands = copyCommands(servePort, server.port);
    } catch {
      commands = null;
    }
    return { available: false, reason, commands };
  }

  function refusalReason(error: unknown): CopyReason {
    return error instanceof TailscaleAccessError ? (error as InstanceType<typeof TailscaleAccessError>).reason : "unconfirmed";
  }

  /** Opens access and makes one consistent read; never writes. */
  async function readNow(override?: { externalUrl?: string }): Promise<{ api: LocalApi | null; view: View; read: ConsistentRead | null; server: ServerState | null }> {
    if (platform !== "darwin") return { api: null, view: await unavailable("not_macos"), read: null, server: null };
    let api: LocalApi;
    try {
      api = await open();
    } catch (error) {
      return { api: null, view: await unavailable(refusalReason(error)), read: null, server: null };
    }
    try {
      const server = await serverState();
      const read = await consistentRead(api);
      return { api, view: await viewFrom(read, server, override), read, server };
    } catch (error) {
      return { api, view: await unavailable(refusalReason(error)), read: null, server: null };
    }
  }

  function matchingOffer(view: View, action: ActionKind, servePort: number): Offer | null {
    if (!view.available) return null;
    const lines = [view.forwarding, ...view.alsoForwarded.map((entry) => ({ servePort: entry.servePort, offers: entry.offer ? [entry.offer] : [] }))];
    for (const line of lines) {
      if (line.servePort !== servePort) continue;
      const found = line.offers.find((offer) => offer.action === action);
      if (found) return found;
    }
    return null;
  }

  function planned(action: ActionKind, config: ServeConfig, bound: BoundTarget): JsonObject {
    if (action === "turn_on") return withMapping(config, bound.servePort, bound.host, bound.viewerPort!);
    if (action === "move") return withTarget(config as JsonObject, bound.servePort, bound.host, bound.viewerPort!);
    return withoutMapping(config as JsonObject, bound.servePort, bound.host);
  }

  async function actNow(offer: Offer): Promise<ActResult> {
    if (!issued.has(offer)) throw new Error("This action wasn't offered by a Tailscale read");
    const bound = offer.bound;
    const override = { externalUrl: originOf(bound.host, bound.servePort) };
    const refresh = async () => (await readNow(override)).view;
    if (platform !== "darwin") return { kind: "refused", reason: "not_macos", view: await unavailable("not_macos") };
    let api: LocalApi;
    try {
      api = await open();
    } catch (error) {
      const reason = refusalReason(error);
      return { kind: "refused", reason, view: await unavailable(reason) };
    }
    try {
      let server = await serverState();
      // Turn on step 3, Move step 1: the port must be free when this server doesn't hold it.
      if ((offer.action === "turn_on" || offer.action === "move") && server.port === bound.viewerPort && server.listeningPort !== bound.viewerPort) {
        const result = await probe(bound.viewerPort!);
        if (result !== "refused") return { kind: "refused", reason: result === "accepted" ? "port_in_use" : "port_unknown", view: await refresh() };
      }
      // Right before the POST: a consistent read, compared with every part of the bound target.
      server = await serverState();
      const read = await consistentRead(api);
      if (!read.ok) {
        const view = await viewFrom(read, server);
        return read.reason === "account_changed" ? { kind: "stale", view, reoffer: null } : { kind: "refused", reason: read.reason, view };
      }
      const view = await viewFrom(read, server, override);
      const current = classifyPort(read.parsed, bound.servePort, bound.host, server.port);
      // Turn on and Move go to this server's port at the configured address, both as offered.
      const configured = addressFor(server, read.identity);
      const viewerPortHolds = offer.action === "turn_off" || (server.port === bound.viewerPort && configured.addressMatches && configured.servePort === bound.servePort);
      const matches = read.identity.profileId === bound.profileId
        && read.identity.nodeId === bound.nodeId
        && read.identity.dnsName === bound.host
        && read.etag === bound.etag
        && current.state === bound.state
        && current.targetPort === bound.targetPort
        && viewerPortHolds
        && read.parsed.ok;
      if (!matches) {
        // The same choice with the new values, when it still applies (D14 or D8 shown again).
        const again = matchingOffer(view, offer.action, bound.servePort);
        return { kind: "stale", view, reoffer: again && again.confirm === offer.confirm && again.bound.state === bound.state ? again : null };
      }
      const config = (read.parsed as Extract<ParsedServeConfig, { ok: true }>).config;
      const expected = planned(offer.action, config, bound);
      let response;
      try {
        response = await api.request("setServeConfig", { body: JSON.stringify(expected), ifMatch: bound.etag });
      } catch (error) {
        if (!(error instanceof LocalApiNoAnswerError)) throw error;
        try {
          const after = await consistentRead(api);
          return { kind: "no_answer", view: await viewFrom(after, await serverState(), override) };
        } catch {
          return { kind: "unknown_applied", view: null };
        }
      }
      if (response.status === 412) return { kind: "not_changed", view: await refresh() };
      if (response.status < 200 || response.status > 299) return { kind: "failed", view: await refresh() };
      // After-check: the same account, the change exactly as planned, everything else unchanged.
      const after = await consistentRead(api);
      const afterView = await viewFrom(after, await serverState(), override);
      if (!after.ok) return after.reason === "account_changed" || after.reason === "multiple_accounts" ? { kind: "account_changed", view: afterView } : { kind: "unexpected_after", view: afterView };
      if (after.identity.profileId !== bound.profileId || after.identity.nodeId !== bound.nodeId || after.identity.dnsName !== bound.host) return { kind: "account_changed", view: afterView };
      if (!after.parsed.ok || !sameServeConfig(after.parsed.config, expected)) return { kind: "unexpected_after", view: afterView };
      return { kind: "done", view: afterView };
    } catch (error) {
      const reason = refusalReason(error);
      return { kind: "refused", reason, view: await unavailable(reason) };
    }
  }

  async function checkNow(offer: CheckOffer): Promise<{ outcome: CheckOutcome; view: View }> {
    if (!issued.has(offer)) throw new Error("This check wasn't offered by a Tailscale read");
    const bound = offer.bound;
    // Profile and forwarding are checked again at the click.
    const { view } = await readNow({ externalUrl: originOf(bound.host, bound.servePort) });
    const fresh = view.available ? view.check : null;
    if (!fresh || fresh.bound.profileId !== bound.profileId || fresh.bound.nodeId !== bound.nodeId || fresh.bound.host !== bound.host || fresh.bound.servePort !== bound.servePort || fresh.bound.viewerPort !== bound.viewerPort) {
      return { outcome: "not_offered", view };
    }
    const handle = beginCheck();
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
    /** The forwarding line and its offers. `override.externalUrl` reads it for another address (D15's old one). */
    read: (override?: { externalUrl?: string }) => queued(async () => (await readNow(override)).view),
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

/** The forwarding line's view of the plugin's server manager. */
function serverStateFromManager(manager: { status(): Promise<{ state: string; port: number; settings: { port: number; externalUrl: string } }> }) {
  return async (): Promise<ServerState> => {
    const status = await manager.status();
    return { port: status.settings.port, listeningPort: status.state === "running" ? status.port : null, externalUrl: status.settings.externalUrl };
  };
}

module.exports = {
  chooseCheckAddress,
  copyCommands,
  createTailscaleForwarding,
  probePort,
  sendCheckRequest,
  serverStateFromManager,
};

export type { ActResult, CheckHandle, CheckOffer, CheckOutcome, CopyCommands, CopyReason, ForwardingLine, LineCode, Offer, ServerState, View };
