import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { afterEach, test } from "vitest";

// Design §4.7: which address the log, the block list and the sign-in lockout use.

const require = createRequire(import.meta.url);
const GENERATED = resolve("dist/.generated/plugin-service");
const { createViewerServer } = require(`${GENERATED}/viewerServer.cjs`);
const { createServerManager, createSettingsStore, hashPassword } = require(`${GENERATED}/runtime.cjs`);
const { createAccessLog } = require(`${GENERATED}/accessLog.cjs`);
const { forwardedClientAddress } = require(`${GENERATED}/requestRoute.cjs`);
const { startStandalonePanel } = require(`${GENERATED}/standalonePanel.cjs`);
const { runStandalone } = require(`${GENERATED}/standalone.cjs`);

const EXTERNAL_HOST = "viewer.emps-test.ts.net";
const EXTERNAL_ORIGIN = `https://${EXTERNAL_HOST}`;
// A manual address that isn't a Tailscale name: only there does the saved switch decide (S6e).
const MANUAL_HOST = "viewer.example.test";
const MANUAL_ORIGIN = `https://${MANUAL_HOST}`;
const PASSWORD = "correct horse";
const SECRET = "client-address-test-secret-0123456789abcdef";
const USERS = [
  { username: "admin", passwordHash: hashPassword(PASSWORD), role: "admin" },
  { username: "bob", passwordHash: hashPassword(PASSWORD), role: "viewer" },
];
const NOTICE = "forwarded_for_ignored";
const lan = Object.values(networkInterfaces()).flat().find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address || "";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "emps-s4-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createLibrary(dir: string) {
  const libraryPath = join(dir, "Photos.library");
  const itemDir = join(libraryPath, "images", "A.info");
  await mkdir(itemDir, { recursive: true });
  await writeFile(join(libraryPath, "metadata.json"), JSON.stringify({ folders: [], smartFolders: [], tagsGroups: [], applicationVersion: "4.0.0" }));
  await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ A: 1, all: 1 }));
  await writeFile(join(itemDir, "metadata.json"), JSON.stringify({ id: "A", name: "sunset", ext: "jpg", tags: [], folders: [], modificationTime: 1 }));
  await writeFile(join(itemDir, "sunset.jpg"), "sunset");
  return libraryPath;
}

async function freePort() {
  const reservation = createServer();
  await new Promise<void>((resolveListen) => reservation.listen(0, "127.0.0.1", resolveListen));
  const { port } = reservation.address() as { port: number };
  await new Promise<void>((resolveClose) => reservation.close(() => resolveClose()));
  return port;
}

type Entry = Record<string, unknown>;

// A viewer for the Tailscale address. Serve reaches it on loopback with Host set to that address,
// so a plain request to the viewer's port with that Host is the external route.
async function startViewer(options: Record<string, unknown> = {}) {
  const filePath = join(await tempDir(), "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: SECRET, host: "127.0.0.1", authEnabled: true, authUsers: USERS }));
  const store = createSettingsStore({ filePath });
  await store.load();
  await store.ensureEpoch();
  const entries: Entry[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: USERS,
    sessionSecret: SECRET,
    sessionEpochFile: await store.epochFile(),
    externalUrl: EXTERNAL_ORIGIN,
    accessLog: { record: (entry: Entry) => entries.push(entry), touch() {} },
    ...options,
  });
  await viewer.start();
  cleanups.push(() => viewer.stop());
  return { entries, port: viewer.status().port as number, viewer };
}

interface RawReply {
  status: number;
  /** Interim and final status codes, in order. */
  statuses: number[];
  body: string;
}

