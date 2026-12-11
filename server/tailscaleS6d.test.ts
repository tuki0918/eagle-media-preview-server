import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { BUNDLE, DNS, fakeCommands, freePort, makeStateTree, profile, startFakeLocalApi } from "./fixtures/fakeTailscale";

// S6d (owner decision 18): on the verified path the external origin is this Mac's Tailscale name,
// read at each server start with GETs only; https://<name> on 443. Design note: .orca-team/impl-s6d.md.

const require = createRequire(import.meta.url);
const GENERATED = resolve("dist/.generated/plugin-service");
const { createServerManager, createSettingsStore, describeExternalUrl, hashPassword } = require(`${GENERATED}/runtime.cjs`);
const { createTailscaleForwarding, createTailscaleNameReader, forwardingServerFromManager } = require(`${GENERATED}/tailscaleForwarding.cjs`);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fakeTailscale(profiles = [profile("a", {})], allowlist: unknown[] = [BUNDLE], commands = fakeCommands()) {
  const api = await startFakeLocalApi(profiles);
  cleanups.push(() => api.close());
  const tree = await makeStateTree(api.port);
  cleanups.push(() => tree.cleanup());
  const access = { stateDir: tree.dir, allowlist, runCommand: commands.runCommand, appExists: commands.appExists, expectedOwnerUid: process.getuid!(), expectedAdminGid: tree.gid };
  const readName = createTailscaleNameReader({ platform: "darwin", access });
  return { api, tree, access, readName };
}

async function manager(readName: (() => Promise<unknown>) | undefined, settings: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "emps-s6d-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "settings.json");
  const port = await freePort();
  await writeFile(filePath, JSON.stringify({
    settingsVersion: 2,
    sessionSecret: "s".repeat(64),
    host: "127.0.0.1",
    port,
    authEnabled: true,
    authUsers: [{ username: "admin", passwordHash: hashPassword("correct horse"), role: "admin" }],
    externalUrl: `https://${DNS}`,
    ...settings,
  }));
  const created = createServerManager({
    accessLog: { load: async () => {}, record() {}, recordOnce() {}, flush: async () => {}, filePath: `${filePath}.log` },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
    ...(readName ? { tailscaleName: readName } : {}),
  });
  cleanups.push(() => created.stop());
  const saved = async () => JSON.parse(await readFile(filePath, "utf8"));
  const epoch = () => readFile(`${filePath}.epoch`, "utf8").catch(() => null);
  return { manager: created, port, saved, epoch, filePath, writer: createSettingsStore({ filePath }) };
}

test("S6d 3: the name reader answers from GETs only (the identity read twice): a name in CertDomains, not connected, certificates off, more than one account, an unlisted app", async () => {
  const ok = await fakeTailscale();
  assert.deepEqual(await ok.readName(), { kind: "name", dnsName: DNS, origin: `https://${DNS}` });
  assert.deepEqual(ok.api.requests.map((request: { method: string }) => request.method), ["GET", "GET", "GET", "GET", "GET", "GET"]);
  ok.api.status.BackendState = "Stopped";
  assert.deepEqual(await ok.readName(), { kind: "unusable", reason: "not_connected" });
  ok.api.status.BackendState = "Running";
  ok.api.status.CertDomains = [];
  assert.deepEqual(await ok.readName(), { kind: "unusable", reason: "https_off" });
  // Signed out: no profile, NeedsLogin.
  ok.api.profiles.splice(0);
  ok.api.status.BackendState = "NeedsLogin";
  assert.deepEqual(await ok.readName(), { kind: "unusable", reason: "not_connected" });
  assert.equal(ok.api.posts().length, 0);
  const two = await fakeTailscale([profile("a", {}), profile("b", {})]);
  assert.deepEqual(await two.readName(), { kind: "copy", reason: "multiple_accounts" });
  const unlisted = await fakeTailscale([profile("a", {})], []);
  assert.equal((await unlisted.readName()).kind, "copy");
  assert.deepEqual(await createTailscaleNameReader({ platform: "win32" })(), { kind: "copy", reason: "not_macos" });
});

