import { createServer as createNetServer, type Socket } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { BUNDLE, DNS, TOKEN, fakeCommands, freePort, makeStateTree, mapping, profile, startFakeLocalApi, type FakeLocalApi } from "./fixtures/fakeTailscale";
import { access, createTailscaleForwarding, forwardingServerFromManager, harness, offerFor, serve } from "./fixtures/tailscaleHarness";

// S6a code review round 1 (`code-review-s6a-1.md`): the reviewer's repros, findings 1–7, and the
// allowlist entry G1 adds (deviation 1 ruling).

const require = createRequire(import.meta.url);
const GENERATED = resolve("dist/.generated/plugin-service");
const { createServerManager, createSettingsStore, hashPassword } = require(`${GENERATED}/runtime.cjs`);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Runs `steps[k]` before the k-th LocalAPI request from now is answered. */
function during(api: FakeLocalApi, steps: Record<number, () => void | Promise<void>>) {
  const base = api.requests.length;
  api.before = (_request, index) => steps[index - base]?.();
}

async function occupy(port: number) {
  const sockets = new Set<Socket>();
  const received: Buffer[] = [];
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("data", (chunk) => received.push(chunk));
    socket.on("error", () => {});
  });
  await new Promise<void>((resolveListen) => server.listen(port, "127.0.0.1", resolveListen));
  cleanups.push(() => new Promise<void>((resolveClose) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolveClose());
  }));
  return received;
}

// Requests in act(): 0–2 identity, 3 serve-config, 4–6 identity, 7 POST, 8– the after-check.

test("finding 1: the viewer's port changes during act's read → no POST, for Turn on and Move", async () => {
  for (const [action, start] of [["turn_on", () => ({})], ["move", () => mapping(443, 41530)]] as const) {
    const h = await harness(cleanups, { profiles: [profile("a", start())], listening: true, probe: async () => "refused" });
    const offer = offerFor(await h.forwarding.read(), action);
    const confirmed = h.server.port;
    const moved = await freePort();
    during(h.api, { 3: () => { h.server.port = moved; h.server.listeningPort = moved; } });
    const result = await h.forwarding.act(offer);
    assert.equal(result.kind, "stale", action);
    assert.equal(h.api.posts().length, 0, action);
    assert.equal(offer.bound.viewerPort, confirmed);
    // The view and any new offer are for the port saved now.
    const again = result.reoffer ?? offerFor(result.view, action);
    if (again) assert.equal(again.bound.viewerPort, moved, action);
  }
});

test("finding 1: the configured address changes during act's read → no POST", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})] });
  const offer = offerFor(await h.forwarding.read(), "turn_on");
  during(h.api, { 3: () => { h.server.externalUrl = `https://${DNS}:8443`; } });
  const result = await h.forwarding.act(offer);
  assert.equal(result.kind, "stale");
  assert.equal(result.view.address.servePort, 8443);
  assert.equal(h.api.posts().length, 0);
});

test("finding 1: the viewer stops during act and another app takes its port → a fresh probe refuses, no POST", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})], listening: true });
  const offer = offerFor(await h.forwarding.read(), "turn_on");
  let received: Buffer[] = [];
  during(h.api, { 3: async () => { h.server.listeningPort = null; received = await occupy(h.server.port); } });
  const result = await h.forwarding.act(offer);
  assert.equal(result.kind, "refused");
  assert.equal(result.reason, "port_in_use");
  assert.deepEqual(h.probes.slice(-1), [h.server.port]);
  assert.equal(Buffer.concat(received).length, 0);
  assert.equal(h.api.posts().length, 0);
});