// Exactly the header lines given, so a test can send two X-Forwarded-For lines.
function raw(address: { host: string; port: number }, requestLine: string, lines: string[], body = "") {
  return new Promise<RawReply>((resolveReply, rejectReply) => {
    const socket = connect(address.port, address.host);
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.once("error", rejectReply);
    socket.once("close", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const statuses = [...text.matchAll(/^HTTP\/1\.1 (\d{3})/gm)].map((match) => Number(match[1]));
      const final = text.slice(text.lastIndexOf("HTTP/1.1 "));
      const split = final.indexOf("\r\n\r\n");
      let body = split < 0 ? "" : final.slice(split + 4);
      if (/^transfer-encoding: chunked/im.test(final.slice(0, split))) {
        let decoded = "";
        for (let size = parseInt(body, 16); size > 0; size = parseInt(body, 16)) {
          const start = body.indexOf("\r\n") + 2;
          decoded += body.slice(start, start + size);
          body = body.slice(start + size + 2);
        }
        body = decoded;
      }
      resolveReply({ status: statuses.at(-1) ?? 0, statuses, body });
    });
    const head = [requestLine, ...lines, ...(body ? ["Content-Type: application/json", `Content-Length: ${Buffer.byteLength(body)}`] : []), "Connection: close"];
    socket.end(`${head.join("\r\n")}\r\n\r\n${body}`);
  });
}

// What the Tailscale proxy sends: Host is the Tailscale address, then the X-Forwarded-For lines.
function viaProxy(port: number, forwardedFor: string[], { path = "/api/auth/status", username = "", password = "", host = EXTERNAL_HOST } = {}) {
  const address = { host: "127.0.0.1", port };
  const headers = [`Host: ${host}`, ...forwardedFor.map((value) => `X-Forwarded-For: ${value}`)];
  if (!username) return raw(address, `GET ${path} HTTP/1.1`, headers);
  return raw(address, "POST /api/auth/login HTTP/1.1", [...headers, `Origin: https://${host}`], JSON.stringify({ username, password }));
}

const lastAuthAddress = (entries: Entry[]) => entries.filter((entry) => entry.type === "auth").at(-1)?.ip;

// [case, X-Forwarded-For lines, the address used with the switch on]
const MATRIX: Array<[string, string[], string]> = [
  ["single IPv4", ["203.0.113.7"], "203.0.113.7"],
  ["single IPv4 with spaces around it", ["  203.0.113.7  "], "203.0.113.7"],
  ["single IPv6", ["2001:DB8:0:0::7"], "2001:db8::7"],
  ["IPv4-mapped IPv6", ["::ffff:203.0.113.7"], "203.0.113.7"],
  ["IPv4-mapped IPv6, hexadecimal", ["::FFFF:cb00:7107"], "203.0.113.7"],
  ["two lines", ["198.51.100.1", "203.0.113.7"], "127.0.0.1"],
  ["a comma list", ["198.51.100.1, 203.0.113.7"], "127.0.0.1"],
  ["a list without spaces", ["198.51.100.1,203.0.113.7"], "127.0.0.1"],
  ["IPv4 with a port", ["203.0.113.7:51234"], "127.0.0.1"],
  ["IPv6 in brackets with a port", ["[2001:db8::7]:443"], "127.0.0.1"],
  ["IPv6 in brackets", ["[2001:db8::7]"], "127.0.0.1"],
  ["IPv6 with a zone", ["fe80::1%en0"], "127.0.0.1"],
  ["garbage", ["not-an-address"], "127.0.0.1"],
  ["a leading zero", ["203.0.113.07"], "127.0.0.1"],
  ["an RFC 7239 value", ["for=203.0.113.7"], "127.0.0.1"],
  ["empty", [""], "127.0.0.1"],
  ["missing", [], "127.0.0.1"],
];

test("forwardedClientAddress: one X-Forwarded-For line holding one IP, else the peer", () => {
  for (const [name, values, expected] of MATRIX) {
    const rawHeaders = [`Host`, EXTERNAL_HOST, ...values.flatMap((value) => ["X-Forwarded-For", value])];
    assert.equal(forwardedClientAddress({ rawHeaders }, "127.0.0.1"), expected, name);
  }
  // The header name in any case, but still one line.
  assert.equal(forwardedClientAddress({ rawHeaders: ["x-forwarded-for", "203.0.113.7"] }, "::1"), "203.0.113.7");
  assert.equal(forwardedClientAddress({ rawHeaders: ["X-FORWARDED-FOR", "203.0.113.7", "x-forwarded-for", "203.0.113.7"] }, "::1"), "::1");
});