test("S6d 3, 4: each start reads the name; a new name is saved (a URL change: new session epoch) and served on 443; the same name changes nothing", async () => {
  const { api, readName } = await fakeTailscale();
  const old = `https://${DNS}:8443`;
  const m = await manager(readName, { externalUrl: old });
  await m.manager.stop();
  const before = await m.epoch();
  const started = await m.manager.start();
  assert.equal(started.state, "running");
  assert.equal(started.url, `https://${DNS}`);
  assert.equal(started.tailscaleName, null);
  assert.equal((await m.saved()).externalUrl, `https://${DNS}`, "the settings file records the origin in use");
  assert.notEqual(await m.epoch(), before, "sessions for the old origin are refused");
  // The same name at the next start: no save, the same epoch.
  const epoch = await m.epoch();
  await m.manager.stop();
  assert.equal((await m.manager.start()).state, "running");
  assert.equal(await m.epoch(), epoch);
  assert.equal(api.posts().length, 0, "deriving the origin never writes to Tailscale");
});

test("S6d 3, 4: Tailscale not connected at start: the viewer starts without the external route, says why, and nothing is saved; the origin is fixed while it runs", async () => {
  const { api, readName } = await fakeTailscale();
  api.status.BackendState = "Stopped";
  const m = await manager(readName);
  await m.manager.start();
  const epoch = await m.epoch();
  const savedBefore = await m.saved();
  const started = await m.manager.status();
  assert.equal(started.state, "running");
  assert.equal(started.url, `http://localhost:${m.port}`, "Endpoint and QR follow the running viewer");
  assert.deepEqual(started.tailscaleName, { kind: "unusable", reason: "not_connected" });
  // The viewer answers locally; the Tailscale name isn't a route of this viewer.
  const local = await fetch(`http://127.0.0.1:${m.port}/api/auth/status`);
  assert.equal(local.status, 200);
  assert.deepEqual(await m.saved(), savedBefore);
  assert.equal(await m.epoch(), epoch);
  // Tailscale connects while it runs: the running viewer keeps its origin until the next start.
  api.status.BackendState = "Running";
  assert.equal((await m.manager.status()).url, `http://localhost:${m.port}`);
  await m.manager.stop();
  const again = await m.manager.start();
  assert.equal(again.url, `https://${DNS}`);
  assert.equal(again.tailscaleName, null);
  assert.equal(await m.epoch(), epoch, "the same name: sessions stay valid");
  assert.equal(api.posts().length, 0);
});

test("S6d 3: a read that throws starts without the route; paths that can't read the name, a manual non-Tailscale address and the standalone manager keep the saved address", async () => {
  const thrown = await manager(async () => { throw new Error("socket closed"); });
  const status = await thrown.manager.start();
  assert.equal(status.state, "running");
  assert.deepEqual(status.tailscaleName, { kind: "unusable", reason: "unconfirmed" });
  const copy = await manager(async () => ({ kind: "copy", reason: "app_store" }), { externalUrl: `https://${DNS}:8443` });
  assert.equal((await copy.manager.start()).url, `https://${DNS}:8443`);
  assert.equal((await copy.saved()).externalUrl, `https://${DNS}:8443`);
  let reads = 0;
  const manual = await manager(async () => { reads += 1; return { kind: "name", dnsName: DNS, origin: `https://${DNS}` }; }, { externalUrl: "https://viewer.home.example" });
  assert.equal((await manual.manager.start()).url, "https://viewer.home.example");
  assert.equal(reads, 0, "a manual address for another name isn't derived");
  const standalone = await manager(undefined, { externalUrl: `https://${DNS}:8443` });
  assert.equal((await standalone.manager.start()).url, `https://${DNS}:8443`);
});

/** A reader that waits for `release` before it answers, so another writer can save meanwhile. */
function pausedReader(answer: () => unknown) {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const reading = new Promise<void>((resolveEntered) => { entered = resolveEntered; });
  let reads = 0;
  const readName = async () => {
    reads += 1;
    if (reads === 1) {
      entered();
      await gate;
    }
    return answer();
  };
  return { readName, release, reading, reads: () => reads };
}

const OTHER = "studio-mac-2.tail1234.ts.net";

test("S6d fix 1 (finding 1): another writer saves a manual address during the name read: it is kept, never overwritten, and the start uses it", async () => {
  const paused = pausedReader(() => ({ kind: "name", dnsName: OTHER, origin: `https://${OTHER}` }));
  const m = await manager(paused.readName);
  await m.manager.stop();
  const starting = m.manager.start();
  await paused.reading;
  await m.writer.save({ externalUrl: "https://viewer.home.example" });
  const epochAfterWriter = await m.epoch();
  paused.release();
  const started = await starting;
  assert.equal(started.state, "running");
  assert.equal(started.url, "https://viewer.home.example");
  assert.equal((await m.saved()).externalUrl, "https://viewer.home.example", "the other writer's address is kept");
  assert.equal(await m.epoch(), epochAfterWriter, "no second URL change");
  assert.equal(paused.reads(), 1, "a manual address for another name isn't read for");
});

