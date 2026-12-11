const { randomBytes, timingSafeEqual } = require("crypto");

// The viewer's side of the connection check (design §8.2, review 5 finding 4). One challenge at a
// time, held in this viewer's memory only. It is accepted once, on the external route, within its
// lifetime; a new check, a stop, a settings change or a viewer swap discards it. Success needs both
// the TLS 204 and this record, so another server's 204 never counts.

const CONNECTION_CHECK_PATH = "/api/connection-check";
const CONNECTION_CHECK_HEADER = "x-emps-check";
const CHALLENGE_LIFETIME_MS = 15_000;

interface Pending {
  challenge: Buffer;
  expiresAt: number;
  accepted: boolean;
  discarded: boolean;
}

function createConnectionCheckRegistry({ lifetimeMs = CHALLENGE_LIFETIME_MS, now = Date.now }: { lifetimeMs?: number; now?: () => number } = {}) {
  let pending: Pending | null = null;

  function discard() {
    if (pending) pending.discarded = true;
    pending = null;
  }

  return {
    /** Starts a check; an earlier one still pending is discarded. */
    begin() {
      discard();
      const entry: Pending = { challenge: randomBytes(32), expiresAt: now() + lifetimeMs, accepted: false, discarded: false };
      pending = entry;
      return {
        challenge: entry.challenge.toString("hex"),
        accepted: () => entry.accepted && !entry.discarded,
        cancel: () => {
          if (pending === entry) discard();
          else entry.discarded = true;
        },
      };
    },
    /** A request's header value: true at most once, for the pending challenge before it expires. */
    accept(value: unknown) {
      const entry = pending;
      if (!entry || entry.accepted || entry.discarded || typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) return false;
      if (now() > entry.expiresAt) {
        discard();
        return false;
      }
      if (!timingSafeEqual(Buffer.from(value, "hex"), entry.challenge)) return false;
      entry.accepted = true;
      return true;
    },
    discard,
  };
}

module.exports = { CHALLENGE_LIFETIME_MS, CONNECTION_CHECK_HEADER, CONNECTION_CHECK_PATH, createConnectionCheckRegistry };
