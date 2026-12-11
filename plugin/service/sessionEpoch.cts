const { readFileSync } = require("fs");

// The session epoch a running viewer checks every token against (design §4.4). It is read from the
// settings file's `.epoch` by content, so a change saved by another process (the plugin or the
// standalone panel) reaches this viewer within EPOCH_READ_INTERVAL_MS. A viewer never writes it:
// a missing value is created by the next server start or settings write, under the settings lock.

type EpochState =
  | { status: "ok"; value: string }
  /** No `.epoch` file: every token is refused, and nobody can sign in, until one is written. */
  | { status: "missing" }
  /** The file can't be read, or doesn't hold one value: refused the same way. */
  | { status: "unreadable" };

const EPOCH_READ_INTERVAL_MS = 2000;
/** 16 random bytes in base64url (settingsLock.cts newEpoch). */
const EPOCH_PATTERN = /^[A-Za-z0-9_-]{22}$/;
/** For a viewer given no settings file (tests, embedding): one fixed value for its whole life, on
 * direct routes only. The viewer refuses external sessions without a file (viewerServer.cts). */
const UNFILED_EPOCH = "unfiled";

function readEpochFile(file: string): EpochState {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { status: "missing" } : { status: "unreadable" };
  }
  const value = text.trim();
  return EPOCH_PATTERN.test(value) ? { status: "ok", value } : { status: "unreadable" };
}

/**
 * The epoch as this viewer sees it: read again at most every EPOCH_READ_INTERVAL_MS, and at once
 * after `refresh()` (the plugin calls it when it has just written a new value itself).
 */
function createSessionEpochReader({ file = "", now = Date.now }: { file?: string; now?: () => number } = {}) {
  let cached: { at: number; state: EpochState } | null = null;
  return {
    current(): EpochState {
      if (!file) return { status: "ok", value: UNFILED_EPOCH };
      const time = now();
      if (!cached || time - cached.at >= EPOCH_READ_INTERVAL_MS || time < cached.at) cached = { at: time, state: readEpochFile(file) };
      return cached.state;
    },
    refresh() {
      cached = null;
    },
  };
}

module.exports = { EPOCH_READ_INTERVAL_MS, createSessionEpochReader };

export type { EpochState };
