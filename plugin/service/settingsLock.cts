const { constants } = require("fs");
const { mkdir, open, realpath, rename, rm } = require("fs").promises;
const { randomBytes } = require("crypto");
const { basename, dirname, join } = require("path");

// One OS lock per settings file, shared by every process that writes it: the plugin, the standalone
// panel and the CLI. The OS releases it when the descriptor closes or the process
// dies, so a crashed writer never leaves it held, and a paused one keeps it until it continues.
//
// - macOS: open(2) with O_EXLOCK (0x20). Node doesn't name the flag but passes it through; a second
//   holder gets EAGAIN with O_NONBLOCK.
// - Windows: libuv's UV_FS_O_EXLOCK (0x10000000) opens with share mode 0; a second open gets EBUSY.
// - Linux (and any other platform): no lock between processes, by choice. Node has no
//   flock, and adding one needs a native dependency. `acquire` returns no handle, so writes are still
//   atomic (temp file + rename) and one at a time within a process, but two processes writing one
//   settings file at once can lose a change, and their epoch and settings writes can interleave.
//   Supported scope there: one writer process per settings file (one standalone server or panel),
//   stated in the README. The cross-process lock tests skip on Linux for this reason.

const LOCK_RETRY_MS = 50;
const LOCK_WAIT_MS = 2000;
const BUSY_CODES = new Set(["EAGAIN", "EWOULDBLOCK", "EBUSY"]);

class SettingsBusyError extends Error {
  constructor() {
    super("Settings are being saved by another window. Try again.");
    this.name = "SettingsBusyError";
  }
}

function exclusiveLockFlag(platform = process.platform): number | null {
  if (platform === "darwin") return 0x20;
  if (platform === "win32") return 0x10000000;
  return null;
}

const settingsLockSupported = exclusiveLockFlag() !== null;

/**
 * The settings file's real path, which names its lock and epoch files. An existing file is resolved
 * itself, so a symlink and its target share one lock; a missing one by its folder.
 */
async function resolveSettingsPath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  const folder = dirname(filePath);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  return join(await realpath(folder), basename(filePath));
}

const lockPathFor = (resolved: string) => `${resolved}.lock`;
const epochPathFor = (resolved: string) => `${resolved}.epoch`;

async function acquire(lockPath: string, waitMs: number) {
  const flag = exclusiveLockFlag();
  // Linux: no cross-process lock (one writer process per settings file; see the top of this file).
  if (flag === null) return null;
  const flags = constants.O_RDWR | constants.O_CREAT | (constants.O_NONBLOCK ?? 0) | flag;
  const deadline = Date.now() + waitMs;
  for (;;) {
    let handle;
    try {
      // Never deleted, so every process locks the same file.
      handle = await open(lockPath, flags, 0o600);
    } catch (error) {
      if (!BUSY_CODES.has((error as NodeJS.ErrnoException)?.code || "")) throw error;
      if (Date.now() >= deadline) throw new SettingsBusyError();
      await new Promise((resolveWait) => setTimeout(resolveWait, LOCK_RETRY_MS));
      continue;
    }
    // macOS refuses a folder at open (EISDIR); Windows can open one without an error (libuv opens
    // with FILE_FLAG_BACKUP_SEMANTICS). The lock must be a regular file, so anything else fails.
    let stats;
    try {
      stats = await handle.stat();
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    if (stats.isFile()) return handle;
    await handle.close().catch(() => {});
    throw Object.assign(new Error(`The settings lock ${lockPath} is not a file.`), { code: stats.isDirectory() ? "EISDIR" : "EINVAL" });
  }
}

/** Runs `task` holding the settings file's lock. `task` gets the resolved settings path. */
async function withSettingsLock<T>(filePath: string, task: (resolved: string) => Promise<T>, { waitMs = LOCK_WAIT_MS } = {}): Promise<T> {
  const resolved = await resolveSettingsPath(filePath);
  const handle = await acquire(lockPathFor(resolved), waitMs);
  try {
    return await task(resolved);
  } finally {
    await handle?.close();
  }
}

/** Replaces `target` with `text`: a new file, flushed to disk, renamed over it. */
async function writeFileAtomic(target: string, text: string, beforeRename?: () => Promise<void>) {
  const temporary = join(dirname(target), `.${basename(target)}-${randomBytes(12).toString("hex")}.tmp`);
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await beforeRename?.();
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** 16 random bytes; a value is never reused, so no write can bring back an old one. */
function newEpoch() {
  return randomBytes(16).toString("base64url");
}

module.exports = {
  LOCK_WAIT_MS,
  SettingsBusyError,
  epochPathFor,
  exclusiveLockFlag,
  lockPathFor,
  newEpoch,
  resolveSettingsPath,
  settingsLockSupported,
  withSettingsLock,
  writeFileAtomic,
};