test("S6d fix 1 (finding 1): an address cleared during the read stays cleared; a host changed during the read is checked like any start; two changes refuse the start", async () => {
  const cleared = pausedReader(() => ({ kind: "unusable", reason: "not_connected" }));
  const a = await manager(cleared.readName);
  await a.manager.stop();
  const startingA = a.manager.start();
  await cleared.reading;
  await a.writer.save({ externalUrl: "" });
  cleared.release();
  const startedA = await startingA;
  assert.equal(startedA.state, "running");
  assert.equal(startedA.url, `http://localhost:${a.port}`);
  assert.equal(startedA.tailscaleName, null, "not a Tailscale start any more");
  assert.equal((await a.saved()).externalUrl, "", "never restored");

  const host = pausedReader(() => ({ kind: "unusable", reason: "not_connected" }));
  const b = await manager(host.readName);
  await b.manager.stop();
  const startingB = b.manager.start();
  await host.reading;
  await b.writer.save({ host: "0.0.0.0" });
  host.release();
  const startedB = await startingB;
  assert.equal(startedB.state, "blocked");
  assert.equal(startedB.startBlock?.code, "remote_and_lan", "a failed read never skips the start rules");

  let reads = 0;
  let writer: { save(input: unknown): Promise<unknown> } | null = null;
  const twice = await manager(async () => {
    reads += 1;
    await writer!.save({ externalUrl: `https://${reads === 1 ? OTHER : DNS}:${8000 + reads}` });
    return { kind: "name", dnsName: DNS, origin: `https://${DNS}` };
  });
  writer = twice.writer;
  await twice.manager.stop();
  const startedC = await twice.manager.start();
  assert.equal(startedC.state, "error");
  assert.match(startedC.lastError, /Settings changed while the server was starting/);
  assert.equal((await twice.saved()).externalUrl, `https://${DNS}:8002`, "the other writer's last address is kept");
});

test("S6d fix 1 (finding 2): a failed name read never starts settings the start rules refuse; the valid local and LAN starts", async () => {
  let reads = 0;
  const notConnected = async () => { reads += 1; return { kind: "unusable", reason: "not_connected" }; };
  const lan = await manager(notConnected, { host: "0.0.0.0" });
  const refused = await lan.manager.start();
  assert.equal(refused.state, "blocked");
  assert.equal(refused.startBlock?.code, "remote_and_lan");
  const open = await manager(notConnected, { authEnabled: false, authUsers: [] });
  assert.equal((await open.manager.start()).startBlock?.code, "remote_requires_password");
  assert.equal(reads, 0, "the saved intent is checked before Tailscale is read");
  // Valid: Tailscale mode on 127.0.0.1 starts on 127.0.0.1 only, without the route.
  const local = await manager(notConnected);
  const started = await local.manager.start();
  assert.equal(started.state, "running");
  assert.equal(started.host, "127.0.0.1");
  assert.equal(started.url, `http://localhost:${local.port}`);
  assert.equal(started.activeOrigin, "");
  // Valid: Public Network without Tailscale is not read for and listens on every address.
  const network = await manager(notConnected, { host: "0.0.0.0", externalUrl: "" });
  const lanStarted = await network.manager.start();
  assert.equal(lanStarted.state, "running");
  assert.equal(lanStarted.host, "0.0.0.0");
  assert.equal(lanStarted.activeOrigin, "");
  assert.equal(reads, 1);
});

