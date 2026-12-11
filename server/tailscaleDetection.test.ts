import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { DNS, freePort, mapping, profile } from "./fixtures/fakeTailscale";
import { harness, offerFor, serve } from "./fixtures/tailscaleHarness";

// Step S6a, design §8.1 (read-only detection, the one classifier) and the §9 S6 "Detection" row.

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const { classifyPort, parseServeConfig } = serve;
const PORT = 41532;
const classify = (config: unknown, servePort = 443, serverPort = PORT) => classifyPort(parseServeConfig(JSON.stringify(config)), servePort, `${DNS}.`, serverPort);

const exact = (n: number | string = PORT, servePort = 443) => ({
  TCP: { [String(servePort)]: { HTTPS: true } },
  Web: { [`${DNS}:${servePort}`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${n}` } } } },
});

test("each state of port P, in the classifier's order", () => {
  const cases: Array<[string, unknown, string, number | null]> = [
    ["unused", {}, "off", null],
    ["other ports only", { TCP: { "8443": { HTTPS: true } }, Web: { [`${DNS}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } }, "off", null],
    ["exact, this server", exact(), "on", PORT],
    ["exact, another port", exact(3000), "other_port", 3000],
    ["null", null, "null_config", null],
    ["unknown key", { ...exact(), Mystery: 1 }, "unknown_keys", null],
    ["Services", { ...exact(), Services: { "svc:x": {} } }, "services", null],
    ["Funnel on P", { ...exact(), AllowFunnel: { [`${DNS}:443`]: true } }, "funnel", null],
    ["Funnel false on P", { ...exact(), AllowFunnel: { [`${DNS}:443`]: false } }, "funnel", null],
    ["Funnel for another host on P", { ...exact(), AllowFunnel: { "other.ts.net:443": true } }, "funnel", null],
    ["Funnel on another port only", { ...exact(), AllowFunnel: { [`${DNS}:8443`]: true } }, "on", PORT],
    ["foreground Funnel on P", { ...exact(), Foreground: { s: { AllowFunnel: { [`${DNS}:443`]: true } } } }, "funnel", null],
    // A Terminal running the copy-path command next to the plugin's background mapping.
    ["foreground with the exact target + background exact", { ...exact(), Foreground: { s: exact() } }, "foreground", null],
    ["foreground TCP only", { Foreground: { s: { TCP: { "443": { HTTPS: true } } } } }, "foreground", null],
    ["another mount on P", { TCP: { "443": { HTTPS: true } }, Web: { [`${DNS}:443`]: { Handlers: { "/other": { Proxy: `http://127.0.0.1:${PORT}` } } } } }, "other_settings", null],
    ["a second mount next to /", { TCP: { "443": { HTTPS: true } }, Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${PORT}` }, "/x": { Text: "x" } } } } }, "other_settings", null],
    ["TCP forward on P", { TCP: { "443": { TCPForward: `127.0.0.1:${PORT}` } } }, "other_settings", null],
    ["HTTP to the same target", { TCP: { "443": { HTTP: true } }, Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${PORT}` } } } } }, "other_settings", null],
    ["TCP entry only", { TCP: { "443": { HTTPS: true } } }, "other_settings", null],
    ["Web entry only", { Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${PORT}` } } } } }, "other_settings", null],
  ];
  for (const [name, config, state, target] of cases) assert.deepEqual(classify(config), { state, targetPort: target }, name);
});

test("exact-match edges are 'not set by the plugin' (other settings), never 'on'", () => {
  const root = (extra: Record<string, unknown>) => ({ TCP: { "443": { HTTPS: true } }, Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${PORT}`, ...extra } } } } });
  const edges: Array<[string, unknown]> = [
    ["AcceptAppCaps", root({ AcceptAppCaps: ["example.com/cap/x"] })],
    ["Path", root({ Path: "/srv" })],
    ["Text", root({ Text: "hi" })],
    ["Redirect", root({ Redirect: "https://example.com" })],
    ["TerminateTLS", { ...exact(), TCP: { "443": { HTTPS: true, TerminateTLS: "x" } } }],
    ["ProxyProtocol", { ...exact(), TCP: { "443": { HTTPS: true, ProxyProtocol: 1 } } }],
    ["a second Web key on P for another host", { ...exact(), Web: { ...exact().Web, "other.ts.net:443": { Handlers: { "/": { Proxy: `http://127.0.0.1:${PORT}` } } } } }],
    ["the key under another host only", { TCP: { "443": { HTTPS: true } }, Web: { "other.ts.net:443": { Handlers: { "/": { Proxy: `http://127.0.0.1:${PORT}` } } } } }],
    ["the name in upper case", { TCP: { "443": { HTTPS: true } }, Web: { [`${DNS.toUpperCase()}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${PORT}` } } } } }],
    ["n with a leading zero", exact(`0${PORT}`)],
    ["n out of range", exact(70000)],
    ["n is 0", exact(0)],
    ["localhost instead of 127.0.0.1", { ...exact(), Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: `http://localhost:${PORT}` } } } } }],
    ["https target", { ...exact(), Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: `https://127.0.0.1:${PORT}` } } } } }],
  ];
  for (const [name, config] of edges) assert.deepEqual(classify(config), { state: "other_settings", targetPort: null }, name);
  // Funnel on that other key is Funnel settings on P (§8.1 rule 3, which comes first).
  assert.equal(classify({ ...exact(), Web: { ...exact().Web, "other.ts.net:443": { Handlers: {} } }, AllowFunnel: { "other.ts.net:443": true } }).state, "funnel");
});

