import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { profile } from "./fixtures/fakeTailscale";
import { harness, offerFor } from "./fixtures/tailscaleHarness";

// S6c 5: Tailscale installed but not connected says so, whatever the account list looks like.

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("S6c 5: a signed-out Mac (no profile, BackendState NeedsLogin) is not_connected, not more than one account; connecting makes it available", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})] });
  const profiles = h.api.profiles.splice(0);
  h.api.status.BackendState = "NeedsLogin";
  const signedOut = await h.forwarding.read();
  assert.equal(signedOut.available, false);
  assert.equal(signedOut.reason, "not_connected");
  assert.ok(signedOut.commands.serve);
  // Two accounts while Stopped: the status line still says to connect.
  h.api.profiles.push(...profiles, profile("b", {}));
  h.api.status.BackendState = "Stopped";
  assert.equal((await h.forwarding.read()).reason, "not_connected");
  h.api.profiles.pop();
  h.api.status.BackendState = "Running";
  assert.equal((await h.forwarding.read()).available, true);
  assert.equal(h.api.posts().length, 0, "reading never writes");
});

test("Hammer S6c 4: an accepted Turn on followed by an account switch to B with Tailscale Stopped is still account_changed (the D10 per-account warning)", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})] });
  const offer = offerFor(await h.forwarding.read(), "turn_on");
  let switched = false;
  h.api.before = (request) => {
    // The readback after the accepted POST: account B appears, is current, and Tailscale is Stopped.
    if (!switched && h.api.posts().length === 1 && request.method === "GET") {
      switched = true;
      h.api.profiles.push(profile("b", {}));
      h.api.current = "b";
      h.api.status.BackendState = "Stopped";
    }
  };
  const result = await h.forwarding.act(offer);
  assert.equal(h.api.posts().length, 1);
  assert.equal(result.kind, "account_changed");
  // Hammer S6c-2 5: the view returned with it says what a read of the same state says.
  assert.equal(result.view.available, false);
  assert.equal(result.view.reason, "not_connected");
  assert.equal((await h.forwarding.read()).reason, "not_connected");
  assert.equal(h.api.posts().length, 1);
});

test("Hammer S6c-2 5: a POST with no answer, then account B with Tailscale Stopped: unknown_applied, and the view says not connected", async () => {
  const h = await harness(cleanups, { profiles: [profile("a", {})], probe: async () => "refused", requestDeadlineMs: 300 });
  const offer = offerFor(await h.forwarding.read(), "turn_on");
  h.api.holdPosts = true;
  let switched = false;
  h.api.before = (request) => {
    if (!switched && h.api.posts().length === 1 && request.method === "GET") {
      switched = true;
      h.api.profiles.push(profile("b", {}));
      h.api.current = "b";
      h.api.status.BackendState = "Stopped";
    }
  };
  const result = await h.forwarding.act(offer);
  assert.equal(h.api.posts().length, 1);
  assert.equal(result.kind, "unknown_applied");
  assert.equal(result.view.available, false);
  assert.equal(result.view.reason, "not_connected");
});
