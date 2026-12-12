import { createServer as createNetServer } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { BUNDLE, DNS, fakeCommands, freePort, makeStateTree, mapping, profile, startFakeLocalApi } from "./fixtures/fakeTailscale";
import { createTailscaleForwarding, offerFor, forwardingServerFromManager } from "./fixtures/tailscaleHarness";

// The server and Tailscale kept apart, and the rule that only a click writes to Tailscale: the
// plugin's server manager on a real settings file and the real viewer, next to the forwarding line
// on the fake LocalAPI. Nothing in the server's lifecycle talks to Tailscale.

const require = createRequire(import.meta.url);
const GENERATED = resolve("dist/.generated/plugin-service");
const { createServerManager, createSettingsStore, hashPassword } = require(`${GENERATED}/runtime.cjs`);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(config: unknown, settings: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "emps-s6a-"));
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
  const manager = createServerManager({
    accessLog: { load: async () => {}, record() {}, recordOnce() {}, flush: async () => {}, filePath: `${filePath}.log` },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
  });
  cleanups.push(() => manager.stop());
  const api = await startFakeLocalApi([profile("a", config as never)]);
  cleanups.push(() => api.close());
  const tree = await makeStateTree(api.port);
  cleanups.push(() => tree.cleanup());
  // A panel: each open makes its own forwarding line.
  const openPanel = () => createTailscaleForwarding({
    platform: "darwin",
    ...forwardingServerFromManager(manager),
    access: { stateDir: tree.dir, allowlist: [BUNDLE], runCommand: fakeCommands().runCommand, expectedOwnerUid: process.getuid!(), expectedAdminGid: tree.gid },
  });
  const forwarding = openPanel();
  const revision = async () => (await manager.status()).settingsRevision as string;
  return { api, manager, forwarding, openPanel, port, revision, filePath };
}

// The events driven here: init() with Auto start, stop(), start(), restart(), saves (a new port while
// running, Tailscale mode off and on), and a start that fails on a taken port, which stands in for a
// crash. Quit isn't driven: the plugin has no quit handler (Eagle ends the process), so no code runs.
test("write rule and separation: Auto start, start, stop, restart, a failed start, saves (new port, Tailscale mode on and off) send nothing to Tailscale; opening the panel only reads", async () => {
  const { api, manager, port, revision, forwarding } = await setup(null, { autoStart: true });
  assert.equal((await manager.init()).state, "running");
  await manager.stop();
  await manager.start();
  await manager.restart();
  // A new port by settings save, while running (the save restarts the server).
  const newPort = await freePort();
  assert.equal((await manager.saveSettings({ port: newPort, revision: await revision() })).state, "running");
  // Tailscale mode off and on again.
  await manager.saveSettings({ externalUrl: "", revision: await revision() });
  await manager.saveSettings({ externalUrl: `https://${DNS}`, revision: await revision() });
  await manager.stop();
  // A crashed start: the port is taken, the start fails.
  const taken = createNetServer();
  await new Promise<void>((resolveListen) => taken.listen(newPort, "127.0.0.1", resolveListen));
  cleanups.push(() => new Promise((resolveClose) => taken.close(resolveClose)));
  assert.equal((await manager.start()).state, "error");
  assert.equal(api.requests.length, 0, "the server's lifecycle never talks to Tailscale");
  void port;
  // Opening the panel: one read, GETs only.
  const view = await forwarding.read();
  assert.equal(view.forwarding.code, "null_config");
  assert.ok(api.requests.length > 0);
  assert.equal(api.posts().length, 0);
});

test("forwarding on and the server stopped: warning; a listener on the port: error; Turn off offered; no serve-config request from the probe", async () => {
  const { api, manager, port, forwarding } = await setup(null);
  api.profile().config = mapping(443, port);
  assert.equal((await manager.start()).state, "running");
  const running = await forwarding.read();
  assert.equal(running.forwarding.code, "on");
  assert.ok(running.check, "the check is offered while running with the forwarding on");
  await manager.stop();
  const stopped = await forwarding.read();
  assert.equal(stopped.forwarding.code, "on_stopped");
  assert.equal(stopped.forwarding.style, "normal"); // Jelly S6b 10: a normal stop is not a warning
  assert.equal(stopped.check, null);
  const requests = api.requests.length;
  // Another app takes the port; the server's start fails and the line shows the error.
  const app = createNetServer((socket) => socket.destroy());
  await new Promise<void>((resolveListen) => app.listen(port, "127.0.0.1", resolveListen));
  cleanups.push(() => new Promise((resolveClose) => app.close(resolveClose)));
  assert.equal((await manager.start()).state, "error");
  const busy = await forwarding.refreshProbe(stopped);
  assert.equal(busy.forwarding.code, "on_listener");
  assert.equal(busy.forwarding.style, "error");
  assert.equal(api.requests.length, requests, "neither the start nor the display probe sent a Tailscale request");
  const d11 = offerFor(await forwarding.read(), "turn_off");
  assert.ok(d11, "D11 offers Turn off forwarding");
  assert.equal(api.posts().length, 0);
});

test("the Turn off dialog on turning Tailscale mode off; Keep and a reopened panel still show the mapping; a port change with Keep leaves the change-port warning", async () => {
  const { api, manager, port, forwarding, openPanel, revision } = await setup(null);
  api.profile().config = mapping(443, port);
  await manager.start();
  // the Turn off dialog is read for the address being turned off, before the save.
  const d12 = await forwarding.read({ externalUrl: `https://${DNS}` });
  assert.ok(offerFor(d12, "turn_off"));
  await manager.saveSettings({ externalUrl: "", host: "127.0.0.1", revision: await revision() });
  // Keep, then the panel is opened again: the line still shows the mapping, with Turn off for
  // this Mac's name and the P shown (the cleanup needs no saved address).
  const kept = await openPanel().read();
  assert.equal(kept.forwarding.code, "on");
  assert.equal(kept.addressSet, false);
  assert.deepEqual(kept.forwarding.offers.map((offer: any) => [offer.action, offer.bound.host, offer.bound.servePort]), [["turn_off", DNS, 443]]);
  assert.equal(kept.check, null, "no check without the address");
  // Tailscale mode back on, then a new port saved with Keep in the forwarding question.
  await manager.saveSettings({ externalUrl: `https://${DNS}`, revision: await revision() });
  await manager.saveSettings({ port: await freePort(), revision: await revision() });
  const afterPort = await forwarding.read();
  assert.equal(afterPort.forwarding.code, "other_port");
  assert.equal(afterPort.forwarding.targetPort, port);
  assert.deepEqual(api.profile().config, mapping(443, port), "the mapping keeps pointing to the old port");
  assert.equal(api.posts().length, 0);
});

test("Tailscale unreadable → copy path with the status command; the server still starts and stops", async () => {
  const { api, manager, forwarding } = await setup(null);
  api.refuseWith = 403;
  const view = await forwarding.read();
  assert.equal(view.available, false);
  assert.equal(view.reason, "unconfirmed");
  assert.equal(view.commands.status, "tailscale serve status --json");
  assert.equal((await manager.start()).state, "running");
  assert.equal((await manager.stop()).state, "stopped");
});
