import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, test } from "vitest";

// The hold for settings that still use the removed built-in HTTPS: no listener, no certificate
// read, the fields kept as stored, and the ways to resolve it.

const require = createRequire(import.meta.url);
const GENERATED = resolve("dist/.generated/plugin-service");
const { LEGACY_HTTPS_EXIT_CODE } = require(`${GENERATED}/legacyHttps.cjs`);
const { createServerManager, createSettingsStore, hashPassword } = require(`${GENERATED}/runtime.cjs`);
const { createAccessLog } = require(`${GENERATED}/accessLog.cjs`);
const { resolveStandaloneConfig } = require(`${GENERATED}/standaloneConfig.cjs`);
const { parseArgs, runStandalone } = require(`${GENERATED}/standalone.cjs`);
const { epochPathFor, resolveSettingsPath } = require(`${GENERATED}/settingsLock.cjs`);

const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDCTCCAfGgAwIBAgIUUHUI19IWC5rws+d99s190uGba4owDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MDYxNjIyMjcwMVoXDTI2MDYx
NzIyMjcwMVowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAziaVUBHqOe5NcmSG4mnsffKo64ODe9ZoB8l96Al/yld0
tcJoKHTRgwLL67fK+f9LOS3A1Ed7Ur30Jn2j6qdbunvEn33iOD5/ym5Z4m27qTZa
o7BvwE15zIWG0TrRmyX9VkKCxFI+hNPBDzoxWgXL9W9Wct1J6zj8w66w3kVGCwbb
BDJCvQhlCHtr37y0tXrmq/BS+zDKjnrYu74EiIdzLS3vSuIsNRIof7lrAQx/ge3E
QLhNO/uN8rVzQi8kwOqo1IFVr1VaoLEwHBKouWOpSW18p4G6hN5FiReLxefjIQ7E
WbUhMP8+X1jrhJGOiXJxXlEHwRVojOU67sdGg5ts6wIDAQABo1MwUTAdBgNVHQ4E
FgQU1B2TXxhFVbcMuptpEIRezDgKTYEwHwYDVR0jBBgwFoAU1B2TXxhFVbcMuptp
EIRezDgKTYEwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAkcAv
bGai4a9TUY22UBP2OlGiaxHB2OfwU9JYBpbCDLu4kIfzJo3y/ZQUJG94wOhfmCXm
v4kL3f+nhUhZSqQQ2pX5hIBQEnX2slldF2SWEZHzV0zAYzXvJQI6ZVDeoshaenKw
LBo//8P4Ib6P3ZyilhUNGz/z8uP8WtqquSqbybr9qg0zlvhWD08r3LGy6fHXQx16
KOq1XqeW4djw1ChED9pPvHC6gl62XZdZnGdpDFukl1GatYeVuavj/pfTWbD+gxZt
BVFj1qe8tN05Zn00p5TLDj6hT10yHkgqpEwE5yX/oAGWgNQYO6S4ztyb+DRygBNX
YDTPEW/jxGS1PV3FtQ==
-----END CERTIFICATE-----
`;

const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDOJpVQEeo57k1y
ZIbiaex98qjrg4N71mgHyX3oCX/KV3S1wmgodNGDAsvrt8r5/0s5LcDUR3tSvfQm
faPqp1u6e8SffeI4Pn/KblnibbupNlqjsG/ATXnMhYbROtGbJf1WQoLEUj6E08EP
OjFaBcv1b1Zy3UnrOPzDrrDeRUYLBtsEMkK9CGUIe2vfvLS1euar8FL7MMqOeti7
vgSIh3MtLe9K4iw1Eih/uWsBDH+B7cRAuE07+43ytXNCLyTA6qjUgVWvVVqgsTAc
Eqi5Y6lJbXyngbqE3kWJF4vF5+MhDsRZtSEw/z5fWOuEkY6JcnFeUQfBFWiM5Tru
x0aDm2zrAgMBAAECggEAHnozzu+nGkNx7byQ+H5CeWhbst3xnWhYXvZaB+kHnImL
dqe0MG783oqWTVYRyx4EKALspDWhNN1icCJZDoMJm6taqV26CSisSehAn6oreVvQ
0KxwCRUrMaJ4CQzSGkbmik8w+AdUuNx5iV/IFhAPVEzOkhLHL+Bv9hooiePh9BUe
YA8u+IFV1wP/l2Amhq+WKerjkiBJR5b/f/kY1FVuozT5XuQZkvOkNAgeGETeihMo
z5ptBBOvV99BIuQNdar7drx//PB5VBvBf+Mblo/2uUQAFp9MqSgf3nH6prFKCgho
6GSu2TNBSzmJgqfhZ5Xt9aHsf/kAhmNObeYTATwH4QKBgQDxPl6WXh5WcbSc96Rq
lfnjLNbvP1T6pKgnAtkh7gkzo4jA4Poms0KMulE1zJ/wM4mPoZwaK23M30RrMhCw
D+8WSd/PiS6rY7WsMNTE5lLeVJgoCtrPhKR2Ydnf+WazJvJ6g+sFCSym7OzbRkYi
lVbvZ24V6T+Z8t4+1mfgByvk2wKBgQDawrG/Pnyb75WRi6bxZzxmgwIZYfnKQyyG
k4tfpWX+au1S4RUO6W5mHgRbWPdbrf4/RpdVsLQiREeMlyfF/5NcmIeckcft3mP4
gD6C8dvWDCUCUXjUveL12JZkhZBcTdsAfl7v5vsiyEwS4WKyl8f5ZvGvPJgm604Q
YbS+ufiNMQKBgEJ7qruL0paGHX1IrhIFpOkbeVxTusqcSA8ANPCp1fVaMxzco3O4
4TVBP5IxAz7CJT3lDs0TfN4CBav5DypGKeCdmUVri+YFw5JhnrFovBuzen9Ghoi8
CErrqoyUAd6LdDWZV1J69chG8Pt5AWkUePHfMjJtpm55xQ/SLKxLragTAoGANar6
DF76Fw9p9DD8ndCj4spVI4ED1Pkx3TopQSfEo+v7mQ+bKPNfoDHRA9AJrzY6X6+j
xOP67UUvAHC80zhmIJtS+bhSAitC/14G9/z538NO+QifyiFjosil7LdPuTVoevCF
vfk+t0PIVgFxQzs1VhxJQqJs+W9U0XQG8ZuSPKECgYEAn1Tp2jfGYNP3PMIga+x4
Fs7kGfPpF5Hzr7BSX0JyO+yPBx0fa5Wrsucxp2FkDLJ6LwTRdvkY5bM+VT51nlFo
bu1QSNvgUss8oktuc64gskM0g+S1jmDwxsuSHLzdNKNilVy3qqUxpDzR7L8xgndH
j9au/Rn/iKVsbCyRku14oFc=
-----END PRIVATE KEY-----
`;

