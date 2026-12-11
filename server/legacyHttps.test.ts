import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { afterEach, test } from "vitest";

// Design §5: the legacy HTTPS hold. The code is in place in release N, which stays in warning mode;
// S7 turns the hold on by flipping LEGACY_HTTPS_HOLD. Each test says which mode it runs.

const require = createRequire(import.meta.url);
const GENERATED = resolve("dist/.generated/plugin-service");
const { LEGACY_HTTPS_EXIT_CODE, LEGACY_HTTPS_HOLD } = require(`${GENERATED}/legacyHttps.cjs`);
const { createServerManager, createSettingsStore, hashPassword } = require(`${GENERATED}/runtime.cjs`);
const { createAccessLog } = require(`${GENERATED}/accessLog.cjs`);
const { resolveStandaloneConfig } = require(`${GENERATED}/standaloneConfig.cjs`);
const { runStandalone } = require(`${GENERATED}/standalone.cjs`);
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
const HELD = { legacyHttpsHold: true };
const WARNING = { legacyHttpsHold: false };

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

function pluginManager(filePath: string, mode: { legacyHttpsHold: boolean }, extra: Record<string, unknown> = {}) {
  const manager = createServerManager({
    accessLog: createAccessLog({ filePath: `${filePath}.log` }),
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
    ...mode,
    ...extra,
  });
  cleanups.push(() => manager.stop());
  return manager;
}

test("release N is the deprecation release: the hold is off until S7 flips LEGACY_HTTPS_HOLD", () => {
  // S7 changes this to true, with the removal of the TLS listener (design §5.1).
  assert.equal(LEGACY_HTTPS_HOLD, false);
  assert.equal(LEGACY_HTTPS_EXIT_CODE, 78);
});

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
  // Today's reading is unchanged in release N: "false" is on.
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
    const manager = pluginManager(filePath, HELD);
    const status = await manager.start();
    assert.equal(status.state, "blocked", String(httpsEnabled));
    assert.equal(status.startBlock.code, code);
    assert.deepEqual(status.legacyHttps, { value: httpsEnabled === true ? "on" : "invalid", held: true, notice: "removed" });
    assert.equal(await listening(port), false);
  }
});

test("warning mode: the same settings still use built-in HTTPS, with the removal notice", async () => {
  const dir = await tempDir();
  const { certPath, keyPath, untouched } = await certificates(dir);
  const port = await freePort();
  const filePath = await settingsFile(dir, { port, httpsEnabled: true, httpsCertPath: certPath, httpsKeyPath: keyPath });
  const manager = pluginManager(filePath, WARNING);
  const status = await manager.start();
  assert.equal(status.state, "running");
  assert.match(status.url, /^https:/);
  assert.deepEqual(status.legacyHttps, { value: "on", held: false, notice: "removal_warning" });
  // The default is this release's mode.
  await manager.stop();
  const byDefault = pluginManager(filePath, {} as { legacyHttpsHold: boolean });
  assert.equal((await byDefault.start()).state, "running");
  await byDefault.stop();
  await untouched();
  // A missing certificate is still an error in release N: the file is read when the server starts.
  await writeFile(filePath, JSON.stringify({ ...(await stored(filePath)), httpsCertPath: join(dir, "missing.pem") }));
  const missing = await pluginManager(filePath, WARNING).start();
  assert.equal(missing.state, "error");
});