async function pluginSetup(config: unknown, settings: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "emps-r1-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "settings.json");
  const port = await freePort();
  await writeFile(filePath, JSON.stringify({
    settingsVersion: 2, sessionSecret: "s".repeat(64), host: "127.0.0.1", port, authEnabled: true,
    authUsers: [{ username: "admin", passwordHash: hashPassword("correct horse"), role: "admin" }],
    externalUrl: `https://${DNS}`, ...settings,
  }));
  const manager = createServerManager({
    accessLog: { load: async () => {}, record() {}, recordOnce() {}, flush: async () => {}, filePath: `${filePath}.log` },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
  });
  cleanups.push(() => manager.stop());
  const api = await startFakeLocalApi([profile("a", config)]);
  cleanups.push(() => api.close());
  const tree = await makeStateTree(api.port);
  cleanups.push(() => tree.cleanup());
  const make = (options: Record<string, unknown> = {}) => createTailscaleForwarding({
    platform: "darwin",
    ...forwardingServerFromManager(manager),
    access: { stateDir: tree.dir, allowlist: [BUNDLE], runCommand: fakeCommands().runCommand, expectedOwnerUid: process.getuid!(), expectedAdminGid: tree.gid },
    ...options,
  });
  const revision = async () => (await manager.status()).settingsRevision as string;
  return { api, manager, make, port, revision };
}

test("finding 1, with the plugin's manager: a save during act's read is seen at the decision; a save during the probe waits for the POST (S2 queue)", async () => {
  // A port saved while act reads: the decision runs after it in the manager queue and refuses.
  const first = await pluginSetup({});
  const forwarding = first.make();
  const offer = offerFor(await forwarding.read(), "turn_on");
  let save: Promise<unknown> | null = null;
  const newPort = await freePort();
  during(first.api, { 3: async () => { save = first.manager.saveSettings({ port: newPort, revision: await first.revision() }); } });
  const result = await forwarding.act(offer);
  await save;
  assert.equal(result.kind, "stale");
  assert.equal(first.api.posts().length, 0);

  // A save started during the probe (the decision already holds the queue) completes only after
  // the POST has its answer, so the POST goes to the port that was saved at the decision.
  const second = await pluginSetup({});
  let saveDone = false;
  let saveDoneAtPost: boolean | null = null;
  const probing = second.make({
    probe: async () => {
      void second.revision().then((revision) => second.manager.saveSettings({ port: newPort, revision })).then(() => { saveDone = true; });
      await new Promise((settle) => setTimeout(settle, 150));
      return "refused";
    },
  });
  const turnOn = offerFor(await probing.read(), "turn_on");
  during(second.api, { 7: () => { saveDoneAtPost = saveDone; } });
  assert.equal((await probing.act(turnOn)).kind, "done");
  assert.equal(saveDoneAtPost, false);
  assert.equal(JSON.parse(second.api.posts()[0].body).Web[`${DNS}:443`].Handlers["/"].Proxy, `http://127.0.0.1:${second.port}`);
  await new Promise((settle) => setTimeout(settle, 50));
  assert.equal(saveDone, true);
});

test("finding 2: a stale D14 offer after the saved port changed → the view and the new D14 are for the current address", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", null)] });
  const offer = offerFor(await h.forwarding.read(), "turn_on");
  assert.equal(offer.bound.servePort, 443);
  h.server.externalUrl = `https://${DNS}:8443`;
  const result = await h.forwarding.act(offer);
  assert.equal(result.kind, "stale");
  assert.equal(h.api.posts().length, 0);
  assert.equal(result.view.address.servePort, 8443);
  assert.equal(result.reoffer?.confirm, "D14");
  assert.equal(result.reoffer?.bound.servePort, 8443);
});