test("external route, switch on: the X-Forwarded-For cases decide the address in the log", async () => {
  const { entries, port } = await startViewer({ trustForwardedFor: true });
  for (const [index, [name, values, expected]] of MATRIX.entries()) {
    // A different name each time, so no case reaches the lockout.
    const reply = await viaProxy(port, values, { username: `nobody${index}`, password: "wrong" });
    assert.equal(reply.status, 401, `${name}: ${reply.body}`);
    assert.equal(lastAuthAddress(entries), expected, name);
  }
});

test("external route, Tailscale name: the X-Forwarded-For cases decide the address with the switch off too", async () => {
  const { entries, port } = await startViewer({ trustForwardedFor: false });
  for (const [index, [name, values, expected]] of MATRIX.entries()) {
    const reply = await viaProxy(port, values, { username: `nobody${index}`, password: "wrong" });
    assert.equal(reply.status, 401, `${name}: ${reply.body}`);
    assert.equal(lastAuthAddress(entries), expected, name);
  }
});

test("external route, manual address, switch off: every visitor is 127.0.0.1", async () => {
  const { entries, port, viewer } = await startViewer({ trustForwardedFor: false, externalUrl: MANUAL_ORIGIN });
  for (const [name, values] of MATRIX) {
    await viaProxy(port, values, { username: "nobody", password: "wrong", host: MANUAL_HOST });
    assert.equal(lastAuthAddress(entries), "127.0.0.1", name);
  }
  // Nor can a forwarded address be blocked.
  viewer.setBlockedAddresses([{ address: "203.0.113.7" }]);
  assert.equal((await viaProxy(port, ["203.0.113.7"], { host: MANUAL_HOST })).status, 200);
});

test("local route: X-Forwarded-For is never read, with or without the Tailscale address", async () => {
  for (const externalUrl of [EXTERNAL_ORIGIN, ""]) {
    const { entries, port, viewer } = await startViewer({ trustForwardedFor: true, externalUrl });
    const local = { host: "127.0.0.1", port };
    const host = `Host: 127.0.0.1:${port}`;
    // A proxied request isn't served on the local route at all (design §4.2).
    assert.equal((await raw(local, "GET /api/auth/status HTTP/1.1", [host, "X-Forwarded-For: 203.0.113.7"])).status, 421, externalUrl);
    viewer.setBlockedAddresses([{ address: "203.0.113.7" }]);
    const login = await raw(local, "POST /api/auth/login HTTP/1.1", [host, `Origin: http://127.0.0.1:${port}`], JSON.stringify({ username: "nobody", password: "wrong" }));
    assert.equal(login.status, 401, externalUrl);
    assert.equal(lastAuthAddress(entries), "127.0.0.1", externalUrl);
  }
});

test.skipIf(!lan)("LAN route: X-Forwarded-For is never read; the device's own address is used", async () => {
  // Same network and the Tailscale address are exclusive (design §4.8), so the switch is on alone.
  const { entries, port, viewer } = await startViewer({ trustForwardedFor: true, externalUrl: "", host: "0.0.0.0" });
  const address = { host: lan, port };
  const host = `Host: ${lan}:${port}`;
  const login = () => raw(address, "POST /api/auth/login HTTP/1.1", [host, `Origin: http://${lan}:${port}`, "X-Forwarded-For: 203.0.113.7"], JSON.stringify({ username: "nobody", password: "wrong" }));
  assert.equal((await login()).status, 401);
  assert.equal(lastAuthAddress(entries), lan);
  // Blocking the forwarded address doesn't touch this device; blocking the device does.
  viewer.setBlockedAddresses([{ address: "203.0.113.7" }]);
  assert.equal((await raw(address, "GET /api/auth/status HTTP/1.1", [host, "X-Forwarded-For: 203.0.113.7"])).status, 200);
  viewer.setBlockedAddresses([{ address: lan }]);
  assert.equal((await raw(address, "GET /api/auth/status HTTP/1.1", [host]).catch(() => ({ status: 0 }))).status, 0);
});

