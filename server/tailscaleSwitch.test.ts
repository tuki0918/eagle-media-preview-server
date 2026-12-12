import { createServer as createNetServer, type Socket } from "node:net";
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { DNS, etagOf, freePort, mapping, profile, type FakeLocalApi } from "./fixtures/fakeTailscale";
import { harness, offerFor, probePort } from "./fixtures/tailscaleHarness";

// The Serve switch and the listener probe. The fake LocalAPI
// follows v1.106.4: If-Match on the hash of the loaded config, a POST saved to the profile current
// when it lands.

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Another app's port in the fake Serve settings: a free port of this test's, so the real probe never
// reaches a service on this Mac (nothing listens on it, as for 3000 before).
const APP = await freePort();
const OTHER = { TCP: { "8443": { HTTPS: true } }, Web: { [`${DNS}:8443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${APP}` } } } } };
const merge = (...configs: any[]) => {
  const out: any = {};
  for (const config of configs) for (const [key, value] of Object.entries(config)) out[key] = { ...(out[key] ?? {}), ...(value as object) };
  return out;
};

/** Runs `steps[k]` before the k-th LocalAPI request from now is answered. */
function during(api: FakeLocalApi, steps: Record<number, () => void>) {
  const base = api.requests.length;
  api.before = (_request, index) => steps[index - base]?.();
}

async function listener() {
  const received: Buffer[] = [];
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("data", (chunk) => received.push(chunk));
    socket.on("error", () => {});
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = (server.address() as { port: number }).port;
  const close = () => new Promise<void>((resolveClose) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolveClose());
  });
  cleanups.push(close);
  return { port, received, close };
}

test("Turn on writes exactly the background mapping with If-Match: E0; everything else deep-equal; the after-check passes", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", structuredClone(OTHER))], listening: true });
  const view = await h.forwarding.read();
  assert.equal(view.forwarding.code, "off");
  const offer = offerFor(view, "turn_on");
  assert.equal(offer.bound.etag, etagOf(OTHER));
  const result = await h.forwarding.act(offer);
  assert.equal(result.kind, "done");
  assert.equal(result.view.forwarding.code, "on");
  const [post] = h.api.posts();
  assert.equal(post.headers["if-match"], etagOf(OTHER));
  assert.deepEqual(JSON.parse(post.body), merge(OTHER, mapping(443, h.server.port)));
  assert.deepEqual(h.api.profile().config, merge(OTHER, mapping(443, h.server.port)));
  // The same offer again is stale: its E0 is gone.
  const again = await h.forwarding.act(offer);
  assert.equal(again.kind, "stale");
  assert.equal(h.api.posts().length, 1);
  // An offer this module didn't issue is never acted on.
  await assert.rejects(h.forwarding.act({ ...offer }), /wasn't offered/);
  assert.equal(h.api.posts().length, 1);
});

test("another writer between read and write → 412 → nothing changed; a missing or malformed Etag → no POST", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})] });
  const offer = offerFor(await h.forwarding.read(), "turn_on");
  during(h.api, { 7: () => { h.api.profile().config = structuredClone(OTHER); } });
  const result = await h.forwarding.act(offer);
  assert.equal(result.kind, "not_changed");
  assert.deepEqual(h.api.profile().config, OTHER);
  h.api.before = null;
  for (const mangle of [() => undefined, (etag: string) => etag.toUpperCase(), (etag: string) => etag.slice(1), () => "", (etag: string) => `"${etag}"`]) {
    h.api.mangleEtag = mangle;
    const view = await h.forwarding.read();
    assert.equal(view.forwarding.code, "off");
    assert.deepEqual(view.forwarding.offers, []);
  }
  // An offer whose ETag disappears before the click.
  h.api.mangleEtag = null;
  const late = offerFor(await h.forwarding.read(), "turn_on");
  h.api.mangleEtag = () => undefined;
  assert.equal((await h.forwarding.act(late)).kind, "stale");
  assert.equal(h.api.posts().length, 1);
});