test("finding 2: a check offer after the address was cleared → not offered, no challenge asked; the challenge is bound to the viewer serving the address", async () => {
  let asked = 0;
  const h = await harness(cleanups, { profiles: [profile("a", null)], forwardingOptions: { beginCheck: () => { asked += 1; return null; } } });
  h.api.profile().config = mapping(443, h.server.port);
  const view = await h.forwarding.read();
  assert.ok(view.check);
  h.server.externalUrl = "";
  const result = await h.forwarding.checkConnection(view.check);
  assert.equal(result.outcome, "not_offered");
  assert.equal(result.view.check, null);
  assert.equal(asked, 0);
  // Old-address reads (D12, D15) never offer a check or a write that creates a mapping.
  h.server.externalUrl = `https://${DNS}:8443`;
  const old = await h.forwarding.read({ externalUrl: `https://${DNS}` });
  assert.equal(old.check, null);
  assert.deepEqual(old.forwarding.offers.map((offer: any) => [offer.action, offer.scope]), [["turn_off", "old_address"]]);

  // The manager: a challenge only from the viewer built for that origin and listening on that port.
  const plugin = await pluginSetup(mapping(443, 1));
  await plugin.manager.start();
  const status = await plugin.manager.status();
  assert.ok(plugin.manager.beginConnectionCheck({ origin: `https://${DNS}`, port: status.port }));
  assert.equal(plugin.manager.beginConnectionCheck({ origin: `https://${DNS}:8443`, port: status.port }), null);
  assert.equal(plugin.manager.beginConnectionCheck({ origin: `https://${DNS}`, port: status.port + 1 }), null);
});

test("finding 3: a POST with no answer, then a read that isn't trustworthy → unknown_applied with the copy commands; never a second POST", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", mapping(443, 3000)), profile("b", {}, { nodeId: "n-b" })], listening: false, probe: async () => "refused", requestDeadlineMs: 300 });
  h.api.listCurrentOnly = true;
  const offer = offerFor(await h.forwarding.read(), "move");
  h.api.holdPosts = true;
  during(h.api, { 8: () => { h.api.listCurrentOnly = false; } });
  const result = await h.forwarding.act(offer);
  assert.equal(result.kind, "unknown_applied");
  assert.equal(result.view.available, false);
  assert.ok(result.view.commands.serve);
  assert.equal(h.api.posts().length, 1);
});

test("finding 3: an acknowledged POST whose after-check can't be read → applied_unverified, not refused", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})] });
  const offer = offerFor(await h.forwarding.read(), "turn_on");
  during(h.api, { 8: () => { h.api.refuseWith = 500; } });
  const result = await h.forwarding.act(offer);
  assert.equal(result.kind, "applied_unverified");
  assert.deepEqual(h.api.profile().config, mapping(443, h.server.port));
  assert.equal(h.api.posts().length, 1);
});

test("finding 3: 401/403 or an unlisted daemon in the headers of an unfinished answer ends the session at once; a refused POST is failed with no read after it", async () => {
  for (const headers of [{ status: 401 }, { status: 403 }, { status: 200, version: "9.9.9-unlisted" }]) {
    const h = await harness(cleanups, { profiles: [profile("a", {})], requestDeadlineMs: 2000 });
    const api = await access.openLocalApi({ platform: "darwin", stateDir: h.tree.dir, allowlist: [BUNDLE], runCommand: fakeCommands().runCommand, expectedOwnerUid: process.getuid!(), expectedAdminGid: h.tree.gid, requestDeadlineMs: 2000 });
    h.api.headersOnly = headers;
    const started = Date.now();
    await assert.rejects(api.request("profiles"), access.TailscaleAccessError);
    assert.ok(Date.now() - started < 1500, "not the deadline");
    const sent = h.api.requests.length;
    await assert.rejects(api.request("profiles"), access.TailscaleAccessError);
    assert.equal(h.api.requests.length, sent, "nothing more is sent on that session");

    // The same answer to the POST: not applied, and no readback follows on that session.
    const offer = offerFor(await h.forwarding.read(), "turn_on");
    during(h.api, { 7: () => { h.api.headersOnly = headers; } });
    const result = await h.forwarding.act(offer);
    assert.equal(result.kind, "failed", JSON.stringify(headers));
    assert.equal(h.api.requests.at(-1)?.method, "POST", "no request after the refused POST");
    assert.deepEqual(h.api.profile().config, {});
  }
});