test("detection through LocalAPI: each line, with offers only where a button writes; edges send no POST", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})], listening: true });
  const read = async (config: unknown) => {
    h.api.profile().config = config as never;
    return h.forwarding.read();
  };
  const actions = (view: any) => view.forwarding.offers.map((offer: any) => `${offer.action}${offer.confirm ? `:${offer.confirm}` : ""}`);
  assert.deepEqual(actions(await read({})), ["turn_on"]);
  assert.equal((await read({})).forwarding.code, "off");
  const on = await read(mapping(443, h.server.port));
  assert.equal(on.forwarding.code, "on");
  assert.deepEqual(actions(on), ["turn_off"]);
  assert.equal(on.forwarding.targetPort, h.server.port);
  const foreground = await read({ ...mapping(443, h.server.port), Foreground: { s: mapping(443, h.server.port) } });
  assert.equal(foreground.forwarding.code, "foreground");
  assert.deepEqual(actions(foreground), []);
  const edge = await read({ ...mapping(443, h.server.port), TCP: { "443": { HTTPS: true, TerminateTLS: "x" } } });
  assert.equal(edge.forwarding.code, "other_settings");
  assert.deepEqual(actions(edge), []);
  assert.equal(h.api.posts().length, 0);
});

test("the exact structure to another port n → 'Forwarding to another port n' with only Change… (D8), in every mode and with the server stopped", async () => {
  const unrelated = 3000;
  for (const [externalUrl, listening] of [[`https://${DNS}`, true], [`https://${DNS}`, false], ["", false], ["", true]] as const) {
    const h = await harness(cleanups, { profiles: [profile("a", mapping(443, unrelated))], externalUrl, listening, probe: async () => "refused" });
    const view = await h.forwarding.read();
    assert.equal(view.forwarding.code, "other_port");
    assert.equal(view.forwarding.style, "warning");
    assert.equal(view.forwarding.targetPort, unrelated);
    // The display probe goes to n.
    assert.deepEqual(h.probes, [unrelated]);
    if (externalUrl) {
      assert.deepEqual(view.forwarding.offers.map((offer: any) => [offer.action, offer.confirm, offer.bound.targetPort]), [["turn_off", "D8", unrelated], ["move", "D8", unrelated]]);
    } else {
      // Tailscale mode off (no address): Change… still opens D8, with Turn off for this Mac's name
      // and the P shown. Move would create a mapping to this server, which needs the mode on.
      assert.equal(view.addressSet, false);
      assert.deepEqual(view.forwarding.offers.map((offer: any) => [offer.action, offer.confirm, offer.bound.targetPort, offer.bound.host, offer.bound.servePort]), [["turn_off", "D8", unrelated, DNS, 443]]);
    }
    assert.equal(h.api.posts().length, 0);
    if (!externalUrl) {
      const off = await h.forwarding.act(offerFor(view, "turn_off"));
      assert.equal(off.kind, "done");
      assert.deepEqual(h.api.profile().config, {});
    }
  }
});

test("D15: a new port with the exact mapping to the old one → Move; Keep → the D8 warning. A new address → Turn off at the old one; Keep → Also forwarded", async () => {
  const oldPort = await freePort();
  const h = await harness(cleanups, { profiles: [profile("a", null)], port: oldPort, listening: false });
  h.api.profile().config = mapping(443, oldPort);
  assert.equal((await h.forwarding.read()).forwarding.code, "on_stopped");
  // Saved a new port: the read for the new settings shows the D15/D8 choice bound to the old port.
  h.server.port = await freePort();
  const afterPort = await h.forwarding.read();
  assert.equal(afterPort.forwarding.code, "other_port");
  const move = offerFor(afterPort, "move");
  assert.equal(move.bound.targetPort, oldPort);
  assert.equal(move.bound.viewerPort, h.server.port);
  // Keep: nothing is written; the line stays the warning state.
  assert.equal((await h.forwarding.read()).forwarding.code, "other_port");
  assert.equal(h.api.posts().length, 0);

  // Saved a new address on 8443 while the mapping is at :443 to this server's port.
  h.api.profile().config = mapping(443, h.server.port);
  h.server.externalUrl = `https://${DNS}:8443`;
  const old = await h.forwarding.read({ externalUrl: `https://${DNS}` });
  assert.equal(old.forwarding.servePort, 443);
  assert.ok(offerFor(old, "turn_off"));
  const kept = await h.forwarding.read();
  assert.equal(kept.forwarding.code, "off");
  assert.deepEqual(kept.alsoForwarded.map((entry: any) => [entry.servePort, entry.origin, entry.offer?.action]), [[443, `https://${DNS}`, "turn_off"]]);
  // An old address whose name isn't this Mac's name any more: no write button.
  h.api.profile().config = mapping(443, h.server.port, "old-name.tail1234.ts.net");
  const renamed = await h.forwarding.read({ externalUrl: "https://old-name.tail1234.ts.net" });
  assert.equal(renamed.addressMatches, false);
  assert.deepEqual(renamed.forwarding.offers, []);
  assert.equal(h.api.posts().length, 0);
});