const SECRET = "legacy-https-test-secret-0123456789abcdef";
const USERS = [{ username: "admin", passwordHash: hashPassword("correct horse"), role: "admin" }];
const TAILSCALE = "https://mac.tail1234.ts.net";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "emps-s5-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function freePort() {
  const reservation = createServer();
  await new Promise<void>((resolveListen) => reservation.listen(0, "127.0.0.1", resolveListen));
  const { port } = reservation.address() as { port: number };
  await new Promise<void>((resolveClose) => reservation.close(() => resolveClose()));
  return port;
}

// Whether anything accepts a connection on the port.
function listening(port: number) {
  return new Promise<boolean>((resolveProbe) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolveProbe(true); });
    socket.once("error", () => resolveProbe(false));
  });
}

async function createLibrary(dir: string, name = "Photos") {
  const libraryPath = join(dir, `${name}.library`);
  const itemDir = join(libraryPath, "images", "A.info");
  await mkdir(itemDir, { recursive: true });
  await writeFile(join(libraryPath, "metadata.json"), JSON.stringify({ folders: [], smartFolders: [], tagsGroups: [], applicationVersion: "4.0.0" }));
  await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ A: 1, all: 1 }));
  await writeFile(join(itemDir, "metadata.json"), JSON.stringify({ id: "A", name: "sunset", ext: "jpg", tags: [], folders: [], modificationTime: 1 }));
  await writeFile(join(itemDir, "sunset.jpg"), "sunset");
  return libraryPath;
}

// Real certificate files, and what they hold and when they were last changed, to show nothing
// touched them.
async function certificates(dir: string) {
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");
  await writeFile(certPath, TEST_TLS_CERT);
  await writeFile(keyPath, TEST_TLS_KEY);
  const fingerprint = async () => Promise.all([certPath, keyPath].map(async (path) => `${await readFile(path, "utf8")}|${(await stat(path)).mtimeMs}`));
  return { certPath, keyPath, untouched: (() => { const before = fingerprint(); return async () => assert.deepEqual(await fingerprint(), await before); })() };
}

async function settingsFile(dir: string, settings: Record<string, unknown>) {
  const filePath = join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: SECRET, host: "127.0.0.1", ...settings }, null, 2));
  return filePath;
}

const stored = async (filePath: string) => JSON.parse(await readFile(filePath, "utf8"));
const epochOf = async (filePath: string) => readFile(epochPathFor(await resolveSettingsPath(filePath)), "utf8");

function pluginManager(filePath: string, extra: Record<string, unknown> = {}) {
  const manager = createServerManager({
    accessLog: createAccessLog({ filePath: `${filePath}.log` }),
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
    ...extra,
  });
  cleanups.push(() => manager.stop());
  return manager;
}

test("the effective value per source: settings, standalone.json, an inherited true with a server's false, a string", async () => {
  const dir = await tempDir();
  const photos = await createLibrary(dir);
  const settingsPath = await settingsFile(dir, { port: await freePort(), httpsEnabled: true, httpsCertPath: "/nowhere/cert.pem", httpsKeyPath: "/nowhere/key.pem" });
  const configPath = join(dir, "standalone.json");
  await writeFile(configPath, JSON.stringify({ servers: [
    { port: await freePort(), libraries: [photos] },
    { port: await freePort(), libraries: [photos], httpsEnabled: false },
    { port: await freePort(), libraries: [photos], httpsEnabled: "false" },
    { port: await freePort(), libraries: [photos], httpsEnabled: true },
  ] }));
  const config = await resolveStandaloneConfig({ settingsPath, configPath });
  assert.deepEqual(config.servers.map((server: { legacyHttps: unknown }) => server.legacyHttps), [
    { value: "on", raw: true, source: settingsPath },
    { value: "off", raw: false, source: configPath },
    { value: "invalid", raw: "false", source: configPath },
    { value: "on", raw: true, source: configPath },
  ]);
  // The boolean reading stays as it was: "false" reads as on.
  assert.deepEqual(config.servers.map((server: { httpsEnabled: boolean }) => server.httpsEnabled), [true, false, true, true]);

  // The same rule in the plugin's settings.
  for (const [value, expected] of [[true, "on"], [false, "off"], [undefined, "off"], ["false", "invalid"], [1, "invalid"], [null, "invalid"]] as const) {
    const filePath = await settingsFile(await tempDir(), { port: 41532, ...(value === undefined ? {} : { httpsEnabled: value }) });
    assert.equal((await createSettingsStore({ filePath }).load()).legacyHttps, expected, String(value));
  }
});

test("held: settings true, a string, and missing certificate files give their codes without reading any file (plugin)", async () => {
  for (const [httpsEnabled, code] of [[true, "legacy_https_unresolved"], ["false", "legacy_https_invalid"]] as const) {
    const dir = await tempDir();
    const port = await freePort();
    // Neither path exists: a read would fail the start with ENOENT instead of the hold's code.
    const filePath = await settingsFile(dir, { port, httpsEnabled, httpsCertPath: join(dir, "missing-cert.pem"), httpsKeyPath: join(dir, "missing-key.pem") });
    const manager = pluginManager(filePath);
    const status = await manager.start();
    assert.equal(status.state, "blocked", String(httpsEnabled));
    assert.equal(status.startBlock.code, code);
    assert.deepEqual(status.legacyHttps, { value: httpsEnabled === true ? "on" : "invalid", held: true, notice: "removed" });
    assert.equal(await listening(port), false);
  }
});