test("S6d fix 1 (finding 3): an unlisted daemon is the copy path in the start and the panel read; a missing credential at start is a failed read, not the copy path", async () => {
  const unlisted = await fakeTailscale();
  unlisted.api.version = "1.200.0-tdifferent-gfffffffff";
  assert.deepEqual(await unlisted.readName(), { kind: "copy", reason: "not_allowlisted" });
  const view = await createTailscaleForwarding({ platform: "darwin", serverState: async () => ({ port: 41532, listeningPort: null, externalUrl: `https://${DNS}` }), access: unlisted.access }).read();
  assert.equal(view.available, false);
  assert.equal(view.reason, "not_allowlisted");
  assert.equal(view.verified, false, "the panel shows the HTTPS address field");
  const m = await manager(unlisted.readName, { externalUrl: `https://${DNS}:8443` });
  assert.equal((await m.manager.start()).url, `https://${DNS}:8443`, "the copy path keeps the saved address");

  const missing = await fakeTailscale();
  await rm(missing.tree.dir, { recursive: true, force: true });
  assert.deepEqual(await missing.readName(), { kind: "unusable", reason: "unconfirmed" });
  const missingView = await createTailscaleForwarding({ platform: "darwin", serverState: async () => ({ port: 41532, listeningPort: null, externalUrl: `https://${DNS}` }), access: missing.access }).read();
  assert.equal(missingView.reason, "unconfirmed");
  assert.equal(missingView.verified, true, "the verified path: no field, a reason with the next step");
  const started = await (await manager(missing.readName)).manager.start();
  assert.equal(started.state, "running");
  assert.deepEqual(started.tailscaleName, { kind: "unusable", reason: "unconfirmed" }, "the warning line");
  assert.equal(started.activeOrigin, "");
  const two = await fakeTailscale([profile("a", {}), profile("b", {})]);
  const twoView = await createTailscaleForwarding({ platform: "darwin", serverState: async () => ({ port: 41532, listeningPort: null, externalUrl: "" }), access: two.access }).read();
  assert.equal(twoView.reason, "multiple_accounts");
  assert.equal(twoView.verified, false);
});

test("S6d fix 1 (finding 4): an account switch during the start's read is account_changed, never the new account's name", async () => {
  const added = await fakeTailscale();
  added.api.profiles.push(profile("b", {}, { dnsName: OTHER, nodeId: "n-b" }));
  added.api.listCurrentOnly = true;
  added.api.before = (request, index) => {
    // After profiles/ and profiles/current of the first read: account B, newly added, is current.
    if (index === 2 && request.method === "GET") {
      added.api.current = "b";
      added.api.listCurrentOnly = false;
    }
  };
  assert.deepEqual(await added.readName(), { kind: "unusable", reason: "account_changed" });
  const replaced = await fakeTailscale();
  replaced.api.profiles.push(profile("b", {}, { dnsName: OTHER, nodeId: "n-b" }));
  replaced.api.listCurrentOnly = true;
  replaced.api.before = (request, index) => {
    if (index === 2 && request.method === "GET") replaced.api.current = "b";
  };
  assert.deepEqual(await replaced.readName(), { kind: "unusable", reason: "account_changed" });
  assert.equal(added.api.posts().length + replaced.api.posts().length, 0);
});

