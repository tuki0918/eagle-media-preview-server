const http = require("http");
const net = require("net");
const { execFile } = require("child_process");
const { lstat, readFile, readlink } = require("fs").promises;
const { join } = require("path");

import type { Duplex } from "stream";

// Verified LocalAPI access (design §8.0). Before every operation, and with nothing cached, the plugin
// checks the Tailscale app it will talk to and reads the credential tailscaled left for admins.
// Anything it can't verify sends the panel to the copy path (§7.4) with a reason, and no request is
// sent after the first refusal.

const TAILSCALE_APP = "/Applications/Tailscale.app";
const STANDALONE_BUNDLE_ID = "io.tailscale.ipn.macsys";
const APP_STORE_BUNDLE_ID = "io.tailscale.ipn.macos";
const TAILSCALE_TEAM_ID = "W5364U7YZB";
/** Developer ID application, Tailscale's team, the standalone app's identifier. */
const SIGNATURE_REQUIREMENT = `anchor apple generic and identifier "${STANDALONE_BUNDLE_ID}" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${TAILSCALE_TEAM_ID}"`;
const CODESIGN = "/usr/bin/codesign";
const PLUTIL = "/usr/bin/plutil";
const TAILSCALE_STATE_DIR = "/Library/Tailscale";
const ADMIN_GID = 80;

/**
 * Exact build pairs checked in G1 (design §8.0 "Allowlist", §9 "Enablement order"): the bundle's
 * CFBundleShortVersionString and CFBundleVersion, and the daemon's version.Long() from the
 * Tailscale-Version header. No ranges. The release-N candidate for G1 carries the installed macsys
 * pair, read from the app (plutil, codesign) and `tailscale version --daemon`; public release N
 * keeps it only if G1 passes with it.
 */
const TAILSCALE_ALLOWLIST: readonly AllowedBuild[] = Object.freeze([{ bundleShortVersion: "1.106.4", bundleVersion: "101.106.4", daemonVersion: "1.106.4-t88274021a-g0d21e28df" }]);

/** The only LocalAPI requests the plugin makes (§8.0 item 5). */
const LOCALAPI_ENDPOINTS = Object.freeze({
  status: { method: "GET", path: "/localapi/v0/status?peers=false" },
  profiles: { method: "GET", path: "/localapi/v0/profiles/" },
  currentProfile: { method: "GET", path: "/localapi/v0/profiles/current" },
  getServeConfig: { method: "GET", path: "/localapi/v0/serve-config" },
  setServeConfig: { method: "POST", path: "/localapi/v0/serve-config" },
} as const);
type LocalApiEndpoint = keyof typeof LOCALAPI_ENDPOINTS;

const RESPONSE_LIMIT_BYTES = 1024 * 1024;
const REQUEST_DEADLINE_MS = 5000;
const COMMAND_DEADLINE_MS = 30_000;

interface AllowedBuild {
  bundleShortVersion: string;
  bundleVersion: string;
  daemonVersion: string;
}

/**
 * Why the plugin can't use LocalAPI. Each maps to a copy-path line (§8.0 "Scope"):
 * - `not_macos`: Windows and Linux (owner decision 6);
 * - `not_installed`: no app in /Applications;
 * - `app_store`: "Use the commands below with the App Store app.";
 * - `not_allowlisted`: "This Tailscale version hasn't been checked with the plugin yet.";
 * - `not_admin`: "Only an administrator account can change Tailscale settings.";
 * - `unconfirmed`: "The plugin couldn't confirm Tailscale's settings." (signature, credential, 401,
 *   403, or any unexpected answer).
 */
type AccessRefusal = "not_macos" | "not_installed" | "app_store" | "not_allowlisted" | "not_admin" | "unconfirmed";

class TailscaleAccessError extends Error {
  constructor(readonly reason: AccessRefusal, message: string) {
    super(message);
  }
}

/** A LocalAPI request that got no complete answer within its deadline (it may still land). */
class LocalApiNoAnswerError extends Error {}

interface CommandResult { code: number; stdout: string }
type RunCommand = (file: string, args: readonly string[]) => Promise<CommandResult>;

interface LocalApiResponse { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }

interface LocalApi {
  /** One request to a listed endpoint. 401/403 and an unlisted Tailscale-Version close the session. */
  request(endpoint: LocalApiEndpoint, options?: { body?: string; ifMatch?: string }): Promise<LocalApiResponse>;
  build: AllowedBuild;
}

interface AccessOptions {
  platform?: string;
  appPath?: string;
  stateDir?: string;
  allowlist?: readonly AllowedBuild[];
  runCommand?: RunCommand;
  /** Whether the app bundle is there at all (tests). Default: lstat of the bundle path. */
  appExists?: (appPath: string) => Promise<boolean>;
  /** The owner tailscaled's files must have. Tests use their own uid and gid. */
  expectedOwnerUid?: number;
  expectedAdminGid?: number;
  /** The socket every request is written to. Default: TCP to 127.0.0.1 on the credential's port. */
  connect?: (port: number) => Duplex;
  requestDeadlineMs?: number;
}