test("held: Auto start skips the server; a fixed file starts it at the next start", async () => {
  const dir = await tempDir();
  const port = await freePort();
  const filePath = await settingsFile(dir, { port, autoStart: true, httpsEnabled: true, httpsCertPath: "/nowhere/cert.pem", httpsKeyPath: "/nowhere/key.pem" });
  const factoryCalls: unknown[] = [];
  const { createViewerServer } = require(`${GENERATED}/viewerServer.cjs`);
  const manager = pluginManager(filePath, {
    viewerServerFactory: (options: Record<string, unknown>) => {
      factoryCalls.push(options);
      return createViewerServer(options);
    },
  });
  const opened = await manager.init();
  assert.equal(opened.state, "blocked");
  assert.equal(opened.startBlock.code, "legacy_https_unresolved");
  assert.equal(factoryCalls.length, 0);
  assert.equal(await listening(port), false);
  // Restart after a fix by hand: a new plan from the file, never a cached viewer.
  await writeFile(filePath, JSON.stringify({ ...(await stored(filePath)), httpsEnabled: false }));
  const started = await manager.start();
  assert.equal(started.state, "running");
  assert.match(started.url, /^http:/);
  assert.equal(factoryCalls.length, 1);
  assert.equal(await listening(port), true);
});

test("held: saves in the plugin keep the marker, related or not, and read no certificate", async () => {
  const dir = await tempDir();
  const marker = { httpsEnabled: "false", httpsCertPath: "  ~/certs/cert.pem ", httpsKeyPath: "/nowhere/key.pem" };
  const filePath = await settingsFile(dir, { port: await freePort(), ...marker });
  const manager = pluginManager(filePath);
  const { settingsRevision } = await manager.status();
  // The form sends every field, HTTPS ones included; while held they are read-only.
  await manager.saveSettings({ revision: settingsRevision, port: await freePort(), httpsEnabled: true, httpsCertPath: "/other/cert.pem", httpsKeyPath: "" });
  const keep = async (label: string) => {
    const file = await stored(filePath);
    assert.deepEqual({ httpsEnabled: file.httpsEnabled, httpsCertPath: file.httpsCertPath, httpsKeyPath: file.httpsKeyPath }, marker, label);
  };
  await keep("form save");
  // Unrelated saves: a block, an unblock, and a settings file that needs migrating.
  await manager.blockAddress("203.0.113.5");
  await manager.unblockAddress("203.0.113.5");
  await keep("block list");
  await writeFile(filePath, JSON.stringify({ ...(await stored(filePath)), settingsVersion: 1 }));
  await createSettingsStore({ filePath }).load();
  assert.equal((await stored(filePath)).settingsVersion, 2);
  await keep("migration");
  assert.equal((await manager.start()).startBlock.code, "legacy_https_invalid");
});

test("held: Close hides the notice and resolves nothing; the previous release's closed notice doesn't hide it", async () => {
  const dir = await tempDir();
  // The previous release's "will be removed" notice, closed there.
  const filePath = await settingsFile(dir, { port: await freePort(), httpsEnabled: true, httpsCertPath: "/nowhere/cert.pem", httpsKeyPath: "/nowhere/key.pem", legacyHttpsNoticeDismissed: "removal_warning" });
  // After the update, the hold's own notice shows.
  const manager = pluginManager(filePath);
  assert.deepEqual((await manager.status()).legacyHttps, { value: "on", held: true, notice: "removed" });
  // Close doesn't sign anyone out: the epoch stays.
  const epoch = await createSettingsStore({ filePath }).ensureEpoch();
  const closed = await manager.dismissLegacyHttpsNotice();
  assert.deepEqual(closed.legacyHttps, { value: "on", held: true, notice: null });
  const file = await stored(filePath);
  assert.equal(file.legacyHttpsNoticeDismissed, "removed");
  assert.equal(file.httpsEnabled, true);
  assert.equal(await epochOf(filePath).catch(() => ""), epoch);
  const status = await manager.start();
  assert.equal(status.state, "blocked");
  assert.equal(status.startBlock.code, "legacy_https_unresolved");
});

test("held: resolve to Tailscale or to plain HTTP leaves the server stopped and signs everyone out; the next Start is an ordinary start; the certificates are left alone (plugin)", async () => {
  for (const resolution of [{ to: "tailscale", externalUrl: TAILSCALE }, { to: "http" }] as const) {
    const dir = await tempDir();
    const { certPath, keyPath, untouched } = await certificates(dir);
    const port = await freePort();
    const filePath = await settingsFile(dir, { port, host: "0.0.0.0", authEnabled: true, authUsers: USERS, httpsEnabled: true, httpsCertPath: certPath, httpsKeyPath: keyPath });
    const manager = pluginManager(filePath);
    assert.equal((await manager.start()).state, "blocked");
    // A held start creates no epoch: none exists until the resolution writes a new one.
    const epoch = await epochOf(filePath).catch(() => "");
    const resolved = await manager.resolveLegacyHttps({ ...resolution, revision: (await manager.status()).settingsRevision });
    assert.equal(resolved.state, "stopped", resolution.to);
    assert.equal(resolved.startBlock ?? null, null, "the hold's refusal is gone");
    assert.deepEqual(resolved.legacyHttps, { value: "off", held: false, notice: null });
    assert.equal(await listening(port), false, "nothing listens until Start");
    const status = await manager.start();
    assert.equal(status.state, "running", resolution.to);
    const file = await stored(filePath);
    assert.equal(file.httpsEnabled, false);
    if (resolution.to === "tailscale") {
      assert.equal(file.externalUrl, TAILSCALE);
      assert.equal(file.host, "127.0.0.1");
      assert.equal(status.url, TAILSCALE);
    } else {
      assert.equal(file.host, "0.0.0.0");
      assert.match(status.url, /^http:/);
    }
    assert.notEqual(await epochOf(filePath), epoch, resolution.to);
    assert.equal(await listening(port), true);
    await untouched();
  }
});

async function standalonePanel(dir: string, settings: Record<string, unknown>) {
  const photos = await createLibrary(dir);
  await writeFile(join(dir, "index.html"), "<title>Panel</title>");
  await writeFile(join(dir, "app.js"), "");
  const settingsPath = await settingsFile(dir, { sharedLibraries: [{ path: photos, name: "Photos" }], ...settings });
  const running = await runStandalone(["--panel", "--panel-port", "0"], { log: () => {}, panelAssets: dir, panelStateDir: dir, lanAddresses: [] });
  cleanups.push(() => running.stop());
  const url = new URL(running.panelUrl);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const post = (path: string, body: unknown = {}) => fetch(url.origin + path, { method: "POST", headers, body: JSON.stringify(body) });
  const get = async (path: string) => (await fetch(url.origin + path, { headers })).json();
  return { get, post, settingsPath };
}