test("external route, switch on: one forwarded client's failures don't lock out another", async () => {
  const { entries, port } = await startViewer({ trustForwardedFor: true });
  const attempt = (forwardedFor: string, password: string) => viaProxy(port, [forwardedFor], { username: "admin", password });
  // Four failures, then the fifth locks: even the right password is refused from that device.
  for (let index = 0; index < 4; index += 1) assert.equal((await attempt("203.0.113.1", "wrong")).status, 401);
  assert.equal((await attempt("203.0.113.1", "wrong")).status, 429);
  assert.equal((await attempt("203.0.113.1", PASSWORD)).status, 429);
  const locked = entries.filter((entry) => entry.event === "login_locked");
  assert.deepEqual(locked.map((entry) => entry.ip), ["203.0.113.1", "203.0.113.1"]);
  assert.equal((await attempt("203.0.113.2", PASSWORD)).status, 200);
  assert.equal((await attempt("2001:db8::2", PASSWORD)).status, 200);
  // A value that isn't one address counts against the proxy itself, not against either device.
  for (let index = 0; index < 4; index += 1) assert.equal((await attempt("203.0.113.2, 203.0.113.1", "wrong")).status, 401);
  assert.equal((await attempt("203.0.113.2, 203.0.113.1", "wrong")).status, 429);
  assert.equal((await attempt("203.0.113.2", PASSWORD)).status, 200);
  assert.equal((await viaProxy(port, ["203.0.113.2:1"], { username: "admin", password: PASSWORD })).status, 429);
});

test("external route, manual address, switch off: every visitor shares one lockout per username", async () => {
  const { port } = await startViewer({ trustForwardedFor: false, externalUrl: MANUAL_ORIGIN });
  const attempt = (forwardedFor: string, password: string) => viaProxy(port, [forwardedFor], { username: "admin", password, host: MANUAL_HOST });
  for (let index = 0; index < 4; index += 1) assert.equal((await attempt("203.0.113.1", "wrong")).status, 401);
  assert.equal((await attempt("203.0.113.1", "wrong")).status, 429);
  assert.equal((await attempt("203.0.113.2", PASSWORD)).status, 429);
  // Another username is not locked.
  assert.equal((await viaProxy(port, ["203.0.113.2"], { username: "bob", password: PASSWORD, host: MANUAL_HOST })).status, 200);
});

test("external route, switch on: the block list applies to the forwarded address, live", async () => {
  const { entries, port, viewer } = await startViewer({ trustForwardedFor: true });
  const status = async (values: string[]) => (await viaProxy(port, values)).status;
  assert.equal(await status(["203.0.113.9"]), 200);
  viewer.setBlockedAddresses([{ address: "203.0.113.9" }, { address: "2001:db8::/32" }]);
  const refused = await viaProxy(port, ["203.0.113.9"]);
  assert.equal(refused.status, 403);
  assert.deepEqual(JSON.parse(refused.body), { error: "Access from this address is blocked" });
  assert.equal(await status(["::ffff:203.0.113.9"]), 403);
  assert.equal(await status(["2001:DB8::99"]), 403);
  assert.deepEqual(entries.filter((entry) => entry.event === "blocked").map((entry) => entry.ip), ["203.0.113.9", "2001:db8::99"]);
  // Another device through the same proxy is served.
  assert.equal(await status(["203.0.113.10"]), 200);
  // Not one address: the proxy's own, which is never blocked; no hop of the list is believed.
  for (const values of [["203.0.113.10, 203.0.113.9"], ["203.0.113.9, 203.0.113.10"], ["203.0.113.9", "203.0.113.9"], ["203.0.113.9:443"]]) {
    assert.equal(await status(values), 200, values.join(" | "));
  }
  viewer.setBlockedAddresses([]);
  assert.equal(await status(["203.0.113.9"]), 200);
});

// The notice entries in a log file, as Activity reads them after a restart.
async function noticeCount(logPath: string) {
  const text = await readFile(logPath, "utf8").catch(() => "");
  return text.split("\n").filter((line) => line.includes(`"event":"${NOTICE}"`)).length;
}