test("S6d fix 1 (finding 5): started without the name, then Tailscale connects: no Turn on, Move or Check for the running viewer until a restart; Turn off is kept", async () => {
  const t = await fakeTailscale();
  t.api.status.BackendState = "Stopped";
  const m = await manager(t.readName);
  const started = await m.manager.start();
  assert.equal(started.activeOrigin, "");
  t.api.status.BackendState = "Running";
  const forwarding = createTailscaleForwarding({ platform: "darwin", ...forwardingServerFromManager(m.manager), access: t.access, probe: async () => "refused" });
  const view = await forwarding.read();
  assert.equal(view.available, true);
  assert.equal(view.forwarding.code, "off");
  assert.deepEqual(view.forwarding.offers, [], "no Turn on for an address the viewer doesn't answer on");
  assert.equal(view.check, null);
  // An existing mapping to this server can still be turned off.
  t.api.profile().config = { TCP: { "443": { HTTPS: true } }, Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${m.port}` } } } } };
  const mapped = await forwarding.read();
  assert.deepEqual(mapped.forwarding.offers.map((entry: { action: string }) => entry.action), ["turn_off"]);
  await m.manager.stop();
  const restarted = await m.manager.start();
  assert.equal(restarted.activeOrigin, `https://${DNS}`);
  t.api.profile().config = {};
  const after = await forwarding.read();
  assert.deepEqual(after.forwarding.offers.map((entry: { action: string }) => entry.action), ["turn_on"]);
  assert.equal(t.api.posts().length, 0);
});

test("S6d fix 2 (finding 1): Host changed to 0.0.0.0 during a read that found a new name: the start is refused and neither the address nor the epoch changes", async () => {
  const paused = pausedReader(() => ({ kind: "name", dnsName: OTHER, origin: `https://${OTHER}` }));
  const m = await manager(paused.readName);
  await m.manager.stop();
  const starting = m.manager.start();
  await paused.reading;
  await m.writer.save({ host: "0.0.0.0" });
  const epoch = await m.epoch();
  paused.release();
  const started = await starting;
  assert.equal(started.state, "blocked");
  assert.equal(started.startBlock?.code, "remote_and_lan");
  assert.equal((await m.saved()).externalUrl, `https://${DNS}`, "the derived address isn't saved");
  assert.equal(await m.epoch(), epoch, "no URL change");
});

test("S6d fix 2 (finding 3): a bundle whose identifier can't be read is a failed read at start (no route, the warning); only an absent bundle is the copy path", async () => {
  const unreadable = await fakeTailscale([profile("a", {})], [BUNDLE], fakeCommands({ identifierUnreadable: true }));
  assert.deepEqual(await unreadable.readName(), { kind: "unusable", reason: "unconfirmed" });
  const view = await createTailscaleForwarding({ platform: "darwin", serverState: async () => ({ port: 41532, listeningPort: null, externalUrl: `https://${DNS}` }), access: unreadable.access }).read();
  assert.equal(view.reason, "unconfirmed");
  assert.equal(view.verified, true, "no field: a reason with the next step");
  const started = await (await manager(unreadable.readName)).manager.start();
  assert.equal(started.state, "running");
  assert.deepEqual(started.tailscaleName, { kind: "unusable", reason: "unconfirmed" });
  assert.equal(started.activeOrigin, "");
  assert.equal(unreadable.api.requests.length, 0, "nothing is asked of Tailscale after a refused check");

  const absent = await fakeTailscale([profile("a", {})], [BUNDLE], fakeCommands({ identifier: null }));
  assert.deepEqual(await absent.readName(), { kind: "copy", reason: "not_installed" });
  const kept = await manager(absent.readName, { externalUrl: `https://${DNS}:8443` });
  assert.equal((await kept.manager.start()).url, `https://${DNS}:8443`);

  // The default absence check: a path that doesn't exist is absent; an existing bundle isn't.
  const dir = await mkdtemp(join(tmpdir(), "emps-app-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const failing = async () => ({ code: 1, stdout: "" });
  const missingApp = createTailscaleNameReader({ platform: "darwin", access: { appPath: join(dir, "Tailscale.app"), runCommand: failing } });
  assert.deepEqual(await missingApp(), { kind: "copy", reason: "not_installed" });
  await writeFile(join(dir, "Present.app"), "");
  const presentApp = createTailscaleNameReader({ platform: "darwin", access: { appPath: join(dir, "Present.app"), runCommand: failing } });
  assert.deepEqual(await presentApp(), { kind: "unusable", reason: "unconfirmed" });
});

// ---- S6d fix round 3 (code-review-s6d-3.md) ----

test("S6d fix 3 (findings 1, 2): the manager reads addresses in one canonical form: a trailing dot, case and :443 are the same origin; invalid and unset are empty", () => {
  assert.deepEqual(describeExternalUrl(`https://${DNS}.`), { origin: `https://${DNS}`, tailscaleName: true, servePort: 443 });
  assert.deepEqual(describeExternalUrl(`https://STUDIO-MAC.tail1234.ts.net:443/`), { origin: `https://${DNS}`, tailscaleName: true, servePort: 443 });
  assert.deepEqual(describeExternalUrl(`https://${DNS}:8443`), { origin: `https://${DNS}:8443`, tailscaleName: true, servePort: 8443 });
  assert.deepEqual(describeExternalUrl("https://viewer.home.example"), { origin: "https://viewer.home.example", tailscaleName: false, servePort: 443 });
  assert.deepEqual(describeExternalUrl("https://bad_name.tail1234.ts.net"), { origin: "", tailscaleName: false, servePort: null });
  assert.deepEqual(describeExternalUrl(""), { origin: "", tailscaleName: false, servePort: null });
});

test("S6d fix 3 (finding 1): a saved address with a trailing dot: the configured and active origins are the same canonical origin, so no restart is due", async () => {
  const { readName } = await fakeTailscale();
  const m = await manager(readName, { externalUrl: `https://${DNS}.` });
  await m.manager.stop();
  for (let start = 0; start < 2; start += 1) {
    const started = await m.manager.start();
    assert.equal(started.state, "running");
    assert.equal(started.activeOrigin, `https://${DNS}`);
    assert.equal(started.configuredOrigin, `https://${DNS}`);
    assert.equal(started.configuredTailscaleName, true);
    assert.equal(started.configuredServePort, 443);
    await m.manager.stop();
  }
  assert.equal((await m.saved()).externalUrl, `https://${DNS}.`, "the same origin: the spelling as saved is kept");
});

test("S6d fix 3 (finding 2): an address cleared, or newly saved, by another writer while the server runs: the configured and active origins differ until a restart", async () => {
  const { readName } = await fakeTailscale();
  const a = await manager(readName);
  assert.equal((await a.manager.start()).activeOrigin, `https://${DNS}`);
  await a.writer.save({ externalUrl: "" });
  const cleared = await a.manager.status();
  assert.deepEqual([cleared.activeOrigin, cleared.configuredOrigin], [`https://${DNS}`, ""]);
  const b = await manager(readName, { externalUrl: "" });
  assert.equal((await b.manager.start()).activeOrigin, "");
  await b.writer.save({ externalUrl: `https://${DNS}` });
  const saved = await b.manager.status();
  assert.deepEqual([saved.activeOrigin, saved.configuredOrigin, saved.configuredTailscaleName], ["", `https://${DNS}`, true]);
  assert.equal((await b.manager.status()).tailscaleName, null, "not a failed name read: the restart notice, not the failed-name warning");
});

test("S6d fix 3 (finding 3): a name from Tailscale outside the host name grammar, or not a Tailscale name, is a failed read: no patch, address and epoch unchanged, the local fallback with the warning", async () => {
  const t = await fakeTailscale([profile("a", {}, { dnsName: "bad_name.tail1234.ts.net" })]);
  assert.deepEqual(await t.readName(), { kind: "unusable", reason: "unconfirmed" });
  const view = await createTailscaleForwarding({ platform: "darwin", serverState: async () => ({ port: 41532, listeningPort: null, externalUrl: `https://${DNS}` }), access: t.access }).read();
  assert.equal(view.available, false, "no view, offer or suggestion is built from the name");
  assert.equal(view.reason, "unconfirmed");
  assert.equal(view.verified, true);
  const m = await manager(t.readName, { externalUrl: `https://${DNS}:8443` });
  await m.manager.stop();
  await m.writer.ensureEpoch();
  const epoch = await m.epoch();
  assert.ok(epoch);
  const started = await m.manager.start();
  assert.equal(started.state, "running");
  assert.deepEqual(started.tailscaleName, { kind: "unusable", reason: "unconfirmed" });
  assert.equal(started.activeOrigin, "");
  assert.equal(started.url, `http://localhost:${m.port}`);
  assert.equal((await m.saved()).externalUrl, `https://${DNS}:8443`);
  assert.equal(await m.epoch(), epoch);
  // A valid name again: the next start derives it.
  t.api.profile().dnsName = DNS;
  await m.manager.stop();
  assert.equal((await m.manager.start()).activeOrigin, `https://${DNS}`);
  assert.equal(t.api.posts().length, 0);

  const other = await fakeTailscale([profile("a", {}, { dnsName: "studio-mac.example.com" })]);
  assert.deepEqual(await other.readName(), { kind: "unusable", reason: "unconfirmed" }, "not a Tailscale name");
});

test("S6d fix 3 (sweep): the manager checks a reader's name again before any save: a non-canonical, non-Tailscale or ported origin changes nothing", async () => {
  for (const origin of ["https://bad_name.tail1234.ts.net", `https://${DNS}.`, `https://${DNS}:8443`, "https://viewer.home.example", `https://${DNS}/x`, 42]) {
    const m = await manager(async () => ({ kind: "name", dnsName: DNS, origin }), { externalUrl: `https://studio-mac-2.tail1234.ts.net` });
    await m.manager.stop();
    await m.writer.ensureEpoch();
    const epoch = await m.epoch();
    assert.ok(epoch);
    const started = await m.manager.start();
    assert.equal(started.state, "running", String(origin));
    assert.deepEqual(started.tailscaleName, { kind: "unusable", reason: "unconfirmed" }, String(origin));
    assert.equal((await m.saved()).externalUrl, "https://studio-mac-2.tail1234.ts.net", String(origin));
    assert.equal(await m.epoch(), epoch, String(origin));
  }
});
