import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile, chmod } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Test stand-ins for design §9 S6 "Access", "Switch": a fake LocalAPI that follows upstream v1.106.4
// (ipnlocal/serve.go: If-Match compared with the hash of the config loaded for the current profile;
// a POST saved into the profile current when it lands; null with a valid ETag both for an unset
// store and for a store that failed to load), a fake /Library/Tailscale tree, and a fake codesign.

export const BUNDLE = { bundleShortVersion: "1.106.4", bundleVersion: "101.106.4", daemonVersion: "1.106.4-t0123456789-gabcdef012" };
export const TOKEN = "dummyToken0123456789";
export const DNS = "studio-mac.tail1234.ts.net";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface FakeProfile {
  id: string;
  nodeId: string;
  dnsName: string;
  ips: string[];
  /** The config tailscaled has loaded for this profile; null when unset. Loosely typed for fixtures. */
  config: any;
  /** A stored config that failed to load: GET answers null, a POST replaces it. */
  storeFailure?: unknown;
}

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
}

function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, Json>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

export function etagOf(config: Json) {
  return createHash("sha256").update(canonical(config)).digest("hex");
}

export async function freePort() {
  const reservation = createNetServer();
  await new Promise<void>((resolveListen) => reservation.listen(0, "127.0.0.1", resolveListen));
  const { port } = reservation.address() as { port: number };
  await new Promise<void>((resolveClose) => reservation.close(() => resolveClose()));
  return port;
}

export interface FakeLocalApi {
  port: number;
  profiles: FakeProfile[];
  current: string;
  version: string;
  requests: Recorded[];
  /** Runs before each request is answered; may change profiles, current or configs. */
  before: ((request: Recorded, index: number) => void | Promise<void>) | null;
  /** When set, a POST gets no answer; the change is applied when the function is called. */
  holdPosts: boolean;
  heldCommits: Array<() => void>;
  status: { BackendState: string } & Record<string, unknown>;
  /** Answers every request with this status instead (401, 403). */
  refuseWith: number | null;
  /** Rewrites the Etag header of GET serve-config (undefined drops it). */
  mangleEtag: ((etag: string) => string | undefined) | null;
  /** profiles/ lists only the current profile: a switch the one-account check can't see. */
  listCurrentOnly: boolean;
  /** Answers the next request with these headers only and never sends the body. */
  headersOnly: { status: number; version?: string } | null;
  /**
   * Owner decision 14: the profile a POST is saved into, when it isn't the one whose loaded config
   * If-Match is compared with (an implicit profile switch upstream). Null: the current profile.
   */
  storeProfile: string | null;
  /** The next GET serve-config answers 200 with this text as its body (a malformed config). */
  serveBodyOnce: string | null;
  posts(): Recorded[];
  profile(id?: string): FakeProfile;
  close(): Promise<void>;
}