function runCommandDefault(file: string, args: readonly string[]): Promise<CommandResult> {
  return new Promise((resolveRun) => {
    execFile(file, args, { timeout: COMMAND_DEADLINE_MS, maxBuffer: 64 * 1024, env: {} }, (error: (Error & { code?: unknown }) | null, stdout: string) => {
      resolveRun({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout ?? "") });
    });
  });
}

async function bundleValue(runCommand: RunCommand, appPath: string, key: string) {
  const result = await runCommand(PLUTIL, ["-extract", key, "raw", "-o", "-", join(appPath, "Contents", "Info.plist")]);
  if (result.code !== 0) return null;
  const value = result.stdout.replace(/\n$/, "");
  return /^[\x21-\x7e]{1,64}$/.test(value) ? value : null;
}

/**
 * Whether the bundle is absent: only a path that doesn't exist is. Anything else (it exists, or
 * lstat fails another way) is a bundle the plugin couldn't read (review s6d-2 finding 3).
 */
async function appExistsDefault(appPath: string): Promise<boolean> {
  try {
    await lstat(appPath);
    return true;
  } catch (error) {
    return !(isNodeError(error) && (error.code === "ENOENT" || error.code === "ENOTDIR"));
  }
}

/** The app checks of §8.0 items 1 and 2 (the bundle half of the pair). */
async function verifyApp({ appPath = TAILSCALE_APP, allowlist = TAILSCALE_ALLOWLIST, runCommand = runCommandDefault, appExists = appExistsDefault }: AccessOptions) {
  const identifier = await bundleValue(runCommand, appPath, "CFBundleIdentifier");
  // Not installed only when the bundle is absent; an identifier that can't be read from a bundle
  // that is there (plutil failed or timed out) is a failed read, not the copy path.
  if (identifier === null) {
    if (!await appExists(appPath)) throw new TailscaleAccessError("not_installed", "Tailscale isn't installed in /Applications");
    throw new TailscaleAccessError("unconfirmed", "The plugin couldn't read the Tailscale app's identifier");
  }
  if (identifier === APP_STORE_BUNDLE_ID) throw new TailscaleAccessError("app_store", "The App Store app uses the copy path");
  if (identifier !== STANDALONE_BUNDLE_ID) throw new TailscaleAccessError("unconfirmed", "Not the standalone Tailscale app");
  const signature = await runCommand(CODESIGN, ["--verify", "--strict", "--deep", "--all-architectures", `-R=${SIGNATURE_REQUIREMENT}`, appPath]);
  if (signature.code !== 0) throw new TailscaleAccessError("unconfirmed", "The Tailscale app's signature didn't match");
  const bundleShortVersion = await bundleValue(runCommand, appPath, "CFBundleShortVersionString");
  const bundleVersion = await bundleValue(runCommand, appPath, "CFBundleVersion");
  const builds = allowlist.filter((entry) => entry.bundleShortVersion === bundleShortVersion && entry.bundleVersion === bundleVersion);
  if (!bundleShortVersion || !bundleVersion || !builds.length) throw new TailscaleAccessError("not_allowlisted", "This Tailscale build isn't on the allowlist");
  return builds;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/** §8.0 item 3: the port and token tailscaled publishes for admins, checked before use. */
async function readCredential({ stateDir = TAILSCALE_STATE_DIR, expectedOwnerUid = 0, expectedAdminGid = ADMIN_GID }: AccessOptions) {
  const unconfirmed = () => new TailscaleAccessError("unconfirmed", "Tailscale's credential didn't look as expected");
  try {
    const dir = await lstat(stateDir);
    if (!dir.isDirectory() || dir.uid !== expectedOwnerUid || (dir.mode & 0o022) !== 0) throw unconfirmed();
    const portLink = join(stateDir, "ipnport");
    const link = await lstat(portLink);
    if (!link.isSymbolicLink() || link.uid !== expectedOwnerUid) throw unconfirmed();
    const portText = await readlink(portLink);
    if (!/^[1-9][0-9]{0,4}$/.test(portText) || Number(portText) > 65535) throw unconfirmed();
    const port = Number(portText);
    const tokenPath = join(stateDir, `sameuserproof-${port}`);
    const tokenFile = await lstat(tokenPath);
    if (!tokenFile.isFile() || tokenFile.uid !== expectedOwnerUid || tokenFile.gid !== expectedAdminGid || (tokenFile.mode & 0o777) !== 0o640) throw unconfirmed();
    const token = String(await readFile(tokenPath, "utf8")).trim();
    if (!/^[A-Za-z0-9]{1,128}$/.test(token)) throw unconfirmed();
    return { port, token };
  } catch (error) {
    if (error instanceof TailscaleAccessError) throw error;
    if (isNodeError(error) && (error.code === "EACCES" || error.code === "EPERM")) {
      throw new TailscaleAccessError("not_admin", "Only an administrator account can read Tailscale's credential");
    }
    throw unconfirmed();
  }
}

/**
 * The request options for one LocalAPI call. The socket comes only from `createConnection`: there
 * is deliberately no `agent` key, because with `agent: false` Node ignores the factory and opens
 * its own connection (review 5 finding 1). No proxy, pool or lookup is involved.
 */
function localApiRequestOptions({ port, token, endpoint, connect, body, ifMatch }: { port: number; token: string; endpoint: LocalApiEndpoint; connect: () => Duplex; body?: string; ifMatch?: string }) {
  const { method, path } = LOCALAPI_ENDPOINTS[endpoint];
  const headers: Record<string, string> = {
    Host: "local-tailscaled.sock",
    Authorization: `Basic ${Buffer.from(`:${token}`).toString("base64")}`,
  };
  if (ifMatch !== undefined) headers["If-Match"] = ifMatch;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(Buffer.byteLength(body));
  }
  return { createConnection: connect, host: "127.0.0.1", port, method, path, headers };
}

