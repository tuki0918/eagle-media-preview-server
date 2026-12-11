import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { BUNDLE, DNS, fakeCommands, freePort, makeStateTree, profile, startFakeLocalApi, type FakeLocalApi } from "./fixtures/fakeTailscale";
import { createTailscaleForwarding, forwardingServerFromManager, harness, offerFor } from "./fixtures/tailscaleHarness";

// S6a code review round 2 (`code-review-s6a-2.md`): the reviewer's repros for findings 1–3.

const require = createRequire(import.meta.url);
const GENERATED = resolve("dist/.generated/plugin-service");
const { createServerManager, createSettingsStore, hashPassword } = require(`${GENERATED}/runtime.cjs`);
const { settingsLockSupported } = require(`${GENERATED}/settingsLock.cjs`);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Runs `steps[k]` before the k-th LocalAPI request from now is answered. */
function during(api: FakeLocalApi, steps: Record<number, () => void | Promise<void>>) {
  const base = api.requests.length;
  api.before = (_request, index) => steps[index - base]?.();
}

const settle = (ms: number) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

/**
 * The plugin's manager on a scratch settings file with a stopped viewer, the forwarding line on its
 * adapter, and a second real settings store on the same file: the standalone panel or the CLI (§4.4).
 */
async function twoStores(probe: (port: number) => Promise<string>) {
  const dir = await mkdtemp(join(tmpdir(), "emps-r2-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "settings.json");
  const port = await freePort();
  await writeFile(filePath, JSON.stringify({
    settingsVersion: 2, sessionSecret: "s".repeat(64), host: "127.0.0.1", port, authEnabled: true,
    authUsers: [{ username: "admin", passwordHash: hashPassword("correct horse"), role: "admin" }],
    externalUrl: `https://${DNS}`,
  }));
  const manager = createServerManager({
    accessLog: { load: async () => {}, record() {}, recordOnce() {}, flush: async () => {}, filePath: `${filePath}.log` },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
  });
  cleanups.push(() => manager.stop());
  const other = createSettingsStore({ filePath });
  const api = await startFakeLocalApi([profile("a", {})]);
  cleanups.push(() => api.close());
  const tree = await makeStateTree(api.port);
  cleanups.push(() => tree.cleanup());
  const forwarding = createTailscaleForwarding({
    platform: "darwin",
    ...forwardingServerFromManager(manager),
    access: { stateDir: tree.dir, allowlist: [BUNDLE], runCommand: fakeCommands().runCommand, expectedOwnerUid: process.getuid!(), expectedAdminGid: tree.gid },
    probe,
  });
  return { api, manager, other, forwarding, port };
}

const proxyOf = (api: FakeLocalApi) => JSON.parse(api.posts()[0].body).Web[`${DNS}:443`].Handlers["/"].Proxy;

test.skipIf(!settingsLockSupported)("round 2 finding 1: another settings store saves a new port during the final probe → no POST to the old port", async () => {
  let other: ReturnType<typeof createSettingsStore> | null = null;
  const newPort = await freePort();
  const setup = await twoStores(async () => {
    await other.save({ port: newPort });
    return "refused";
  });
  other = setup.other;
  const offer = offerFor(await setup.forwarding.read(), "turn_on");
  assert.equal(offer.bound.viewerPort, setup.port);
  const result = await setup.forwarding.act(offer);
  assert.equal((await setup.manager.status()).settings.port, newPort, "the other store's save succeeded");
  assert.equal(result.kind, "stale");
  assert.equal(setup.api.posts().length, 0);
  // The view and the new offer are for the port saved now.
  assert.equal(result.reoffer?.bound.viewerPort, newPort);
});

test.skipIf(!settingsLockSupported)("round 2 finding 1: another store's save started during the POST waits for its answer; the POST goes to the port that was saved", async () => {
  const setup = await twoStores(async () => "refused");
  const newPort = await freePort();
  const offer = offerFor(await setup.forwarding.read(), "turn_on");
  let saveDone = false;
  let save: Promise<unknown> | null = null;
  // Request 7 is the POST: the other store starts its save, which waits on the settings lock.
  during(setup.api, {
    7: async () => {
      save = setup.other.save({ port: newPort }).then(() => { saveDone = true; });
      await settle(300);
      assert.equal(saveDone, false, "held by the lock while the POST is answered");
    },
  });
  const result = await setup.forwarding.act(offer);
  assert.equal(result.kind, "done");
  assert.equal(proxyOf(setup.api), `http://127.0.0.1:${setup.port}`);
  await save;
  assert.equal(saveDone, true, "the save completes after the POST's answer");
  assert.equal((await setup.manager.status()).settings.port, newPort);
});

test.skipIf(!settingsLockSupported)("round 2 finding 1: when the settings lock is held by another window past its wait, nothing is sent", async () => {
  const setup = await twoStores(async () => "refused");
  const offer = offerFor(await setup.forwarding.read(), "turn_on");
  let release: () => void = () => {};
  const held = new Promise<void>((resolveHeld) => { release = resolveHeld; });
  let holding: Promise<unknown> | null = null;
  // The other window takes the lock while act reads, and keeps it longer than the 2 s lock wait.
  during(setup.api, { 3: () => { holding = setup.other.whileLocked(() => held); } });
  const timer = setTimeout(() => release(), 2600);
  const result = await setup.forwarding.act(offer);
  clearTimeout(timer);
  release();
  await holding;
  assert.equal(result.kind, "stale");
  assert.equal(setup.api.posts().length, 0);
}, 10000);

test("round 2 finding 2: a POST with no answer, then a Serve config that can't be parsed → unknown_applied with the copy commands; one POST", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})], probe: async () => "refused", requestDeadlineMs: 300 });
  const offer = offerFor(await h.forwarding.read(), "turn_on");
  h.api.holdPosts = true;
  // Request 7 is the POST; the readback's GET serve-config gets a truncated body with valid identity reads.
  during(h.api, { 7: () => { h.api.serveBodyOnce = '{"Web": {"studio-mac'; } });
  const result = await h.forwarding.act(offer);
  assert.equal(result.kind, "unknown_applied");
  assert.equal(result.view.available, false);
  assert.equal(result.view.commands.serve, `tailscale serve --https=443 --set-path=/ http://127.0.0.1:${h.server.port}`);
  assert.equal(result.view.commands.status, "tailscale serve status --json");
  assert.equal(h.api.posts().length, 1);
  assert.equal(h.api.requests.at(-1)?.path, "/localapi/v0/status?peers=false", "the readback ran; nothing was sent after it");
});

test("round 2 finding 3: a verified view with a saved address that can't be parsed has no port-specific command; the status command stays", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})], externalUrl: "https://bad host" });
  const view = await h.forwarding.read();
  assert.equal(view.available, true);
  assert.equal(view.commands.serve, null);
  assert.equal(view.commands.handMadeOff, null);
  assert.equal(view.commands.status, "tailscale serve status --json");
  // A valid address: its own port. An old address being given up: that address's port.
  h.server.externalUrl = `https://${DNS}:8443`;
  assert.equal((await h.forwarding.read()).commands.serve, `tailscale serve --https=8443 --set-path=/ http://127.0.0.1:${h.server.port}`);
  assert.equal((await h.forwarding.read({ externalUrl: `https://${DNS}` })).commands.handMadeOff, "tailscale serve --bg --https=443 --set-path=/ off");
});