export async function startFakeLocalApi(profiles: FakeProfile[], { token = TOKEN, version = BUNDLE.daemonVersion } = {}): Promise<FakeLocalApi> {
  const state: Omit<FakeLocalApi, "port" | "close"> = {
    profiles,
    current: profiles[0]?.id ?? "",
    version,
    requests: [],
    before: null,
    holdPosts: false,
    heldCommits: [],
    status: { BackendState: "Running" },
    refuseWith: null,
    mangleEtag: null,
    listCurrentOnly: false,
    headersOnly: null,
    storeProfile: null,
    serveBodyOnce: null,
    posts() {
      return state.requests.filter((request) => request.method === "POST");
    },
    profile(id?: string) {
      const wanted = id ?? state.current;
      const found = state.profiles.find((entry) => entry.id === wanted);
      if (!found) throw new Error(`no profile ${wanted}`);
      return found;
    },
  };
  const send = (res: ServerResponse, status: number, body: Json | undefined, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "Tailscale-Version": state.version, "Content-Type": "application/json", ...headers });
    res.end(body === undefined ? "" : JSON.stringify(body));
  };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const recorded: Recorded = { method: req.method || "", path: req.url || "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
    state.requests.push(recorded);
    await state.before?.(recorded, state.requests.length - 1);
    if (state.headersOnly) {
      const { status, version: headerVersion = state.version } = state.headersOnly;
      state.headersOnly = null;
      res.writeHead(status, { "Tailscale-Version": headerVersion, "Content-Type": "application/json", "Content-Length": "100" });
      res.flushHeaders();
      return;
    }
    if (state.refuseWith) return send(res, state.refuseWith, { error: "refused" });
    if (req.headers.authorization !== `Basic ${Buffer.from(`:${token}`).toString("base64")}`) return send(res, 401, { error: "unauthorized" });
    const current = state.profiles.find((entry) => entry.id === state.current);
    switch (`${req.method} ${req.url}`) {
      case "GET /localapi/v0/profiles/":
        return send(res, 200, state.profiles.filter((entry) => !state.listCurrentOnly || entry.id === state.current).map((entry) => ({ ID: entry.id, Name: `${entry.id}@example.com`, NodeID: entry.nodeId })));
      case "GET /localapi/v0/profiles/current":
        return send(res, 200, current ? { ID: current.id, Name: `${current.id}@example.com`, NodeID: current.nodeId } : { ID: "" });
      case "GET /localapi/v0/status?peers=false":
        return send(res, 200, { ...(current ? { CertDomains: [current.dnsName] } : {}), ...state.status, Self: current ? { ID: current.nodeId, DNSName: `${current.dnsName}.`, TailscaleIPs: current.ips, HostName: "studio-mac" } : null, Version: state.version });
      case "GET /localapi/v0/serve-config": {
        const loaded = current ? current.config : null;
        const etag = state.mangleEtag ? state.mangleEtag(etagOf(loaded)) : etagOf(loaded);
        if (state.serveBodyOnce !== null) {
          const text = state.serveBodyOnce;
          state.serveBodyOnce = null;
          res.writeHead(200, { "Tailscale-Version": state.version, "Content-Type": "application/json", ...(etag === undefined ? {} : { Etag: etag }) });
          res.end(text);
          return;
        }
        return send(res, 200, loaded, etag === undefined ? {} : { Etag: etag });
      }
      case "POST /localapi/v0/serve-config": {
        // v1.106.4 SetServeConfig: under the backend's lock, If-Match is compared with the hash of
        // the config loaded now, and the write is saved, in one step. A held POST runs that step
        // when it is released, against the state at that moment.
        const ifMatch = String(req.headers["if-match"] ?? "");
        const process = () => {
          const loaded = state.profiles.find((entry) => entry.id === state.current);
          if (ifMatch && etagOf(loaded ? loaded.config : null) !== ifMatch) return false;
          const target = state.profiles.find((entry) => entry.id === (state.storeProfile ?? state.current))!;
          target.config = JSON.parse(recorded.body);
          delete target.storeFailure;
          return true;
        };
        if (state.holdPosts) {
          state.heldCommits.push(() => { process(); });
          return;
        }
        return process() ? send(res, 200, undefined) : send(res, 412, { error: "etag mismatch" });
      }
      default:
        return send(res, 404, { error: "not found" });
    }
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = (server.address() as { port: number }).port;
  return Object.assign(state, {
    port,
    close: () => new Promise<void>((resolveClose) => {
      server.closeAllConnections?.();
      server.close(() => resolveClose());
    }),
  }) as FakeLocalApi;
}

/** A /Library/Tailscale tree like tailscaled's, owned by this test user instead of root:admin. */
export async function makeStateTree(port: number, { token = TOKEN, dirMode = 0o755, tokenMode = 0o640, linkTarget = String(port) }: { token?: string; dirMode?: number; tokenMode?: number; linkTarget?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "emps-ts-"));
  const dir = join(root, "Tailscale");
  await mkdir(dir);
  await symlink(linkTarget, join(dir, "ipnport"));
  const tokenPath = join(dir, `sameuserproof-${port}`);
  await writeFile(tokenPath, `${token}\n`);
  await chmod(tokenPath, tokenMode);
  await chmod(dir, dirMode);
  const gid = (await stat(tokenPath)).gid;
  return { root, dir, tokenPath, gid, cleanup: async () => { await chmod(dir, 0o755).catch(() => {}); await rm(root, { recursive: true, force: true }); } };
}

export interface CommandCall { file: string; args: readonly string[] }

/**
 * codesign and plutil as the app checks call them; `codesignCode` 0 passes the requirement. The
 * bundle is there unless `identifier` is null (not installed); `identifierUnreadable` makes plutil
 * fail for the identifier of a bundle that is there (a failed or timed-out read).
 */
export function fakeCommands({ identifier = "io.tailscale.ipn.macsys" as string | null, shortVersion = BUNDLE.bundleShortVersion, version = BUNDLE.bundleVersion, codesignCode = 0, identifierUnreadable = false } = {}) {
  const calls: CommandCall[] = [];
  const runCommand = async (file: string, args: readonly string[]) => {
    calls.push({ file, args });
    if (file === "/usr/bin/codesign") return { code: codesignCode, stdout: "" };
    if (file === "/usr/bin/plutil") {
      const values: Record<string, string | null> = { CFBundleIdentifier: identifierUnreadable ? null : identifier, CFBundleShortVersionString: shortVersion, CFBundleVersion: version };
      const value = values[args[1]];
      return value == null ? { code: 1, stdout: "" } : { code: 0, stdout: `${value}\n` };
    }
    return { code: 127, stdout: "" };
  };
  const appExists = async () => identifier !== null;
  return { calls, runCommand, appExists };
}

export function profile(id: string, config: unknown, overrides: Partial<FakeProfile> = {}): FakeProfile {
  return { id, nodeId: `n-${id}`, dnsName: DNS, ips: ["100.101.102.103", "fd7a:115c:a1e0::1234"], config, ...overrides };
}

/** The plugin's background mapping at F:P to <port>, as `tailscale serve --bg` writes it. */
export function mapping(servePort: number, port: number, host = DNS) {
  return { TCP: { [String(servePort)]: { HTTPS: true } }, Web: { [`${host}:${servePort}`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` } } } } };
}