test("finding 4: every fallback with usable settings has the copy commands; the status command is always there", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {}), profile("b", {})] });
  const two = await h.forwarding.read();
  assert.equal(two.reason, "multiple_accounts");
  assert.equal(two.commands.serve, `tailscale serve --https=443 --set-path=/ http://127.0.0.1:${h.server.port}`);
  h.api.profiles.pop();
  h.api.status.BackendState = "Stopped";
  const stopped = await h.forwarding.read();
  assert.equal(stopped.reason, "not_connected");
  assert.ok(stopped.commands.serve);
  h.api.status.BackendState = "Running";
  // An account change between the two identity reads.
  during(h.api, { 3: () => { h.api.profiles = [profile("c", {})]; h.api.current = "c"; } });
  const changed = await h.forwarding.read();
  assert.equal(changed.reason, "account_changed");
  assert.ok(changed.commands.serve);
  // A saved address that can't be read: no serve command, but the status command stays.
  h.api.before = null;
  h.server.externalUrl = "https://bad host";
  h.api.refuseWith = 403;
  const bad = await h.forwarding.read();
  assert.equal(bad.commands.serve, null);
  assert.equal(bad.commands.status, "tailscale serve status --json");
});

test("finding 5: a Web or Funnel key with a numeric port P (leading zeros, as upstream parses it) occupies P, in the background and foreground", () => {
  const classify = (config: unknown) => serve.classifyPort(serve.parseServeConfig(JSON.stringify(config)), 443, DNS, 41532).state;
  const web = (key: string) => ({ Web: { [key]: { Handlers: { "/": { Proxy: "http://127.0.0.1:41532" } } } } });
  assert.equal(classify(web(`${DNS}:0443`)), "other_settings");
  assert.equal(classify(web(`other.ts.net:00443`)), "other_settings");
  assert.equal(classify({ ...mapping(443, 41532), Web: { ...mapping(443, 41532).Web, ...web(`${DNS}:0443`).Web } }), "other_settings");
  assert.equal(classify({ AllowFunnel: { [`${DNS}:0443`]: false } }), "funnel");
  assert.equal(classify({ Foreground: { s: web(`${DNS}:0443`) } }), "foreground");
  assert.equal(classify({ Foreground: { s: { AllowFunnel: { [`x.ts.net:0443`]: true } } } }), "funnel");
  assert.equal(classify({ ...mapping(443, 41532), Foreground: { s: { AllowFunnel: { [`x.ts.net:0443`]: true } } } }), "funnel");
  // The exact structure still needs the literal F:443.
  assert.equal(classify({ TCP: { "443": { HTTPS: true } }, ...web(`${DNS}:0443`) }), "other_settings");
  // Keys upstream can't split into a host and a decimal port: not represented, nothing is written.
  for (const key of ["no-port", `${DNS}:`, `${DNS}:+443`, `${DNS}:65536`, `a:b:443`, `[::1]443`]) {
    assert.equal(classify(web(key)), "unknown_keys", key);
    assert.equal(classify({ AllowFunnel: { [key]: true } }), "unknown_keys", key);
  }
  assert.equal(classify(web("[fd7a::1]:443")), "other_settings");
});

test("finding 5: no Turn on for a port a numeric-suffix key uses", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", { Web: { [`${DNS}:0443`]: { Handlers: { "/": { Text: "x" } } } } })] });
  const view = await h.forwarding.read();
  assert.equal(view.forwarding.code, "other_settings");
  assert.deepEqual(view.forwarding.offers, []);
});

test("finding 6: mode off: Turn off for an exact mapping and for Also forwarded, with this Mac's name and the P shown; Move needs the mode on", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", null)], externalUrl: "", listening: false, probe: async () => "refused" });
  h.api.profile().config = { ...mapping(443, h.server.port), TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } }, Web: { ...mapping(443, h.server.port).Web, ...mapping(8443, h.server.port).Web } };
  const view = await h.forwarding.read();
  assert.equal(view.forwarding.code, "on_stopped");
  assert.deepEqual(view.forwarding.offers.map((offer: any) => offer.action), ["turn_off"]);
  assert.equal(view.alsoForwarded[0].offer.action, "turn_off");
  const result = await h.forwarding.act(view.alsoForwarded[0].offer);
  assert.equal(result.kind, "done");
  assert.deepEqual(h.api.profile().config, mapping(443, h.server.port));
  // An address naming another host: no buttons (D15 for an old name).
  h.server.externalUrl = "https://another-mac.tail1234.ts.net";
  assert.deepEqual((await h.forwarding.read()).forwarding.offers, []);
});