test("upgrade: the switch on without a Tailscale address shows a notice once in Activity (plugin)", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "settings.json");
  const logPath = join(dir, "access-log.jsonl");
  const managerFor = async () => {
    const accessLog = createAccessLog({ filePath: logPath });
    const manager = createServerManager({
      accessLog,
      lanAddressProvider: () => [],
      settingsStore: createSettingsStore({ filePath }),
    });
    cleanups.push(() => manager.stop());
    return { accessLog, manager };
  };
  // A hand-edited file from before this version: the switch on, no Tailscale address.
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: SECRET, host: "127.0.0.1", port: await freePort(), trustForwardedFor: true }));
  const first = await managerFor();
  await first.manager.start();
  const [entry] = first.accessLog.entries({ filters: [{ field: "event", value: NOTICE }] });
  assert.equal(entry.type, "system");
  assert.equal(entry.ip, "this computer");
  // A restart, and another plugin window later: still once.
  await first.manager.restart();
  await first.manager.stop();
  await first.accessLog.flush();
  assert.equal(await noticeCount(logPath), 1);
  const second = await managerFor();
  await second.manager.init();
  await second.manager.start();
  await second.manager.stop();
  await second.accessLog.flush();
  assert.equal(await noticeCount(logPath), 1);
  assert.equal(second.accessLog.entries({ filters: [{ field: "event", value: NOTICE }] }).length, 1);
});

// A port something else already listens on, so a viewer there fails to start.
async function occupiedPort() {
  const holder = createServer();
  await new Promise<void>((resolveListen) => holder.listen(0, "127.0.0.1", resolveListen));
  cleanups.push(() => new Promise((resolveClose) => holder.close(resolveClose)));
  return (holder.address() as { port: number }).port;
}

const notices = (recent: Entry[]) => recent.filter((entry) => entry.event === NOTICE);

test("upgrade: the plugin shows the notice when it opens with Auto start off, before any start", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: SECRET, host: "127.0.0.1", port: await freePort(), autoStart: false, trustForwardedFor: true }));
  const manager = createServerManager({ accessLog: createAccessLog({ filePath: join(dir, "access-log.jsonl") }), lanAddressProvider: () => [], settingsStore: createSettingsStore({ filePath }) });
  cleanups.push(() => manager.stop());
  const opened = await manager.init();
  assert.equal(opened.state, "stopped");
  // What Activity asks for when it first opens.
  const activity = async () => notices((await manager.accessLogSummary({ type: "system" })).recent);
  const [entry] = await activity();
  assert.equal(entry?.ip, "this computer");
  // Later starts keep the one entry.
  assert.equal((await manager.start()).state, "running");
  await manager.restart();
  assert.equal((await activity()).length, 1);
});

test("upgrade: the plugin shows the notice when its viewer can't start", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: SECRET, host: "127.0.0.1", port: await occupiedPort(), autoStart: true, trustForwardedFor: true }));
  const manager = createServerManager({ accessLog: createAccessLog({ filePath: join(dir, "access-log.jsonl") }), lanAddressProvider: () => [], settingsStore: createSettingsStore({ filePath }) });
  cleanups.push(() => manager.stop());
  assert.equal((await manager.init()).state, "error");
  assert.equal((await manager.start()).state, "error");
  assert.equal(notices((await manager.accessLogSummary({ type: "system" })).recent).length, 1);
});

test("upgrade: no notice when the switch is off or a Tailscale address is set (plugin)", async () => {
  for (const settings of [{ trustForwardedFor: false }, { trustForwardedFor: true, externalUrl: EXTERNAL_ORIGIN, authEnabled: true, authUsers: USERS }]) {
    const dir = await tempDir();
    const filePath = join(dir, "settings.json");
    await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: SECRET, host: "127.0.0.1", port: await freePort(), ...settings }));
    const accessLog = createAccessLog({ filePath: join(dir, "access-log.jsonl") });
    const manager = createServerManager({ accessLog, lanAddressProvider: () => [], settingsStore: createSettingsStore({ filePath }) });
    cleanups.push(() => manager.stop());
    const started = await manager.start();
    assert.equal(started.state, "running", JSON.stringify(settings));
    assert.equal(accessLog.entries({ filters: [{ field: "event", value: NOTICE }] }).length, 0, JSON.stringify(settings));
  }
});