test("held: the panel's Auto start skips the server; saves keep the marker; Close resolves nothing; both resolutions leave it stopped for an ordinary Start", async () => {
  for (const resolution of [{ action: "tailscale", externalUrl: TAILSCALE }, { action: "http" }]) {
    const dir = await tempDir();
    const { certPath, keyPath, untouched } = await certificates(dir);
    const port = await freePort();
    const marker = { httpsEnabled: true, httpsCertPath: certPath, httpsKeyPath: keyPath };
    const panel = await standalonePanel(dir, { port, autoStart: true, authEnabled: true, authUsers: USERS, ...marker });
    const server = async () => (await panel.get("/api/status")).servers[0];
    assert.equal((await server()).error, "blocked: legacy_https_unresolved");
    assert.deepEqual((await server()).legacyHttps, { value: "on", held: true, notice: "removed" });
    assert.equal(await listening(port), false);
    // A settings save from the form and a block: the marker stays.
    const { revision, settings } = await panel.get("/api/settings");
    assert.equal((await panel.post("/api/settings", { revision, settings: { ...settings, port: String(await freePort()), httpsEnabled: false } })).status, 200);
    assert.equal((await panel.post("/api/settings/block", { address: "203.0.113.5" })).status, 200);
    const file = await stored(panel.settingsPath);
    assert.deepEqual({ httpsEnabled: file.httpsEnabled, httpsCertPath: file.httpsCertPath, httpsKeyPath: file.httpsKeyPath }, marker);
    assert.equal((await panel.post("/api/servers/0/start")).status, 200);
    assert.equal((await server()).error, "blocked: legacy_https_unresolved");
    // Close.
    const closed = await (await panel.post("/api/settings/legacy-https", { action: "dismiss" })).json();
    assert.deepEqual(closed.servers[0].legacyHttps, { value: "on", held: true, notice: null });
    assert.equal((await stored(panel.settingsPath)).httpsEnabled, true);
    // Resolve.
    const epoch = await epochOf(panel.settingsPath);
    const reply = await panel.post("/api/settings/legacy-https", { ...resolution, revision: (await panel.get("/api/settings")).fileRevision });
    assert.equal(reply.status, 200, await reply.clone().text());
    assert.equal((await reply.json()).servers[0].state, "stopped", resolution.action);
    assert.equal(await listening(port), false, "nothing listens until Start");
    assert.equal((await panel.post("/api/servers/0/start")).status, 200);
    const resolved = (await panel.get("/api/status")).servers[0];
    assert.equal(resolved.state, "running", resolution.action);
    assert.deepEqual(resolved.legacyHttps, { value: "off", held: false, notice: null });
    assert.equal((await stored(panel.settingsPath)).httpsEnabled, false);
    if (resolution.action === "tailscale") assert.equal(resolved.url, TAILSCALE);
    assert.notEqual(await epochOf(panel.settingsPath), epoch);
    await untouched();
  }
});

async function cli(dir: string, servers: Array<Record<string, unknown>>, settings: Record<string, unknown> = {}) {
  const photos = await createLibrary(dir);
  const settingsPath = await settingsFile(dir, { port: await freePort(), ...settings });
  const configPath = join(dir, "standalone.json");
  await writeFile(configPath, JSON.stringify({ servers: servers.map((server) => ({ libraries: [photos], ...server })) }));
  const lines: string[] = [];
  const run = runStandalone(["--settings", settingsPath, "--config", configPath, "--access-log", join(dir, "log.jsonl")], { log: (line: string) => lines.push(line), lanAddresses: [] });
  return { configPath, lines, run, settingsPath };
}

