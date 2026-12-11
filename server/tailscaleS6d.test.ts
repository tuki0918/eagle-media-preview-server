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
const { createServerManager, createSettingsStore, hashPassword } = require(`${GENERATED}/runtime.cjs`);
const { createTailscaleNameReader } = require(`${GENERATED}/tailscaleForwarding.cjs`);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fakeTailscale(profiles = [profile("a", {})], allowlist: unknown[] = [BUNDLE]) {
  const api = await startFakeLocalApi(profiles);
  cleanups.push(() => api.close());
  const tree = await makeStateTree(api.port);
  cleanups.push(() => tree.cleanup());
  const readName = createTailscaleNameReader({
    platform: "darwin",
    access: { stateDir: tree.dir, allowlist, runCommand: fakeCommands().runCommand, expectedOwnerUid: process.getuid!(), expectedAdminGid: tree.gid },
  });
  return { api, readName };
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
  return { manager: created, port, saved, epoch, filePath };
}

test("S6d 3: the name reader answers from three GETs only: a name in CertDomains, not connected, certificates off, more than one account, an unlisted app", async () => {
  const ok = await fakeTailscale();
  assert.deepEqual(await ok.readName(), { kind: "name", dnsName: DNS, origin: `https://${DNS}` });
  assert.deepEqual(ok.api.requests.map((request: { method: string }) => request.method), ["GET", "GET", "GET"]);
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