test("upgrade: the standalone server shows the same notice once", async () => {
  const dir = await tempDir();
  const libraryPath = await createLibrary(dir);
  const settingsPath = join(dir, "settings.json");
  const logPath = join(dir, "log.jsonl");
  await writeFile(settingsPath, JSON.stringify({ port: await freePort(), host: "127.0.0.1", sessionSecret: SECRET, trustForwardedFor: true }));
  for (let run = 0; run < 2; run += 1) {
    const running = await runStandalone(["--settings", settingsPath, "--access-log", logPath, "--library", libraryPath], { log: () => {}, lanAddresses: [] });
    await running.stop();
    assert.equal(await noticeCount(logPath), 1, `run ${run + 1}`);
  }
});

async function standalonePanel(dir: string, settings: Record<string, unknown>) {
  const libraryPath = await createLibrary(dir);
  await writeFile(join(dir, "index.html"), "<title>Panel</title>");
  await writeFile(join(dir, "app.js"), "");
  await writeFile(join(dir, "settings.json"), JSON.stringify({ host: "127.0.0.1", sessionSecret: SECRET, trustForwardedFor: true, sharedLibraries: [{ path: libraryPath, name: "Photos" }], ...settings }));
  const running = await runStandalone(["--panel", "--panel-port", "0"], { log: () => {}, panelAssets: dir, panelStateDir: dir, lanAddresses: [] });
  cleanups.push(() => running.stop());
  const url = new URL(running.panelUrl);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin };
  return {
    // What the panel's Activity view asks for when it opens.
    activity: async () => notices((await (await fetch(`${url.origin}/api/activity?type=system`, { headers })).json()).recent),
    power: async (on: boolean) => fetch(`${url.origin}/api/servers/0/${on ? "start" : "stop"}`, { method: "POST", headers }),
    status: async () => (await fetch(`${url.origin}/api/status`, { headers })).json(),
  };
}

test("upgrade: the standalone panel shows the notice when it opens with Auto start off, before any start", async () => {
  const dir = await tempDir();
  const panel = await standalonePanel(dir, { port: await freePort(), autoStart: false });
  assert.notEqual((await panel.status()).servers[0].state, "running");
  const [entry] = await panel.activity();
  assert.equal(entry?.ip, "this computer");
  // The Start button, a Stop and another Start keep the one entry.
  assert.equal((await panel.power(true)).status, 200);
  assert.equal((await panel.status()).servers[0].state, "running");
  assert.equal((await panel.power(false)).status, 200);
  assert.equal((await panel.power(true)).status, 200);
  assert.equal((await panel.activity()).length, 1);
});

test("upgrade: the standalone server shows the notice when its viewer can't start", async () => {
  const panel = await standalonePanel(await tempDir(), { port: await occupiedPort(), autoStart: true });
  assert.notEqual((await panel.status()).servers[0].state, "running");
  assert.equal((await panel.activity()).length, 1);
  // The command line without the panel: no server starts, and the log file still has the notice.
  const dir = await tempDir();
  const libraryPath = await createLibrary(dir);
  const settingsPath = join(dir, "settings.json");
  const logPath = join(dir, "log.jsonl");
  await writeFile(settingsPath, JSON.stringify({ port: await occupiedPort(), host: "127.0.0.1", sessionSecret: SECRET, trustForwardedFor: true }));
  await assert.rejects(runStandalone(["--settings", settingsPath, "--access-log", logPath, "--library", libraryPath], { log: () => {}, lanAddresses: [] }));
  assert.equal(await noticeCount(logPath), 1);
});