test("P used by anything → no Turn on; a use that appears before the click → no POST", async () => {
  const port = await freePort();
  const used = [
    { TCP: { "443": { HTTPS: true } }, Web: { [`${DNS}:443`]: { Handlers: { "/x": { Proxy: "http://127.0.0.1:1" } } } } },
    { Foreground: { s: mapping(443, port) } },
    { AllowFunnel: { [`${DNS}:443`]: false } },
    { Web: { [`other.ts.net:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:1" } } } } },
  ];
  for (const config of used) {
    const h = await harness(cleanups, { profiles: [profile("a", structuredClone(config))], port });
    const view = await h.forwarding.read();
    assert.equal(offerFor(view, "turn_on"), null, JSON.stringify(config));
    h.api.profile().config = {};
    const offer = offerFor(await h.forwarding.read(), "turn_on");
    h.api.profile().config = structuredClone(config);
    const result = await h.forwarding.act(offer);
    assert.equal(result.kind, "stale");
    assert.equal(result.reoffer, null);
    assert.equal(h.api.posts().length, 0);
  }
});

test("Turn off removes only the exact mapping; other handlers on P → nothing removed", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", null)] });
  h.api.profile().config = merge(OTHER, mapping(443, h.server.port));
  const off = await h.forwarding.act(offerFor(await h.forwarding.read(), "turn_off"));
  assert.equal(off.kind, "done");
  assert.deepEqual(h.api.profile().config, OTHER);
  assert.equal(off.view.forwarding.code, "off");
  // A second handler on P: not the plugin's, so no Turn off, and an earlier offer doesn't remove it.
  h.api.profile().config = mapping(443, h.server.port);
  const offer = offerFor(await h.forwarding.read(), "turn_off");
  const extra = mapping(443, h.server.port) as any;
  extra.Web[`${DNS}:443`].Handlers["/x"] = { Text: "mine" };
  h.api.profile().config = extra;
  const view = await h.forwarding.read();
  assert.equal(view.forwarding.code, "other_settings");
  assert.equal(offerFor(view, "turn_off"), null);
  assert.equal((await h.forwarding.act(offer)).kind, "stale");
  assert.deepEqual(h.api.profile().config, extra);
  assert.equal(h.api.posts().length, 1);
});

test("null: unset store and a store read failure → 'no Serve settings' → the no-Serve-settings dialog; Turn on replaces what was stored", async () => {
  for (const storeFailure of [undefined, mapping(8443, APP)]) {
    const h = await harness(cleanups, { profiles: [profile("a", null, storeFailure ? { storeFailure } : {})] });
    const view = await h.forwarding.read();
    assert.equal(view.forwarding.code, "null_config");
    const offer = offerFor(view, "turn_on");
    assert.equal(offer.confirm, "D14");
    // Cancel in the no-Serve-settings dialog: act is never called, so nothing is written.
    assert.equal(h.api.posts().length, 0);
    const result = await h.forwarding.act(offer);
    assert.equal(result.kind, "done");
    assert.equal(h.api.posts().length, 1);
    // The documented result: only the new mapping, whatever the unreadable store held.
    assert.deepEqual(h.api.profile().config, mapping(443, h.server.port));
    assert.equal(h.api.profile().storeFailure, undefined);
  }
});

test("null: changes while the no-Serve-settings dialog is open → no POST; a new profile or server port → the no-Serve-settings dialog again", async () => {
  const changes: Array<[string, (h: Awaited<ReturnType<typeof harness>>) => void | Promise<void>, string, boolean]> = [
    ["non-null off", (h) => { h.api.profile().config = {}; }, "off", false],
    ["an exact mapping", (h) => { h.api.profile().config = mapping(443, h.server.port); }, "on", false],
    ["an unknown key", (h) => { h.api.profile().config = { Strange: true } as never; }, "unknown_keys", false],
    ["another profile", (h) => { h.api.profiles = [profile("b", null)]; h.api.current = "b"; }, "null_config", true],
    ["the server's port", async (h) => { h.server.port = await freePort(); h.server.listeningPort = h.server.port; }, "null_config", true],
  ];
  for (const [name, change, code, again] of changes) {
    const h = await harness(cleanups, { profiles: [profile("a", null)] });
    const offer = offerFor(await h.forwarding.read(), "turn_on");
    await change(h);
    const result = await h.forwarding.act(offer);
    assert.equal(result.kind, "stale", name);
    assert.equal(result.view.forwarding.code, code, name);
    assert.equal(Boolean(result.reoffer), again, name);
    if (again) {
      assert.equal(result.reoffer.confirm, "D14");
      assert.notDeepEqual(result.reoffer.bound, offer.bound);
    }
    assert.equal(h.api.posts().length, 0, name);
  }
});

test("bound target: n changes to m with the same structure while the change-port dialog, the forwarding question, the port-in-use dialog or the Turn off dialog is open → no POST; Also forwarded acts on P' only", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", mapping(443, APP))], listening: false, probe: async () => "refused" });
  const d8 = await h.forwarding.read();
  const off = offerFor(d8, "turn_off");
  const move = offerFor(d8, "move");
  h.api.profile().config = mapping(443, 3001);
  for (const offer of [off, move]) {
    const result = await h.forwarding.act(offer);
    assert.equal(result.kind, "stale");
    assert.equal(result.view.forwarding.targetPort, 3001);
  }
  // the port-in-use or Turn off dialog: the line's own Turn off, then the mapping's n changes.
  h.api.profile().config = mapping(443, h.server.port);
  const d12 = offerFor(await h.forwarding.read(), "turn_off");
  h.api.profile().config = mapping(443, 3002);
  assert.equal((await h.forwarding.act(d12)).kind, "stale");
  // Move after the server's port changed since the change-port dialog was confirmed.
  const d8again = offerFor(await h.forwarding.read(), "move");
  h.server.port = await freePort();
  assert.equal((await h.forwarding.act(d8again)).kind, "stale");
  assert.equal(h.api.posts().length, 0);
  // Also forwarded at P' = 8443: Turn off removes P' only, never P.
  h.api.profile().config = merge(mapping(443, h.server.port), mapping(8443, h.server.port));
  const view = await h.forwarding.read();
  assert.deepEqual(view.alsoForwarded.map((entry: any) => entry.servePort), [8443]);
  const result = await h.forwarding.act(offerFor(view, "turn_off", 8443));
  assert.equal(result.kind, "done");
  assert.deepEqual(h.api.profile().config, mapping(443, h.server.port));
  assert.equal(h.api.posts().length, 1);
});

test("profile: one account before and after; two profiles or a name that isn't the address → copy path or no button", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})] });
  assert.equal((await h.forwarding.act(offerFor(await h.forwarding.read(), "turn_on"))).kind, "done");
  h.api.profiles.push(profile("b", {}));
  const two = await h.forwarding.read();
  assert.equal(two.available, false);
  assert.equal(two.reason, "multiple_accounts");
  h.api.profiles.pop();
  h.server.externalUrl = "https://another-mac.tail1234.ts.net";
  const other = await h.forwarding.read();
  assert.equal(other.addressMatches, false);
  assert.deepEqual(other.forwarding.offers, []);
  assert.equal(h.api.posts().length, 1);
});

test("profile: a switch to a profile with a different config before the POST → 412; with an identical config → lands there, after-check reports it, nothing undone", async () => {
  // Different config: the POST's If-Match fails against the profile current when it lands.
  {
    const h = await harness(cleanups, { profiles: [profile("a", {}), profile("b", structuredClone(OTHER), { nodeId: "n-b" })] });
    h.api.listCurrentOnly = true;
    const offer = offerFor(await h.forwarding.read(), "turn_on");
    during(h.api, { 7: () => { h.api.current = "b"; } });
    assert.equal((await h.forwarding.act(offer)).kind, "not_changed");
    assert.deepEqual(h.api.profile("a").config, {});
    assert.deepEqual(h.api.profile("b").config, OTHER);
  }
  // Identical non-null config, different profile and node: Turn on, Turn off and Move.
  const base = await freePort();
  const starts: Array<[string, (port: number) => any, number | null]> = [
    ["turn_on", () => structuredClone(OTHER), null],
    ["turn_off", (port) => merge(OTHER, mapping(443, port)), null],
    ["move", () => merge(OTHER, mapping(443, APP)), APP],
  ];
  for (const [action, start] of starts) {
    const h = await harness(cleanups, { profiles: [profile("a", null), profile("b", null)], port: base, listening: false, probe: async () => "refused" });
    h.api.profile("a").config = start(h.server.port);
    h.api.profile("b").config = start(h.server.port);
    h.api.listCurrentOnly = true;
    const offer = offerFor(await h.forwarding.read(), action);
    during(h.api, { 7: () => { h.api.current = "b"; } });
    const result = await h.forwarding.act(offer);
    assert.equal(result.kind, "account_changed", action);
    assert.equal(h.api.posts().length, 1);
    assert.deepEqual(h.api.profile("a").config, start(h.server.port), `${action}: a unchanged`);
    assert.notDeepEqual(h.api.profile("b").config, start(h.server.port), `${action}: the write landed in b`);
    // Nothing is undone: no further POST.
    await h.forwarding.read();
    assert.equal(h.api.posts().length, 1);
  }
});

test("consistent read for Turn on, Turn off, Move and after the no-Serve-settings dialog: (1) ETag ≠ E0 → no POST, (2) identities differ → no POST, (3) identical config → the write goes ahead", async () => {
  const starts: Array<[string, (port: number) => any]> = [
    ["turn_on", () => ({})],
    ["turn_on after D14", () => null],
    ["turn_off", (port) => mapping(443, port)],
    ["move", () => mapping(443, APP)],
  ];
  for (const [name, start] of starts) {
    const action = name.split(" ")[0];
    for (const variant of [1, 2, 3]) {
      const h = await harness(cleanups, { profiles: [profile("a", null), profile("b", null, { nodeId: "n-b" })], listening: false, probe: async () => "refused" });
      const config = start(h.server.port);
      h.api.profile("a").config = config;
      // b differs only on another port, except in case 3.
      h.api.profile("b").config = variant === 3 ? structuredClone(config) : merge(config ?? {}, OTHER);
      h.api.listCurrentOnly = true;
      const offer = offerFor(await h.forwarding.read(), action);
      assert.ok(offer, `${name} ${variant}`);
      // Requests in act: 0–2 identity, 3 serve-config, 4–6 identity, 7 POST.
      if (variant === 2) during(h.api, { 4: () => { h.api.current = "b"; } });
      else during(h.api, { 3: () => { h.api.current = "b"; }, 4: () => { h.api.current = "a"; } });
      const result = await h.forwarding.act(offer);
      if (variant === 3) {
        assert.equal(result.kind, "done", `${name} 3`);
        assert.equal(h.api.posts().length, 1);
      } else {
        assert.equal(result.kind, "stale", `${name} ${variant}`);
        assert.equal(h.api.posts().length, 0, `${name} ${variant}`);
      }
    }
  }
});

test("profile: a switch away and back before the write lands is not detectable: the write lands and the after-check passes", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {}), profile("b", {}, { nodeId: "n-b" })] });
  h.api.listCurrentOnly = true;
  const offer = offerFor(await h.forwarding.read(), "turn_on");
  during(h.api, { 3: () => { h.api.current = "b"; }, 4: () => { h.api.current = "a"; } });
  assert.equal((await h.forwarding.act(offer)).kind, "done");
  assert.deepEqual(h.api.profile("a").config, mapping(443, h.server.port));
});

test("Move: one POST that changes only the root Proxy; probe accepted → no POST; 412 → unchanged", async () => {
  const start = merge(OTHER, mapping(443, APP));
  const h = await harness(cleanups, { profiles: [profile("a", structuredClone(start))], listening: false });
  const move = offerFor(await h.forwarding.read(), "move");
  const result = await h.forwarding.act(move);
  assert.equal(result.kind, "done");
  assert.equal(result.view.forwarding.code, "on_stopped");
  const expected = structuredClone(start);
  expected.Web[`${DNS}:443`].Handlers["/"].Proxy = `http://127.0.0.1:${h.server.port}`;
  assert.equal(JSON.stringify(JSON.parse(h.api.posts()[0].body)), JSON.stringify(expected));
  assert.deepEqual(h.api.profile().config.TCP, start.TCP);
  // The new port is taken by something else: no POST, the mapping to n is unchanged.
  h.api.profile().config = structuredClone(start);
  const taken = await listener();
  h.server.port = taken.port;
  const blocked = await h.forwarding.act(offerFor(await h.forwarding.read(), "move"));
  assert.equal(blocked.kind, "refused");
  assert.equal(blocked.reason, "port_in_use");
  assert.deepEqual(h.api.profile().config, start);
  assert.equal(Buffer.concat(taken.received).length, 0, "the probe sends no data");
  // 412: unchanged.
  h.server.port = await freePort();
  const offer = offerFor(await h.forwarding.read(), "move");
  during(h.api, { 7: () => { h.api.profile().config = merge(start, { AllowFunnel: {} }); } });
  assert.equal((await h.forwarding.act(offer)).kind, "not_changed");
  assert.equal(h.api.posts().length, 2, "the refused POST was the only one for that click");
  assert.deepEqual(h.api.profile().config, merge(start, { AllowFunnel: {} }));
});

test("no answer to a POST: the line shows what a fresh read reports (late commit before or after it), or 'doesn't know' when the read fails", async () => {
  const start = mapping(443, APP);
  for (const when of ["before the after-read", "after the after-read", "read fails"]) {
    const h = await harness(cleanups, { profiles: [profile("a", structuredClone(start))], listening: false, probe: async () => "refused", requestDeadlineMs: 300 });
    const offer = offerFor(await h.forwarding.read(), "move");
    h.api.holdPosts = true;
    during(h.api, {
      8: () => {
        if (when === "before the after-read") h.api.heldCommits.splice(0).forEach((commit) => commit());
        if (when === "read fails") h.api.refuseWith = 401;
      },
    });
    const result = await h.forwarding.act(offer);
    if (when === "read fails") {
      assert.equal(result.kind, "unknown_applied");
      assert.equal(result.view.available, false);
      assert.equal(result.view.commands.status, "tailscale serve status --json");
    } else {
      assert.equal(result.kind, "no_answer");
      assert.equal(result.view.forwarding.targetPort, when === "before the after-read" ? h.server.port : APP);
    }
    h.api.heldCommits.splice(0).forEach((commit) => commit());
    assert.equal(h.api.posts().length, 1, "nothing is retried");
  }
});

test("probe: Turn on with the server not listening — a listener → no POST; none → POST; unknown → no POST; no bytes sent; display probe on n", async () => {
  // A listener on the port being turned on.
  const taken = await listener();
  const h = await harness(cleanups, { profiles: [profile("a", {})], port: taken.port, listening: false });
  const refused = await h.forwarding.act(offerFor(await h.forwarding.read(), "turn_on"));
  assert.equal(refused.kind, "refused");
  assert.equal(refused.reason, "port_in_use");
  assert.deepEqual(h.probes, [taken.port]);
  assert.equal(Buffer.concat(taken.received).length, 0);
  // No listener: refused connect → POST.
  await taken.close();
  assert.equal((await h.forwarding.act(offerFor(await h.forwarding.read(), "turn_on"))).kind, "done");
  assert.equal(h.api.posts().length, 1);
  // Unknown (no result within the deadline or another error) → no POST.
  const stalled = await harness(cleanups, { profiles: [profile("a", {})], listening: false, probe: async () => "unknown" });
  const unknown = await stalled.forwarding.act(offerFor(await stalled.forwarding.read(), "turn_on"));
  assert.equal(unknown.reason, "port_unknown");
  assert.equal(stalled.api.posts().length, 0);
  // The real probe: accepted, refused, and an error that isn't a refusal (port 0 is invalid) → unknown.
  const open = await listener();
  assert.equal(await probePort(open.port), "accepted");
  assert.equal(await probePort(await freePort()), "refused");
  assert.equal(await probePort(0), "unknown");
  assert.equal(Buffer.concat(open.received).length, 0);
});

test("display probe: on n, also an older port; the line turns to the error and back as a listener starts and stops", async () => {
  const older = await freePort();
  const h = await harness(cleanups, { profiles: [profile("a", null)], port: older, listening: false });
  h.api.profile().config = mapping(443, older);
  const view = await h.forwarding.read();
  assert.equal(view.forwarding.code, "on_stopped");
  assert.equal(view.forwarding.style, "normal");
  assert.deepEqual(h.probes, [older]);
  const requests = h.api.requests.length;
  // Something takes the port: the next 10 s probe shows the error line.
  const app = createNetServer((socket) => socket.destroy());
  await new Promise<void>((resolveListen) => app.listen(older, "127.0.0.1", resolveListen));
  const busy = await h.forwarding.refreshProbe(view);
  assert.equal(busy.forwarding.code, "on_listener");
  assert.equal(busy.forwarding.style, "error");
  await new Promise<void>((resolveClose) => app.close(() => resolveClose()));
  const free = await h.forwarding.refreshProbe(busy);
  assert.equal(free.forwarding.code, "on_stopped");
  assert.equal(h.api.requests.length, requests, "the display probe sends no Tailscale request");
  // After a port change the mapping's port n is the older one, and that is what is probed.
  h.server.port = await freePort();
  h.probes.length = 0;
  const moved = await h.forwarding.read();
  assert.equal(moved.forwarding.code, "other_port");
  assert.deepEqual(h.probes, [older]);
});