/**
 * `inspect` sees the status and headers before any body is read: a refusal it returns ends the
 * request at once, so a terminal answer with an unfinished body can't turn into a timeout.
 */
function sendLocalApiRequest(options: ReturnType<typeof localApiRequestOptions>, body: string | undefined, deadlineMs: number, inspect: (response: import("http").IncomingMessage) => Error | null = () => null): Promise<LocalApiResponse> {
  return new Promise((resolveRequest, rejectRequest) => {
    let settled = false;
    const finish = (error: Error | null, response?: LocalApiResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectRequest(error);
      else resolveRequest(response!);
    };
    const request = http.request(options, (response: import("http").IncomingMessage) => {
      const refusal = inspect(response);
      if (refusal) {
        request.destroy();
        finish(refusal);
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > RESPONSE_LIMIT_BYTES) {
          request.destroy();
          // Not an answer the plugin can use: for a POST, whether it applied is unknown.
          finish(new LocalApiNoAnswerError("Tailscale's answer was too large"));
          return;
        }
        chunks.push(chunk);
      });
      response.once("end", () => finish(null, { status: response.statusCode || 0, headers: response.headers, body: Buffer.concat(chunks) }));
      response.once("error", () => finish(new LocalApiNoAnswerError("Tailscale's answer was cut off")));
    });
    const timer = setTimeout(() => {
      request.destroy();
      finish(new LocalApiNoAnswerError("Tailscale didn't answer"));
    }, deadlineMs);
    request.once("error", () => finish(new LocalApiNoAnswerError("Tailscale didn't answer")));
    request.end(body);
  });
}

/**
 * Runs every §8.0 check and returns a LocalAPI session, or throws TailscaleAccessError with the
 * copy-path reason. Called before every operation; nothing is cached between calls.
 */
async function openLocalApi(options: AccessOptions = {}): Promise<LocalApi> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") throw new TailscaleAccessError("not_macos", "The switch is macOS only");
  const builds = await verifyApp(options);
  const { port, token } = await readCredential(options);
  const connect = options.connect ?? ((target: number) => net.connect({ host: "127.0.0.1", port: target }));
  const deadlineMs = options.requestDeadlineMs ?? REQUEST_DEADLINE_MS;
  let closed: TailscaleAccessError | null = null;
  let daemonBuild: AllowedBuild | null = null;
  return {
    get build() {
      return daemonBuild ?? builds[0];
    },
    async request(endpoint, { body, ifMatch } = {}) {
      if (closed) throw closed;
      if (!(endpoint in LOCALAPI_ENDPOINTS)) throw new TailscaleAccessError("unconfirmed", "Not a LocalAPI request the plugin makes");
      if (ifMatch !== undefined && !/^[0-9a-f]{64}$/.test(ifMatch)) throw new TailscaleAccessError("unconfirmed", "Refusing a write without a valid ETag");
      // A refusal or an unlisted daemon closes the session as soon as the headers arrive.
      const inspect = (response: import("http").IncomingMessage) => {
        if (response.statusCode === 401 || response.statusCode === 403) {
          closed = new TailscaleAccessError("unconfirmed", "Tailscale refused the plugin's credential");
          return closed;
        }
        const version = response.headers["tailscale-version"];
        const match = typeof version === "string" ? builds.find((entry) => entry.daemonVersion === version) : undefined;
        if (!match) {
          closed = new TailscaleAccessError("not_allowlisted", "This Tailscale daemon version isn't on the allowlist");
          return closed;
        }
        daemonBuild = match;
        return null;
      };
      return await sendLocalApiRequest(localApiRequestOptions({ port, token, endpoint, connect: () => connect(port), body, ifMatch }), body, deadlineMs, inspect);
    },
  };
}

module.exports = {
  APP_STORE_BUNDLE_ID,
  LOCALAPI_ENDPOINTS,
  LocalApiNoAnswerError,
  SIGNATURE_REQUIREMENT,
  STANDALONE_BUNDLE_ID,
  TAILSCALE_ALLOWLIST,
  TAILSCALE_APP,
  TAILSCALE_TEAM_ID,
  TailscaleAccessError,
  localApiRequestOptions,
  openLocalApi,
};

export type { AccessOptions, AccessRefusal, AllowedBuild, LocalApi, LocalApiEndpoint, LocalApiResponse, RunCommand };