test("recordOnce: an entry past the log's age doesn't hold back a new one", async () => {
  const dir = await tempDir();
  const filePath = join(dir, "log.jsonl");
  let clock = 1000;
  const log = createAccessLog({ filePath, maxAgeMs: 1000, now: () => clock });
  await log.load();
  const notice = { type: "system", event: NOTICE, ip: "this computer" };
  assert.ok(log.recordOnce(notice));
  assert.equal(log.recordOnce(notice), null);
  await log.flush();
  // The first notice is now past its age; the same log adds the replacement at once.
  clock = 2001;
  const replacement = log.recordOnce(notice);
  assert.equal(replacement?.at, 2001);
  assert.deepEqual(log.entries({ filters: [{ field: "event", value: NOTICE }] }).map((entry: Entry) => entry.at), [2001]);
  // Cleared: the next attempt adds it too.
  await log.clear();
  assert.ok(log.recordOnce(notice));
});

// The panel answers on its own port, on this computer only; a proxy never reaches it (design §4.10).
test("panel: a proxied request is refused even with the right Host, Origin and token", async () => {
  const assets = await tempDir();
  await writeFile(join(assets, "index.html"), "<title>Panel</title>");
  await writeFile(join(assets, "app.js"), "");
  const panel = await startStandalonePanel({ snapshot: () => ({ servers: [] }) }, { assets, port: 0 });
  cleanups.push(() => panel.stop());
  const url = new URL(panel.url);
  const address = { host: "127.0.0.1", port: panel.port };
  const host = `Host: 127.0.0.1:${panel.port}`;
  const token = `Authorization: Bearer ${url.hash.slice(1)}`;
  const origin = `Origin: ${url.origin}`;
  const get = (lines: string[], path = "/api/status") => raw(address, `GET ${path} HTTP/1.1`, lines);
  assert.equal((await get([host, token, origin])).status, 200);
  for (const proxy of ["X-Forwarded-For: 127.0.0.1", "X-Forwarded-Host: 127.0.0.1", "X-Forwarded-Proto: https", "Forwarded: for=127.0.0.1", "Via: 1.1 serve", "Tailscale-User-Login: someone@example.com"]) {
    const refused = await get([host, token, origin, proxy]);
    assert.equal(refused.status, 403, proxy);
    assert.match(JSON.parse(refused.body).error, /proxy/, proxy);
    // The page itself too, and a request that waits for 100 Continue never gets one.
    assert.equal((await get([host, proxy], "/")).status, 403, proxy);
    assert.deepEqual((await raw(address, "POST /api/activity/clear HTTP/1.1", [host, token, origin, proxy, "Expect: 100-continue"])).statuses, [403], proxy);
  }
  // Host, Origin and the token are still checked as before.
  assert.equal((await get([`Host: localhost:${panel.port}`, token, origin])).status, 403);
  assert.equal((await get([`Host: ${EXTERNAL_HOST}`, token, origin])).status, 403);
  assert.equal((await get([host, token, "Origin: https://evil.example"])).status, 403);
  assert.equal((await get([host, origin])).status, 401);
});

test("panel: its port is never the viewer's, so the Tailscale proxy can't be pointed at it by the viewer port", async () => {
  const dir = await tempDir();
  const libraryPath = await createLibrary(dir);
  await writeFile(join(dir, "index.html"), "<title>Panel</title>");
  await writeFile(join(dir, "app.js"), "");
  const probe = await startStandalonePanel({}, { assets: dir, port: 0 });
  const panelPort = probe.port;
  await probe.stop();
  await writeFile(join(dir, "settings.json"), JSON.stringify({
    port: panelPort,
    host: "127.0.0.1",
    sessionSecret: SECRET,
    autoStart: true,
    externalUrl: EXTERNAL_ORIGIN,
    authEnabled: true,
    authUsers: USERS,
    sharedLibraries: [{ path: libraryPath, name: "Photos" }],
  }));
  const running = await runStandalone(["--panel", "--panel-port", String(panelPort)], { log: () => {}, panelAssets: dir, panelStateDir: dir, lanAddresses: [] });
  cleanups.push(() => running.stop());
  const url = new URL(running.panelUrl);
  const status = await (await fetch(`${url.origin}/api/status`, { headers: { Authorization: `Bearer ${url.hash.slice(1)}` } })).json();
  assert.notEqual(status.servers[0].state, "running");
  assert.match(JSON.stringify(status), /The management panel uses port/);
});
