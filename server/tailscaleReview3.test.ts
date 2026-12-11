import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { profile, mapping } from "./fixtures/fakeTailscale";
import { harness, offerFor } from "./fixtures/tailscaleHarness";

// S6a code review round 3 (`code-review-s6a-3.md`), the low finding: an error releasing the
// settings lock after the POST was answered keeps the POST's result.

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("review 3: releasing the settings lock fails after an acknowledged POST → the POST's result, not refused; one POST", async () => {
  let server: { port: number; listeningPort: number | null; externalUrl: string } | null = null;
  const h = await harness(cleanups, {
    profiles: [profile("a", {})],
    forwardingOptions: {
      settled: (task: any) => task(async () => ({ ...server! }), async (inner: any) => {
        const decided = await inner({ port: server!.port, externalUrl: server!.externalUrl });
        void decided;
        throw Object.assign(new Error("close failed"), { code: "EIO" });
      }),
    },
  });
  server = h.server;
  const result = await h.forwarding.act(offerFor(await h.forwarding.read(), "turn_on"));
  assert.equal(result.kind, "done");
  assert.deepEqual(h.api.profile().config, mapping(443, h.server.port));
  assert.equal(h.api.posts().length, 1);
});

test("review 3: the lock can't be had before the POST → stale, nothing sent", async () => {
  let server: { port: number; listeningPort: number | null; externalUrl: string } | null = null;
  const h = await harness(cleanups, {
    profiles: [profile("a", {})],
    forwardingOptions: {
      settled: (task: any) => task(async () => ({ ...server! }), async () => { throw new Error("busy"); }),
    },
  });
  server = h.server;
  const result = await h.forwarding.act(offerFor(await h.forwarding.read(), "turn_on"));
  assert.equal(result.kind, "stale");
  assert.equal(h.api.posts().length, 0);
});