test("held: Auto start skips the server; a fixed file starts it at the next start", async () => {
  const dir = await tempDir();
  const port = await freePort();
  const filePath = await settingsFile(dir, { port, autoStart: true, httpsEnabled: true, httpsCertPath: "/nowhere/cert.pem", httpsKeyPath: "/nowhere/key.pem" });
  const factoryCalls: unknown[] = [];
  const { createViewerServer } = require(`${GENERATED}/viewerServer.cjs`);
  const manager = pluginManager(filePath, HELD, {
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
  const manager = pluginManager(filePath, HELD);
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

// A certificate valid today: a save in release N still checks the files (the fixture has expired).
function freshCertificates(dir: string) {
  const certPath = join(dir, "fresh-cert.pem");
  const keyPath = join(dir, "fresh-key.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-days", "2", "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
  return { certPath, keyPath };
}

const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

test.skipIf(!hasOpenssl)("warning mode: an unrelated plugin save keeps the stored value as it was", async () => {
  const dir = await tempDir();
  const { certPath, keyPath } = freshCertificates(dir);
  const filePath = await settingsFile(dir, { port: await freePort(), httpsEnabled: "false", httpsCertPath: certPath, httpsKeyPath: keyPath });
  const manager = pluginManager(filePath, WARNING);
  const { settingsRevision, settings } = await manager.status();
  // The form shows HTTPS as on (today's reading) and sends that back with another change.
  await manager.saveSettings({ ...settings, revision: settingsRevision, port: await freePort() });
  assert.equal((await stored(filePath)).httpsEnabled, "false");
  await manager.blockAddress("203.0.113.5");
  assert.equal((await stored(filePath)).httpsEnabled, "false");
  // Turning HTTPS off is still a normal save in release N.
  const next = await manager.status();
  await manager.saveSettings({ ...next.settings, revision: next.settingsRevision, httpsEnabled: false });
  assert.equal((await stored(filePath)).httpsEnabled, false);
  assert.equal((await manager.status()).legacyHttps.value, "off");
});

test("held: Close hides the notice and resolves nothing; a closed B2 doesn't hide B1", async () => {
  const dir = await tempDir();
  const filePath = await settingsFile(dir, { port: await freePort(), httpsEnabled: true, httpsCertPath: "/nowhere/cert.pem", httpsKeyPath: "/nowhere/key.pem" });
  // Closed in release N.
  const warned = pluginManager(filePath, WARNING);
  assert.equal((await warned.dismissLegacyHttpsNotice()).legacyHttps.notice, null);
  assert.equal((await stored(filePath)).legacyHttpsNoticeDismissed, "removal_warning");
  // After the update, the hold's own notice shows.
  const manager = pluginManager(filePath, HELD);
  assert.deepEqual((await manager.status()).legacyHttps, { value: "on", held: true, notice: "removed" });
  const epoch = await epochOf(filePath).catch(() => "");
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

test("held: resolve to Tailscale or to plain HTTP (D6) starts the server, signs everyone out, and leaves the certificates alone (plugin)", async () => {
  for (const resolution of [{ to: "tailscale", externalUrl: TAILSCALE }, { to: "http" }] as const) {
    const dir = await tempDir();
    const { certPath, keyPath, untouched } = await certificates(dir);
    const port = await freePort();
    const filePath = await settingsFile(dir, { port, host: "0.0.0.0", authEnabled: true, authUsers: USERS, httpsEnabled: true, httpsCertPath: certPath, httpsKeyPath: keyPath });
    const manager = pluginManager(filePath, HELD);
    assert.equal((await manager.start()).state, "blocked");
    // A held start creates no epoch: none exists until the resolution writes a new one.
    const epoch = await epochOf(filePath).catch(() => "");
    const status = await manager.resolveLegacyHttps({ ...resolution, revision: (await manager.status()).settingsRevision });
    assert.equal(status.state, "running", resolution.to);
    assert.deepEqual(status.legacyHttps, { value: "off", held: false, notice: null });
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

async function standalonePanel(dir: string, settings: Record<string, unknown>, mode: { legacyHttpsHold: boolean }) {
  const photos = await createLibrary(dir);
  await writeFile(join(dir, "index.html"), "<title>Panel</title>");
  await writeFile(join(dir, "app.js"), "");
  const settingsPath = await settingsFile(dir, { sharedLibraries: [{ path: photos, name: "Photos" }], ...settings });
  const running = await runStandalone(["--panel", "--panel-port", "0"], { log: () => {}, panelAssets: dir, panelStateDir: dir, lanAddresses: [], ...mode });
  cleanups.push(() => running.stop());
  const url = new URL(running.panelUrl);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const post = (path: string, body: unknown = {}) => fetch(url.origin + path, { method: "POST", headers, body: JSON.stringify(body) });
  const get = async (path: string) => (await fetch(url.origin + path, { headers })).json();
  return { get, post, settingsPath };
}

test("held: the panel's Auto start skips the server; saves keep the marker; Close resolves nothing; both resolutions start it", async () => {
  for (const resolution of [{ action: "tailscale", externalUrl: TAILSCALE }, { action: "http" }]) {
    const dir = await tempDir();
    const { certPath, keyPath, untouched } = await certificates(dir);
    const port = await freePort();
    const marker = { httpsEnabled: true, httpsCertPath: certPath, httpsKeyPath: keyPath };
    const panel = await standalonePanel(dir, { port, autoStart: true, authEnabled: true, authUsers: USERS, ...marker }, HELD);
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
    const reply = await panel.post("/api/settings/legacy-https", { ...resolution, revision: (await panel.get("/api/settings")).revision });
    assert.equal(reply.status, 200, await reply.clone().text());
    const resolved = (await reply.json()).servers[0];
    assert.equal(resolved.state, "running", resolution.action);
    assert.deepEqual(resolved.legacyHttps, { value: "off", held: false, notice: null });
    assert.equal((await stored(panel.settingsPath)).httpsEnabled, false);
    if (resolution.action === "tailscale") assert.equal(resolved.url, TAILSCALE);
    assert.notEqual(await epochOf(panel.settingsPath), epoch);
    await untouched();
  }
});

test("warning mode: the panel still starts built-in HTTPS, with the removal notice", async () => {
  const dir = await tempDir();
  const { certPath, keyPath, untouched } = await certificates(dir);
  const panel = await standalonePanel(dir, { port: await freePort(), autoStart: true, httpsEnabled: true, httpsCertPath: certPath, httpsKeyPath: keyPath }, WARNING);
  const server = (await panel.get("/api/status")).servers[0];
  assert.equal(server.state, "running");
  assert.match(server.url, /^https:/);
  assert.deepEqual(server.legacyHttps, { value: "on", held: false, notice: "removal_warning" });
  await untouched();
});

async function cli(dir: string, servers: Array<Record<string, unknown>>, mode: { legacyHttpsHold: boolean }, settings: Record<string, unknown> = {}) {
  const photos = await createLibrary(dir);
  const settingsPath = await settingsFile(dir, { port: await freePort(), ...settings });
  const configPath = join(dir, "standalone.json");
  await writeFile(configPath, JSON.stringify({ servers: servers.map((server) => ({ libraries: [photos], ...server })) }));
  const lines: string[] = [];
  const run = runStandalone(["--settings", settingsPath, "--config", configPath, "--access-log", join(dir, "log.jsonl")], { log: (line: string) => lines.push(line), lanAddresses: [], ...mode });
  return { configPath, lines, run, settingsPath };
}

test("held CLI: one held server among several is skipped with what to change; the others start", async () => {
  const dir = await tempDir();
  const { certPath, keyPath, untouched } = await certificates(dir);
  const [first, second] = [await freePort(), await freePort()];
  const { configPath, lines, run } = await cli(dir, [{ port: first }, { port: second, httpsEnabled: true, httpsCertPath: certPath, httpsKeyPath: keyPath }], HELD);
  const running = await run;
  cleanups.push(() => running.stop());
  assert.equal(await listening(first), true);
  assert.equal(await listening(second), false);
  const text = lines.join("\n");
  const source = configPath.replace(require("node:os").homedir(), "~");
  assert.ok(text.includes([
    `Server 2 (port ${second}, from ${source}) was not started:`,
    "it uses the removed built-in HTTPS.",
    "  For Tailscale: set \"host\": \"127.0.0.1\", add \"externalUrl\": \"https://<name>.ts.net\",",
    "    set \"httpsEnabled\": false, and turn on password protection in the plugin.",
    "  For unencrypted access on this network: set \"httpsEnabled\": false.",
  ].join("\n")), text);
  assert.doesNotMatch(text, /Server 1 \(/);
  await untouched();
});

test("held CLI: every server held exits with the documented code and one message per server", async () => {
  const dir = await tempDir();
  const [first, second] = [await freePort(), await freePort()];
  // The first inherits true from settings.json; the second has its own string.
  const { lines, run } = await cli(dir, [{ port: first }, { port: second, httpsEnabled: "false" }], HELD, { httpsEnabled: true, httpsCertPath: "/nowhere/cert.pem", httpsKeyPath: "/nowhere/key.pem" });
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

test("held CLI: an inherited true with the server's own false starts that server", async () => {
  const dir = await tempDir();
  const port = await freePort();
  const { run } = await cli(dir, [{ port, httpsEnabled: false }], HELD, { httpsEnabled: true, httpsCertPath: "/nowhere/cert.pem", httpsKeyPath: "/nowhere/key.pem" });
  const running = await run;
  cleanups.push(() => running.stop());
  assert.equal(await listening(port), true);
});

test("warning-mode CLI: built-in HTTPS starts, with one line about its removal", async () => {
  const dir = await tempDir();
  const { certPath, keyPath, untouched } = await certificates(dir);
  const [first, second] = [await freePort(), await freePort()];
  const { lines, run } = await cli(dir, [{ port: first }, { port: second, httpsEnabled: true, httpsCertPath: certPath, httpsKeyPath: keyPath }], WARNING);
  const running = await run;
  cleanups.push(() => running.stop());
  assert.equal(await listening(first), true);
  assert.equal(await listening(second), true);
  const warnings = lines.filter((line) => line.includes("built-in HTTPS will be removed"));
  assert.deepEqual(warnings, ["  Server 2: built-in HTTPS will be removed in the next version. Set up Tailscale before you update."]);
  assert.ok(!lines.join("\n").includes("was not started"));
  await untouched();
});

// Review round 1 (code-review-s5-1.md). Each repro runs through both management paths: the plugin
// manager and the standalone panel.

type Mode = { legacyHttpsHold: boolean };
type Resolution = { to: "tailscale"; externalUrl: string } | { to: "http" };

// One management path on a settings file: resolve as the banner would, with the revision of the
// settings it was shown for, and what the server is doing.
async function managementPath(kind: "plugin" | "panel", dir: string, settings: Record<string, unknown>, mode: Mode) {
  if (kind === "plugin") {
    const filePath = await settingsFile(dir, settings);
    const manager = pluginManager(filePath, mode);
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
      saveAutoStart: async () => manager.saveSettings({ revision: (await manager.status()).settingsRevision, autoStart: true }),
    };
  }
  const panel = await standalonePanel(dir, { autoStart: false, ...settings }, mode);
  return {
    filePath: panel.settingsPath,
    revision: async () => (await panel.get("/api/settings")).revision as string,
    resolve: async (resolution: Resolution, revision?: string) => {
      const body = resolution.to === "tailscale" ? { action: "tailscale", externalUrl: resolution.externalUrl } : { action: "http" };
      const reply = await panel.post("/api/settings/legacy-https", { ...body, ...(revision === undefined ? {} : { revision }) });
      const json = await reply.json();
      if (reply.status !== 200) return { ok: false, status: reply.status, error: String(json.error) };
      const server = json.servers[0];
      return { ok: true, state: server.state === "running" ? "running" : server.state, url: server.url as string, legacyHttps: server.legacyHttps };
    },
    state: async () => (await panel.get("/api/status")).servers[0].state as string,
    saveAutoStart: async () => {
      const reply = await panel.post("/api/settings/switch", { revision: (await panel.get("/api/settings")).revision, field: "autoStart", checked: true });
      assert.equal(reply.status, 200, await reply.clone().text());
    },
  };
}

const PATHS = ["plugin", "panel"] as const;

test("finding 1: a resolution writes false and reads off, also for a stored null, 0, \"\" or \"false\"", async () => {
  for (const kind of PATHS) {
    for (const httpsEnabled of [null, 0, "", "false"]) {
      for (const resolution of [{ to: "tailscale", externalUrl: TAILSCALE }, { to: "http" }] as const) {
        const label = `${kind} ${JSON.stringify(httpsEnabled)} ${resolution.to}`;
        const dir = await tempDir();
        const path = await managementPath(kind, dir, { port: await freePort(), authEnabled: true, authUsers: USERS, httpsEnabled }, HELD);
        const result = await path.resolve(resolution, await path.revision());
        assert.ok(result.ok, `${label}: ${result.error}`);
        assert.equal(result.state, "running", label);
        assert.deepEqual(result.legacyHttps, { value: "off", held: false, notice: null }, label);
        assert.equal((await stored(path.filePath)).httpsEnabled, false, label);
        assert.equal((await createSettingsStore({ filePath: path.filePath }).load()).legacyHttps, "off", label);
      }
    }
  }
});

test("finding 2: a stale, repeated or unconfirmed resolution writes nothing, keeps the epoch and starts nothing", async () => {
  const other = "https://other.tail1234.ts.net";
  for (const kind of PATHS) {
    const dir = await tempDir();
    const port = await freePort();
    const path = await managementPath(kind, dir, { port, authEnabled: true, authUsers: USERS, httpsEnabled: true }, HELD);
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

test("finding 2: Use without encryption (D6) is refused before HTTPS is removed", async () => {
  for (const kind of PATHS) {
    const dir = await tempDir();
    const port = await freePort();
    const path = await managementPath(kind, dir, { port, httpsEnabled: true, httpsCertPath: "/nowhere/cert.pem", httpsKeyPath: "/nowhere/key.pem" }, WARNING);
    const before = await readFile(path.filePath, "utf8");
    const epoch = await epochOf(path.filePath).catch(() => "");
    const result = await path.resolve({ to: "http" }, await path.revision());
    assert.equal(result.ok, false, kind);
    assert.match(String(result.error), /offered only once built-in HTTPS is removed/);
    assert.equal(await readFile(path.filePath, "utf8"), before, kind);
    assert.equal(await epochOf(path.filePath).catch(() => ""), epoch, kind);
    assert.equal(await listening(port), false, kind);
  }
});

test("finding 3: D6 clears a saved Tailscale address and keeps where the server listens", async () => {
  for (const kind of PATHS) {
    for (const host of ["127.0.0.1", "0.0.0.0"]) {
      const label = `${kind} ${host}`;
      const dir = await tempDir();
      const port = await freePort();
      const path = await managementPath(kind, dir, { port, host, externalUrl: TAILSCALE, authEnabled: true, authUsers: USERS, httpsEnabled: true }, HELD);
      const result = await path.resolve({ to: "http" }, await path.revision());
      assert.ok(result.ok, `${label}: ${result.error}`);
      assert.equal(result.state, "running", label);
      assert.match(result.url, /^http:\/\//, label);
      assert.ok(!result.url.includes("ts.net"), `${label}: ${result.url}`);
      const file = await stored(path.filePath);
      assert.equal(file.externalUrl, "", label);
      assert.equal(file.host, host, label);
      assert.equal(file.httpsEnabled, false, label);
    }
  }
});

test("finding 4: a held save keeps certificate fields the file doesn't have out of it", async () => {
  for (const kind of PATHS) {
    const dir = await tempDir();
    const path = await managementPath(kind, dir, { port: await freePort(), httpsEnabled: true }, HELD);
    await path.saveAutoStart();
    const file = await stored(path.filePath);
    assert.equal(file.autoStart, true, kind);
    assert.equal(file.httpsEnabled, true, kind);
    assert.ok(!("httpsCertPath" in file), kind);
    assert.ok(!("httpsKeyPath" in file), kind);
  }
});

test("finding 5: in release N an empty save still checks the certificate files; only Close skips that", async () => {
  const dir = await tempDir();
  const filePath = await settingsFile(dir, { port: await freePort(), httpsEnabled: true, httpsCertPath: join(dir, "missing-cert.pem"), httpsKeyPath: join(dir, "missing-key.pem") });
  await assert.rejects(createSettingsStore({ filePath }).save(), /not readable/);
  await assert.rejects(createSettingsStore({ filePath }).save({}), /not readable/);
  const closed = await pluginManager(filePath, WARNING).dismissLegacyHttpsNotice();
  assert.equal(closed.legacyHttps.notice, null);
  assert.equal((await stored(filePath)).legacyHttpsNoticeDismissed, "removal_warning");
});

test("finding 6: the release-N CLI line shows for a server that uses built-in HTTPS even when it can't start", async () => {
  const dir = await tempDir();
  const port = await freePort();
  const { lines, run } = await cli(dir, [{ port, httpsEnabled: true, httpsCertPath: join(dir, "missing-cert.pem"), httpsKeyPath: join(dir, "missing-key.pem") }], WARNING);
  await assert.rejects(run, /No server could start$/);
  assert.ok(lines.some((line) => line.startsWith("  Server 1: not started:")), lines.join("\n"));
  assert.deepEqual(lines.filter((line) => line.includes("built-in HTTPS will be removed")), [
    "  Server 1: built-in HTTPS will be removed in the next version. Set up Tailscale before you update.",
  ]);
});

// Review round 2 (code-review-s5-2.md).

test("round 2 finding 1: a panel resolution checks the forwarded-address switch like start-up, reload and save do", async () => {
  const ignored = async (panel: Awaited<ReturnType<typeof standalonePanel>>) =>
    ((await panel.get("/api/activity?type=system")).recent as { event: string }[]).filter((entry) => entry.event === "forwarded_for_ignored").length;
  for (const host of ["127.0.0.1", "0.0.0.0"]) {
    const dir = await tempDir();
    const panel = await standalonePanel(dir, { port: await freePort(), host, externalUrl: TAILSCALE, trustForwardedFor: true, authEnabled: true, authUsers: USERS, httpsEnabled: true }, HELD);
    assert.equal(await ignored(panel), 0, `${host}: the Tailscale address is set at start-up`);
    // D6 clears the address, so the switch no longer applies: Activity says so at once.
    const reply = await panel.post("/api/settings/legacy-https", { action: "http", revision: (await panel.get("/api/settings")).revision });
    assert.equal(reply.status, 200, await reply.clone().text());
    assert.equal((await reply.json()).servers[0].state, "running", host);
    assert.equal(await ignored(panel), 1, `${host}: after the resolution`);
    assert.equal((await panel.post("/api/servers/0/stop")).status, 200);
    assert.equal((await panel.post("/api/servers/0/start")).status, 200);
    assert.equal((await panel.get("/api/status")).servers[0].state, "running", host);
    assert.equal(await ignored(panel), 1, `${host}: after a restart`);
  }
});

test("round 2 finding 2: in release N, clearing the Close is an ordinary save and checks the certificate files", async () => {
  const dir = await tempDir();
  const filePath = await settingsFile(dir, { port: await freePort(), httpsEnabled: true, httpsCertPath: join(dir, "missing-cert.pem"), httpsKeyPath: join(dir, "missing-key.pem") });
  const manager = pluginManager(filePath, WARNING);
  assert.equal((await manager.dismissLegacyHttpsNotice()).legacyHttps.notice, null);
  const closed = await readFile(filePath, "utf8");
  const { settingsRevision } = await manager.status();
  await assert.rejects(manager.saveSettings({ revision: settingsRevision, legacyHttpsNoticeDismissed: "" }), /not readable/);
  assert.equal(await readFile(filePath, "utf8"), closed);
  assert.equal((await manager.status()).legacyHttps.notice, null);
});
