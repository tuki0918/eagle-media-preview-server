import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { profile } from "./fixtures/fakeTailscale";
import { harness, offerFor } from "./fixtures/tailscaleHarness";

// S6b code review round 1 (`code-review-s6b-1.md`), finding 8: §6 step 4'. Without a certificate
// name for this Mac in the status's CertDomains, nothing that creates a mapping is offered or sent.

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("finding 8: no CertDomains for this Mac → httpsReady false and no Turn on offer; with them, offered", async () => {
  for (const certDomains of [[], null, ["other-mac.tail1234.ts.net"]]) {
    const h = await harness(cleanups, { profiles: [profile("a", {})] });
    h.api.status.CertDomains = certDomains;
    const view = await h.forwarding.read();
    assert.ok(view.available);
    assert.equal(view.httpsReady, false);
    assert.equal(view.forwarding.code, "off");
    assert.deepEqual(view.forwarding.offers, []);
    assert.equal(h.api.posts().length, 0);
  }
  const ready = await harness(cleanups, { profiles: [profile("a", {})] });
  const view = await ready.forwarding.read();
  assert.ok(view.available && view.httpsReady);
  assert.ok(offerFor(view, "turn_on"));
});

test("finding 8: HTTPS turned off after the offer → Turn on refused with https_off before any POST", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})] });
  const offer = offerFor(await h.forwarding.read(), "turn_on");
  h.api.status.CertDomains = [];
  const result = await h.forwarding.act(offer);
  assert.equal(result.kind, "refused");
  assert.equal((result as { reason: string }).reason, "https_off");
  assert.equal(h.api.posts().length, 0);
});

// S6b code review round 2, finding 3: the readiness used to decide is the final status read's; a
// status read that drops this Mac's certificate name between the two reads blocks creation.
test("round 2 finding 3: second status read without CertDomains → no Turn on offer, and act refuses without a POST", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})] });
  const offer = offerFor(await h.forwarding.read(), "turn_on");
  const dropAfterServeConfig = (request: { method: string; path: string }) => {
    if (request.method === "GET" && request.path === "/localapi/v0/serve-config") h.api.status.CertDomains = [];
  };
  h.api.before = dropAfterServeConfig;
  const view = await h.forwarding.read();
  assert.ok(view.available);
  assert.equal(view.httpsReady, false);
  assert.deepEqual(view.forwarding.offers, []);
  delete h.api.status.CertDomains;
  const result = await h.forwarding.act(offer);
  assert.equal(result.kind, "refused");
  assert.equal((result as { reason: string }).reason, "https_off");
  assert.equal(h.api.posts().length, 0);
});