test("held CLI: one held server among several is skipped with what to change; the others start", async () => {
  const dir = await tempDir();
  const { certPath, keyPath, untouched } = await certificates(dir);
  const [first, second] = [await freePort(), await freePort()];
  const { configPath, lines, run, settingsPath } = await cli(dir, [{ port: first }, { port: second, httpsEnabled: true, httpsCertPath: certPath, httpsKeyPath: keyPath }]);
  const running = await run;
  cleanups.push(() => running.stop());
  assert.equal(await listening(first), true);
  assert.equal(await listening(second), false);
  const text = lines.join("\n");
  const source = configPath.replace(require("node:os").homedir(), "~");
  assert.ok(text.includes([
    `Server 2 (port ${second}, from ${source}) was not started:`,
    "it uses the removed built-in HTTPS.",
    `  For Tailscale: in server 2 of ${source}, set "httpsEnabled": false and "host": "127.0.0.1",`,
    // Users and password protection come from the settings file named with --settings.
    `    add "externalUrl": "https://<name>.ts.net", and ${password(settingsPath)}.`,
    `  For unencrypted access on this network: in server 2 of ${source}, set "httpsEnabled": false and remove "externalUrl".`,
  ].join("\n")), text);
  // The marker is the entry's own, so no other server depends on it.
  assert.doesNotMatch(text, /stay held/);
  assert.doesNotMatch(text, /Server 1 \(/);
  await untouched();
});

test("held CLI: every server held exits with the documented code and one message per server", async () => {
  const dir = await tempDir();
  const [first, second] = [await freePort(), await freePort()];
  // The first inherits true from settings.json; the second has its own string.
  const { lines, run } = await cli(dir, [{ port: first }, { port: second, httpsEnabled: "false" }], { httpsEnabled: true, httpsCertPath: "/nowhere/cert.pem", httpsKeyPath: "/nowhere/key.pem" });
  const error = await run.then(() => null, (failure: unknown) => failure as Error & { exitCode?: number });
  assert.ok(error);
  assert.equal(error.exitCode, LEGACY_HTTPS_EXIT_CODE);
  assert.match(error.message, /every server uses the removed built-in HTTPS/);
  const text = lines.join("\n");
  assert.match(text, new RegExp(`Server 1 \\(port ${first}, from .*settings\\.json\\) was not started:\nit uses the removed built-in HTTPS\\.`));
  assert.match(text, new RegExp(`Server 2 \\(port ${second}, from .*standalone\\.json\\) was not started:\nits "httpsEnabled" is "false", which is neither true nor false, and built-in HTTPS was removed\\.`));
  assert.equal(text.match(/was not started:/g)?.length, 2);
  assert.equal(await listening(first), false);
  assert.equal(await listening(second), false);
});

const tilde = (path: string) => path.replace(require("node:os").homedir(), "~");
const password = (settingsPath: string) => `turn on password protection in ${tilde(settingsPath)} (open it with --panel --settings <file>)`;
// The settings file named with --settings, on a line of its own after the instructions.
const fileLines = (settingsPath: string) => ["  <file>, as one argument:", `    ${settingsPath}`].join("\n");

// A held CLI run whose --settings path has spaces, a quote and a dollar sign: its output, and the path it printed.
async function heldWithAwkwardSettingsPath() {
  const dir = join(await tempDir(), "migration with spaces");
  await mkdir(dir, { recursive: true });
  const photos = await createLibrary(dir);
  const port = await freePort();
  const settingsPath = join(dir, "variant's $folder settings.json");
  await writeFile(settingsPath, JSON.stringify({ settingsVersion: 2, sessionSecret: SECRET, host: "127.0.0.1", port, httpsEnabled: true }, null, 2));
  const lines: string[] = [];
  const error = await runStandalone(["--settings", settingsPath, "--library", photos, "--port", String(port), "--access-log", join(dir, "log.jsonl")], { log: (line: string) => lines.push(line), lanAddresses: [] })
    .then(() => null, (failure: unknown) => failure as Error & { exitCode?: number });
  assert.equal(error?.exitCode, LEGACY_HTTPS_EXIT_CODE);
  const text = lines.join("\n");
  const all = text.split("\n");
  const printed = all[all.indexOf("  <file>, as one argument:") + 1].slice(4);
  return { settingsPath, text, printed };
}

test("held CLI: a --settings path with spaces or a quote is printed on its own line, as it is, and the command names it with a placeholder", async () => {
  const { settingsPath, text, printed } = await heldWithAwkwardSettingsPath();
  // No quoting for a guessed shell: the command has the placeholder, and the path is a line of its own.
  assert.match(text, /\(open it with --panel --settings <file>\),$/m);
  assert.ok(text.includes(fileLines(settingsPath)), text);
  // The printed path, as one argument, names that file.
  assert.equal(parseArgs(["--panel", "--settings", printed]).settingsPath, settingsPath);
});

// Only where a POSIX shell exists; native Windows has none at /bin/sh.
test.skipIf(!existsSync("/bin/sh"))("held CLI, POSIX shell only (skipped without /bin/sh): the printed --settings path, single-quoted, stays one argument with its spaces, quote and dollar sign", async () => {
  const { settingsPath, printed } = await heldWithAwkwardSettingsPath();
  const quoted = `'${printed.replace(/'/g, "'\\''")}'`;
  const words = require("node:child_process").execFileSync("/bin/sh", ["-c", `printf '%s\\n' --panel --settings ${quoted}`], { encoding: "utf8" }).split("\n").slice(0, -1);
  assert.deepEqual(words, ["--panel", "--settings", settingsPath]);
});

test("held CLI: an entry that inherits true says to change the entry, and that the others stay held", async () => {
  const dir = await tempDir();
  const [first, second] = [await freePort(), await freePort()];
  const { configPath, lines, run, settingsPath } = await cli(dir, [{ port: first }, { port: second }], { httpsEnabled: true, authEnabled: true, authUsers: USERS });
  await run.then(() => assert.fail("every server is held"), () => {});
  const text = lines.join("\n");
  assert.ok(text.includes([
    `Server 1 (port ${first}, from ${tilde(settingsPath)}) was not started:`,
    "it uses the removed built-in HTTPS.",
    `  For Tailscale: in server 1 of ${tilde(configPath)}, set "httpsEnabled": false and "host": "127.0.0.1",`,
    `    add "externalUrl": "https://<name>.ts.net", and ${password(settingsPath)}.`,
    `  For unencrypted access on this network: in server 1 of ${tilde(configPath)}, set "httpsEnabled": false and remove "externalUrl".`,
    `  Other servers that take "httpsEnabled" from ${tilde(settingsPath)} stay held.`,
  ].join("\n")), text);
  // Following it for server 1 starts server 1 on its address; server 2 stays held.
  const photos = await createLibrary(dir, "Again");
  await writeFile(configPath, JSON.stringify({ servers: [
    { libraries: [photos], port: first, httpsEnabled: false, host: "127.0.0.1", externalUrl: TAILSCALE },
    { libraries: [photos], port: second },
  ] }));
  const again = await runStandalone(["--settings", settingsPath, "--config", configPath, "--access-log", join(dir, "log2.jsonl")], { log: () => {}, lanAddresses: [] });
  cleanups.push(() => again.stop());
  assert.equal(await listening(first), true);
  assert.equal(await listening(second), false);
  const config = await resolveStandaloneConfig({ settingsPath, configPath });
  assert.equal(config.servers[0].externalUrl, TAILSCALE);
});

test("held CLI: with --library, the address goes on the command line and the marker in the settings file", async () => {
  const dir = await tempDir();
  const photos = await createLibrary(dir);
  const port = await freePort();
  const settingsPath = await settingsFile(dir, { port, httpsEnabled: true, authEnabled: true, authUsers: USERS });
  const lines: string[] = [];
  const argv = ["--settings", settingsPath, "--library", photos, "--port", String(port), "--access-log", join(dir, "log.jsonl")];
  const error = await runStandalone(argv, { log: (line: string) => lines.push(line), lanAddresses: [] }).then(() => null, (failure: unknown) => failure as Error & { exitCode?: number });
  assert.equal(error?.exitCode, LEGACY_HTTPS_EXIT_CODE);
  const text = lines.join("\n");
  assert.ok(text.includes([
    `  For Tailscale: set "httpsEnabled": false in ${tilde(settingsPath)}, ${password(settingsPath)},`,
    "    and add --host 127.0.0.1 --external-url https://<name>.ts.net to this command.",
    `  For unencrypted access on this network: set "httpsEnabled": false in ${tilde(settingsPath)}, and leave out --external-url.`,
  ].join("\n")), text);
  assert.doesNotMatch(text, /standalone\.json/);
  // Following it starts the server on the Tailscale address.
  await writeFile(settingsPath, JSON.stringify({ ...(await stored(settingsPath)), httpsEnabled: false }));
  const tailscale = ["--host", "127.0.0.1", "--external-url", TAILSCALE];
  assert.equal((await resolveStandaloneConfig({ settingsPath, libraries: [photos], port: String(port), host: "127.0.0.1", externalUrl: TAILSCALE })).servers[0].externalUrl, TAILSCALE);
  const running = await runStandalone([...argv, ...tailscale], { log: () => {}, lanAddresses: [] });
  cleanups.push(() => running.stop());
  assert.equal(await listening(port), true);
});

test("held CLI: the plugin's shared libraries take no address, so the lines say to name the server; with the plugin's own settings, password protection is set in the plugin", async () => {
  const dir = await tempDir();
  const photos = await createLibrary(dir);
  // The plugin's own settings file and no standalone.json, in this home folder.
  const stateDir = join(dir, ".eagle-media-preview-server");
  await mkdir(stateDir, { recursive: true });
  const settingsPath = await settingsFile(stateDir, { port: await freePort(), httpsEnabled: true, externalUrl: TAILSCALE, libraryProtectionEnabled: true, sharedLibraries: [{ path: photos, name: "Photos" }] });
  const home = process.env.HOME;
  process.env.HOME = dir;
  try {
    const lines: string[] = [];
    const error = await runStandalone(["--access-log", join(dir, "log.jsonl")], { log: (line: string) => lines.push(line), lanAddresses: [] })
      .then(() => null, (failure: unknown) => failure as Error & { exitCode?: number });
    assert.equal(error?.exitCode, LEGACY_HTTPS_EXIT_CODE);
    const text = lines.join("\n");
    const settings = tilde(settingsPath);
    assert.ok(text.includes([
      `  For Tailscale: set "httpsEnabled": false in ${settings}, turn on password protection in the plugin, and run with`,
      "    --library <path> --host 127.0.0.1 --external-url https://<name>.ts.net,",
      `    or list the server with its "externalUrl" in ${tilde(join(dir, ".eagle-media-preview-server", "standalone.json"))}. The shared libraries take no address.`,
      `  For unencrypted access on this network: set "httpsEnabled": false in ${settings}.`,
    ].join("\n")), text);
  } finally {
    process.env.HOME = home;
  }
});

test("held CLI: an inherited true with the server's own false starts that server", async () => {
  const dir = await tempDir();
  const port = await freePort();
  const { run } = await cli(dir, [{ port, httpsEnabled: false }], { httpsEnabled: true, httpsCertPath: "/nowhere/cert.pem", httpsKeyPath: "/nowhere/key.pem" });
  const running = await run;
  cleanups.push(() => running.stop());
  assert.equal(await listening(port), true);
});

type Resolution = { to: "tailscale"; externalUrl: string } | { to: "http" };

// One management path on a settings file: resolve as the banner would, with the revision of the
// settings it was shown for, and what the server is doing.
async function managementPath(kind: "plugin" | "panel", dir: string, settings: Record<string, unknown>) {
  if (kind === "plugin") {
    const filePath = await settingsFile(dir, settings);
    const manager = pluginManager(filePath);
    await manager.status();
    return {
      filePath,
      revision: async () => (await manager.status()).settingsRevision as string,
      resolve: async (resolution: Resolution, revision?: string) => {
        try {
          const status = await manager.resolveLegacyHttps({ ...resolution, ...(revision === undefined ? {} : { revision }) });
          return { ok: true, state: status.state as string, url: status.url as string, legacyHttps: status.legacyHttps };
        } catch (error) {
          return { ok: false, error: String((error as Error).message) };
        }
      },
      state: async () => (await manager.status()).state as string,
      // An ordinary Start.
      start: async () => {
        const status = await manager.start();
        return { state: status.state as string, url: status.url as string };
      },
      saveAutoStart: async () => manager.saveSettings({ revision: (await manager.status()).settingsRevision, autoStart: true }),
    };
  }
  const panel = await standalonePanel(dir, { autoStart: false, ...settings });
  return {
    filePath: panel.settingsPath,
    // The banner's revision: the one a resolution sends.
    revision: async () => (await panel.get("/api/settings")).fileRevision as string,
    resolve: async (resolution: Resolution, revision?: string) => {
      const body = resolution.to === "tailscale" ? { action: "tailscale", externalUrl: resolution.externalUrl } : { action: "http" };
      const reply = await panel.post("/api/settings/legacy-https", { ...body, ...(revision === undefined ? {} : { revision }) });
      const json = await reply.json();
      if (reply.status !== 200) return { ok: false, status: reply.status, error: String(json.error) };
      const server = json.servers[0];
      return { ok: true, state: server.state === "running" ? "running" : server.state, url: server.url as string, legacyHttps: server.legacyHttps };
    },
    state: async () => (await panel.get("/api/status")).servers[0].state as string,
    start: async () => {
      const reply = await panel.post("/api/servers/0/start");
      assert.equal(reply.status, 200, await reply.clone().text());
      const server = (await panel.get("/api/status")).servers[0];
      return { state: server.state as string, url: server.url as string };
    },
    saveAutoStart: async () => {
      const reply = await panel.post("/api/settings/switch", { revision: (await panel.get("/api/settings")).revision, field: "autoStart", checked: true });
      assert.equal(reply.status, 200, await reply.clone().text());
    },
  };
}

const PATHS = ["plugin", "panel"] as const;

test("a resolution writes false and reads off, also for a stored null, 0, \"\" or \"false\"", async () => {
  for (const kind of PATHS) {
    for (const httpsEnabled of [null, 0, "", "false"]) {
      for (const resolution of [{ to: "tailscale", externalUrl: TAILSCALE }, { to: "http" }] as const) {
        const label = `${kind} ${JSON.stringify(httpsEnabled)} ${resolution.to}`;
        const dir = await tempDir();
        const path = await managementPath(kind, dir, { port: await freePort(), authEnabled: true, authUsers: USERS, httpsEnabled });
        const result = await path.resolve(resolution, await path.revision());
        assert.ok(result.ok, `${label}: ${result.error}`);
        assert.equal(result.state, "stopped", label);
        assert.equal((await path.start()).state, "running", label);
        assert.deepEqual(result.legacyHttps, { value: "off", held: false, notice: null }, label);
        assert.equal((await stored(path.filePath)).httpsEnabled, false, label);
        assert.equal((await createSettingsStore({ filePath: path.filePath }).load()).legacyHttps, "off", label);
      }
    }
  }
});

test("a stale, repeated or unconfirmed resolution writes nothing, keeps the epoch and starts nothing", async () => {
  const other = "https://other.tail1234.ts.net";
  for (const kind of PATHS) {
    const dir = await tempDir();
    const port = await freePort();
    const path = await managementPath(kind, dir, { port, authEnabled: true, authUsers: USERS, httpsEnabled: true });
    const shown = await path.revision();
    const stateBefore = await path.state();
    // Another window resolves the same file to another address first.
    await createSettingsStore({ filePath: path.filePath }).save({ httpsEnabled: false, externalUrl: other, host: "127.0.0.1" }, { legacyHttpsHold: true, resolveLegacyHttps: true });
    const afterOther = await readFile(path.filePath, "utf8");
    const epoch = await epochOf(path.filePath);
    const unchanged = async (label: string) => {
      assert.equal(await readFile(path.filePath, "utf8"), afterOther, `${kind} ${label}: settings`);
      assert.equal(await epochOf(path.filePath), epoch, `${kind} ${label}: epoch`);
      assert.equal(await path.state(), stateBefore, `${kind} ${label}: state`);
      assert.equal(await listening(port), false, `${kind} ${label}: listener`);
    };
    // The action chosen for the settings before that.
    const stale = await path.resolve({ to: "tailscale", externalUrl: TAILSCALE }, shown);
    assert.equal(stale.ok, false, `${kind} stale`);
    assert.match(String(stale.error), /Reload settings/);
    await unchanged("stale");
    // Confirmed for the current settings, but they no longer use built-in HTTPS.
    const repeated = await path.resolve({ to: "http" }, await path.revision());
    assert.equal(repeated.ok, false, `${kind} repeated`);
    assert.match(String(repeated.error), /no longer uses built-in HTTPS/);
    await unchanged("repeated");
    // No revision at all.
    assert.equal((await path.resolve({ to: "http" })).ok, false, `${kind} unconfirmed`);
    await unchanged("unconfirmed");
  }
});

test("a resolution is refused, writing nothing (not even the epoch), after a raw marker edit since its revision, or for settings that can't start", async () => {
  const epochOrNone = (filePath: string) => epochOf(filePath).catch(() => "none");
  const refused = async (kind: string, label: string, path: Awaited<ReturnType<typeof managementPath>>, port: number, resolution: Resolution, revision: string, error: RegExp) => {
    const before = await readFile(path.filePath, "utf8");
    const epoch = await epochOrNone(path.filePath);
    const result = await path.resolve(resolution, revision);
    assert.equal(result.ok, false, `${kind} ${label}`);
    assert.match(String(result.error), error, `${kind} ${label}`);
    assert.equal(await readFile(path.filePath, "utf8"), before, `${kind} ${label}: settings`);
    assert.equal(await epochOrNone(path.filePath), epoch, `${kind} ${label}: epoch`);
    assert.equal(await listening(port), false, `${kind} ${label}: listener`);
  };
  for (const kind of PATHS) {
    // Edits that read the same: true and "false" both hold, and 1e400 and null parse to values
    // JSON.stringify writes the same (Infinity is written as null). The revision covers the file as stored.
    for (const [from, to] of [["true", '"false"'], ["1e400", "null"]]) {
      for (const resolution of [{ to: "tailscale", externalUrl: TAILSCALE }, { to: "http" }] as const) {
        const dir = await tempDir();
        const port = await freePort();
        const path = await managementPath(kind, dir, { port, authEnabled: true, authUsers: USERS, externalUrl: TAILSCALE, host: "127.0.0.1", httpsEnabled: "MARKER" });
        const marker = async (value: string) => writeFile(path.filePath, (await readFile(path.filePath, "utf8")).replace(/"httpsEnabled": [^,\n]+/, `"httpsEnabled": ${value}`));
        await marker(from);
        const shown = await path.revision();
        await marker(to);
        await refused(kind, `raw marker edit ${from} to ${to}, ${resolution.to}`, path, port, resolution, shown, /Settings changed on disk/);
      }
    }
    // The settings it would write fail the start check.
    for (const [label, extra, address] of [
      ["an address with a path", { authEnabled: true, authUsers: USERS, externalUrl: `${TAILSCALE}/path` }, `${TAILSCALE}/path`],
      ["no password user", {}, TAILSCALE],
    ] as const) {
      const dir = await tempDir();
      const port = await freePort();
      const path = await managementPath(kind, dir, { port, httpsEnabled: true, ...extra });
      await refused(kind, label, path, port, { to: "tailscale", externalUrl: address }, await path.revision(), /^Nothing was changed\./);
    }
  }
});

test("the verified plugin: Set up Tailscale asks about this Mac's name read now; a different or unreadable name at the resolution refuses it, writing nothing; the resolution leaves the server stopped, and the next Start is the ordinary start with its own name read", async () => {
  const other = "https://mac.tail9999.ts.net";
  const dir = await tempDir();
  const port = await freePort();
  const filePath = await settingsFile(dir, { port, authEnabled: true, authUsers: USERS, externalUrl: TAILSCALE, httpsEnabled: true });
  // What the reader answers, one per read; the last one repeats.
  type Read = { kind: "name"; dnsName: string; origin: string } | { kind: "unusable"; reason: string };
  const name = (origin: string): Read => ({ kind: "name", dnsName: new URL(origin).host, origin });
  const answers: Read[] = [];
  let last: Read = name(TAILSCALE);
  const tailscaleName = async () => (last = answers.shift() ?? last);
  const served: string[] = [];
  const viewerServerFactory = (options: { host: string; port: number; externalUrl: string }) => {
    served.push(options.externalUrl);
    let state = "stopped";
    return { start: async () => { state = "running"; }, stop: async () => { state = "stopped"; }, status: () => ({ state, host: options.host, port: options.port }) };
  };
  const manager = pluginManager(filePath, { tailscaleName, viewerServerFactory });
  await manager.status();
  // Asked about: this Mac's name now, not the saved one.
  answers.push(name(other));
  assert.equal(await manager.legacyTailscaleAddress(), other);
  const revision = (await manager.status()).settingsRevision;
  const before = await readFile(filePath, "utf8");
  const epoch = await epochOf(filePath).catch(() => "none");
  // While the question is open the name changes, or can't be read: refused, the file and the epoch
  // as they were, no viewer.
  for (const [read, error] of [
    [name(TAILSCALE), /This Mac's Tailscale address is now https:\/\/mac\.tail1234\.ts\.net\. Nothing was changed\./],
    [{ kind: "unusable", reason: "https_off" }, /Tailscale couldn't confirm this Mac's name, so nothing was changed\./],
  ] as const) {
    answers.push(read);
    await assert.rejects(manager.resolveLegacyHttps({ to: "tailscale", externalUrl: other, revision }), error);
    assert.equal(await readFile(filePath, "utf8"), before);
    assert.equal(await epochOf(filePath).catch(() => "none"), epoch);
    assert.deepEqual(served, [], "no viewer");
  }
  // The same name at the resolution: it only resolves, and the server stays stopped.
  answers.push(name(other));
  const resolved = await manager.resolveLegacyHttps({ to: "tailscale", externalUrl: other, revision });
  assert.equal(resolved.state, "stopped");
  assert.equal(resolved.startBlock, null);
  assert.deepEqual(served, [], "no viewer until Start");
  assert.deepEqual([(await stored(filePath)).externalUrl, (await stored(filePath)).httpsEnabled], [other, false]);
  assert.notEqual(await epochOf(filePath).catch(() => "none"), epoch);
  // The next Start is the ordinary start: it reads the name again and serves what it reads now.
  answers.push(name(TAILSCALE));
  assert.equal((await manager.start()).state, "running");
  assert.deepEqual(served, [TAILSCALE]);
  assert.equal((await stored(filePath)).externalUrl, TAILSCALE);
  // An unusable name at a Start: the ordinary start without the external route.
  await manager.stop();
  answers.push({ kind: "unusable", reason: "https_off" });
  assert.equal((await manager.start()).state, "running");
  assert.deepEqual(served, [TAILSCALE, ""]);
});

test("Use without encryption clears a saved Tailscale address and keeps where the server listens", async () => {
  for (const kind of PATHS) {
    for (const host of ["127.0.0.1", "0.0.0.0"]) {
      const label = `${kind} ${host}`;
      const dir = await tempDir();
      const port = await freePort();
      const path = await managementPath(kind, dir, { port, host, externalUrl: TAILSCALE, authEnabled: true, authUsers: USERS, httpsEnabled: true });
      const result = await path.resolve({ to: "http" }, await path.revision());
      assert.ok(result.ok, `${label}: ${result.error}`);
      assert.equal(result.state, "stopped", label);
      const started = await path.start();
      assert.equal(started.state, "running", label);
      assert.match(started.url, /^http:\/\//, label);
      assert.ok(!started.url.includes("ts.net"), `${label}: ${started.url}`);
      const file = await stored(path.filePath);
      assert.equal(file.externalUrl, "", label);
      assert.equal(file.host, host, label);
      assert.equal(file.httpsEnabled, false, label);
    }
  }
});

test("a held save keeps certificate fields the file doesn't have out of it", async () => {
  for (const kind of PATHS) {
    const dir = await tempDir();
    const path = await managementPath(kind, dir, { port: await freePort(), httpsEnabled: true });
    await path.saveAutoStart();
    const file = await stored(path.filePath);
    assert.equal(file.autoStart, true, kind);
    assert.equal(file.httpsEnabled, true, kind);
    assert.ok(!("httpsCertPath" in file), kind);
    assert.ok(!("httpsKeyPath" in file), kind);
  }
});

test("certificate paths that aren't strings are never read: the settings load, save and resolve, and keep them as stored", async () => {
  // A value String() can't convert, and a number.
  const key = { file: "key.pem", toString: "key.pem" };
  for (const kind of PATHS) {
    const dir = await tempDir();
    const path = await managementPath(kind, dir, { port: await freePort(), authEnabled: true, authUsers: USERS, httpsEnabled: true, httpsCertPath: 7, httpsKeyPath: key });
    assert.equal((await createSettingsStore({ filePath: path.filePath }).load()).legacyHttps, "on", kind);
    const kept = async (label: string) => {
      const file = await stored(path.filePath);
      assert.deepEqual({ cert: file.httpsCertPath, key: file.httpsKeyPath }, { cert: 7, key }, `${kind} ${label}`);
      return file;
    };
    await path.saveAutoStart();
    assert.equal((await kept("save")).httpsEnabled, true, kind);
    const result = await path.resolve({ to: "http" }, await path.revision());
    assert.ok(result.ok, `${kind}: ${result.error}`);
    assert.equal((await kept("resolution")).httpsEnabled, false, kind);
  }
  // The same values in a standalone.json server entry are accepted and not read either.
  const dir = await tempDir();
  const photos = await createLibrary(dir);
  const settingsPath = await settingsFile(dir, { port: await freePort() });
  const configPath = join(dir, "standalone.json");
  await writeFile(configPath, JSON.stringify({ servers: [{ libraries: [photos], port: await freePort(), httpsEnabled: true, httpsCertPath: 7, httpsKeyPath: key }] }));
  const config = await resolveStandaloneConfig({ settingsPath, configPath });
  assert.equal(config.servers[0].legacyHttps.value, "on");
});

test("a panel resolution checks the forwarded-address switch like start-up, reload and save do", async () => {
  const ignored = async (panel: Awaited<ReturnType<typeof standalonePanel>>) =>
    ((await panel.get("/api/activity?type=system")).recent as { event: string }[]).filter((entry) => entry.event === "forwarded_for_ignored").length;
  for (const host of ["127.0.0.1", "0.0.0.0"]) {
    const dir = await tempDir();
    const panel = await standalonePanel(dir, { port: await freePort(), host, externalUrl: TAILSCALE, trustForwardedFor: true, authEnabled: true, authUsers: USERS, httpsEnabled: true });
    assert.equal(await ignored(panel), 0, `${host}: the Tailscale address is set at start-up`);
    // Use without encryption clears the address, so the switch no longer applies: Activity says so at once.
    const reply = await panel.post("/api/settings/legacy-https", { action: "http", revision: (await panel.get("/api/settings")).fileRevision });
    assert.equal(reply.status, 200, await reply.clone().text());
    assert.equal((await reply.json()).servers[0].state, "stopped", host);
    assert.equal(await ignored(panel), 1, `${host}: after the resolution`);
    assert.equal((await panel.post("/api/servers/0/start")).status, 200);
    assert.equal((await panel.get("/api/status")).servers[0].state, "running", host);
    assert.equal((await panel.post("/api/servers/0/stop")).status, 200);
    assert.equal((await panel.post("/api/servers/0/start")).status, 200);
    assert.equal((await panel.get("/api/status")).servers[0].state, "running", host);
    assert.equal(await ignored(panel), 1, `${host}: after a restart`);
  }
});