test("finding 7: a late POST is compared with the config loaded when it is processed: an intervening write wins", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", mapping(443, 3000))], listening: false, probe: async () => "refused", requestDeadlineMs: 300 });
  const offer = offerFor(await h.forwarding.read(), "move");
  h.api.holdPosts = true;
  const result = await h.forwarding.act(offer);
  assert.equal(result.kind, "no_answer");
  const other = mapping(443, 3001);
  h.api.profile().config = other;
  h.api.heldCommits.splice(0).forEach((commit) => commit());
  assert.deepEqual(h.api.profile().config, other, "the held write's If-Match no longer matched");
  assert.equal((await h.forwarding.read()).forwarding.targetPort, 3001);
});

test("finding 7, owner decision 14: tailscaled matches E0 against one profile and saves into another; the plugin can't prevent it, the after-check reports it, nothing is undone", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {}), profile("b", { AllowFunnel: {} }, { nodeId: "n-b" })] });
  h.api.listCurrentOnly = true;
  const offer = offerFor(await h.forwarding.read(), "turn_on");
  h.api.storeProfile = "b";
  const result = await h.forwarding.act(offer);
  assert.equal(result.kind, "unexpected_after");
  assert.deepEqual(h.api.profile("a").config, {});
  assert.deepEqual(h.api.profile("b").config, mapping(443, h.server.port), "b's own settings were replaced");
  assert.equal(h.api.posts().length, 1);
});

test("deviation 1: the G1 pair is the one allowlist line; the default allowlist takes exactly that bundle and daemon pair", async () => {
  const G1 = { bundleShortVersion: "1.106.4", bundleVersion: "101.106.4", daemonVersion: "1.106.4-t88274021a-g0d21e28df" };
  // The compiled module still has the allowlist on one line, now holding the G1 pair.
  const source = await readFile(`${GENERATED}/tailscaleAccess.cjs`, "utf8");
  const lines = source.split("\n").filter((entry) => entry.includes("const TAILSCALE_ALLOWLIST ="));
  assert.deepEqual(lines, [`const TAILSCALE_ALLOWLIST = Object.freeze([{ bundleShortVersion: "1.106.4", bundleVersion: "101.106.4", daemonVersion: "1.106.4-t88274021a-g0d21e28df" }]);`]);
  for (const [daemonVersion, shortVersion, allowed] of [
    [G1.daemonVersion, G1.bundleShortVersion, true],
    // Another daemon build with the same bundle, and another bundle: refused.
    ["1.106.4-t0123456789-gabcdef012", G1.bundleShortVersion, false],
    [G1.daemonVersion, "1.106.5", false],
  ] as const) {
    const daemon = await startFakeLocalApi([profile("a", {})], { version: daemonVersion });
    cleanups.push(() => daemon.close());
    const tree = await makeStateTree(daemon.port);
    cleanups.push(() => tree.cleanup());
    const options = { platform: "darwin", stateDir: tree.dir, runCommand: fakeCommands({ shortVersion }).runCommand, expectedOwnerUid: process.getuid!(), expectedAdminGid: tree.gid };
    if (!allowed) {
      await assert.rejects(access.openLocalApi(options).then((api: { request(path: string): Promise<unknown> }) => api.request("profiles")), (error: { reason?: string }) => error.reason === "not_allowlisted");
      continue;
    }
    const api = await access.openLocalApi(options);
    assert.equal((await api.request("profiles")).status, 200);
    assert.deepEqual(api.build, G1);
    assert.equal(JSON.stringify(api.build).includes(TOKEN), false);
  }
});
