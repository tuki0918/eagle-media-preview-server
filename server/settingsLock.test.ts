import { fork, type ChildProcess } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "vitest";

// The settings lock and epoch file. Writers in other processes are real
// child processes using the real store (server/fixtures/settingsWriter.cjs); nothing is mocked.
// Written to run on Windows too (share-mode lock); it has only been run on macOS so far.

const require = createRequire(import.meta.url);
const RUNTIME = resolve("dist/.generated/plugin-service/runtime.cjs");
const { createServerManager, createSettingsStore, hashPassword } = require(RUNTIME);
const { LOCK_WAIT_MS, settingsLockSupported } = require("../dist/.generated/plugin-service/settingsLock.cjs");
const WRITER = resolve("server/fixtures/settingsWriter.cjs");
const BUSY = /Settings are being saved by another window\. Try again\./;

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

interface Writer {
  child: ChildProcess;
  request(message: Record<string, unknown>): Promise<{ ok: boolean; error?: string; settings?: Record<string, unknown>; revision?: string }>;
  paused(): Promise<string>;
  resume(): void;
}

async function writer(filePath: string): Promise<Writer> {
  const child = fork(WRITER, [RUNTIME, filePath], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  children.push(child);
  let next = 0;
  const pending = new Map<number, (body: never) => void>();
  const pauses: Array<(stage: string) => void> = [];
  const pausedStages: string[] = [];
  child.on("message", (message: { id?: number; type?: string; stage?: string }) => {
    if (message.type === "paused") {
      const waiter = pauses.shift();
      if (waiter) waiter(message.stage!);
      else pausedStages.push(message.stage!);
    } else if (message.id !== undefined) {
      pending.get(message.id)?.(message as never);
      pending.delete(message.id);
    }
  });
  await new Promise<void>((resolveReady) => child.once("message", () => resolveReady()));
  return {
    child,
    request(message) {
      const id = (next += 1);
      return new Promise((resolveReply) => {
        pending.set(id, resolveReply as never);
        child.send({ id, ...message });
      });
    },
    paused() {
      const stage = pausedStages.shift();
      return stage ? Promise.resolve(stage) : new Promise((resolvePause) => pauses.push(resolvePause));
    },
    resume() {
      child.send({ type: "continue" });
    },
  };
}

async function settingsDir() {
  return mkdtemp(join(tmpdir(), "emps-lock-"));
}

async function seed(filePath: string, settings: Record<string, unknown> = {}) {
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "s".repeat(43), port: 41532, ...settings }, null, 2));
}

// Windows creates a file symlink only as an administrator or with Developer Mode on; without
// that privilege (EPERM) the test is skipped. Anywhere else a failure fails the test.
async function fileSymlink(context: TestContext, target: string, path: string) {
  try {
    await symlink(target, path, "file");
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
      context.skip("Windows refused to create a file symlink (EPERM): run as administrator or turn on Developer Mode");
    }
    throw error;
  }
}

const onDisk = async (filePath: string) => JSON.parse(await readFile(filePath, "utf8"));
const lockTest = test.skipIf(!settingsLockSupported);

lockTest("two processes saving different fields at once both keep their change; a stale panel form fails", async () => {
  const filePath = join(await settingsDir(), "settings.json");
  await seed(filePath);
  const [first, second] = [await writer(filePath), await writer(filePath)];
  for (let round = 1; round <= 5; round += 1) {
    const results = await Promise.all([
      first.request({ type: "save", input: { sessionDurationDays: round } }),
      second.request({ type: "save", input: { uploadTimeoutMinutes: round * 10 } }),
    ]);
    assert.ok(results.every((result) => result.ok), JSON.stringify(results));
    const saved = await onDisk(filePath);
    assert.equal(saved.sessionDurationDays, round);
    assert.equal(saved.uploadTimeoutMinutes, round * 10);
  }
  // The panel's save carries the revision its form was read at.
  const { revision } = await second.request({ type: "read" });
  assert.ok((await first.request({ type: "save", input: { autoStart: true } })).ok);
  const stale = await second.request({ type: "update", revision, input: { sessionDurationDays: 30 } });
  assert.equal(stale.ok, false);
  assert.match(stale.error!, /Settings changed/);
  assert.equal((await onDisk(filePath)).sessionDurationDays, 5);
});

lockTest("a stale plugin snapshot doesn't undo a port change saved by the panel", async () => {
  const filePath = join(await settingsDir(), "settings.json");
  await seed(filePath, { port: 41532 });
  const plugin = createSettingsStore({ filePath });
  const before = await plugin.load();
  assert.equal(before.port, 41532);
  const panel = await writer(filePath);
  const { revision } = await panel.request({ type: "read" });
  assert.ok((await panel.request({ type: "update", revision, input: { port: 41600 } })).ok);
  // The plugin still holds the old settings, and saves only what it changed.
  const saved = await plugin.save({ autoStart: true });
  assert.equal(saved.port, 41600);
  assert.equal((await onDisk(filePath)).port, 41600);
  assert.equal((await onDisk(filePath)).autoStart, true);
});

for (const stage of ["before-rename", "after-rename"]) {
  lockTest(`a holder paused ${stage.replace("-", " ")} makes the other process wait, then fail after ${LOCK_WAIT_MS / 1000} s; nothing is lost`, async () => {
    const filePath = join(await settingsDir(), "settings.json");
    await seed(filePath);
    const holder = await writer(filePath);
    const held = holder.request({ type: "save", pause: stage, input: { sessionDurationDays: 9 } });
    assert.equal(await holder.paused(), stage);
    const other = createSettingsStore({ filePath });
    const started = Date.now();
    await assert.rejects(() => other.save({ uploadTimeoutMinutes: 15 }), BUSY);
    const waited = Date.now() - started;
    assert.ok(waited >= LOCK_WAIT_MS - 100 && waited < LOCK_WAIT_MS + 1500, `waited ${waited} ms`);
    holder.resume();
    assert.ok((await held).ok);
    await other.save({ uploadTimeoutMinutes: 15 });
    const saved = await onDisk(filePath);
    assert.equal(saved.sessionDurationDays, 9);
    assert.equal(saved.uploadTimeoutMinutes, 15);
  });
}

lockTest("a holder killed while holding the lock releases it at once; the file holds the last completed save", async () => {
  const filePath = join(await settingsDir(), "settings.json");
  await seed(filePath);
  const holder = await writer(filePath);
  assert.ok((await holder.request({ type: "save", input: { sessionDurationDays: 4 } })).ok);
  void holder.request({ type: "save", pause: "before-rename", input: { sessionDurationDays: 8 } });
  await holder.paused();
  const exited = new Promise((resolveExit) => holder.child.once("exit", resolveExit));
  holder.child.kill("SIGKILL");
  await exited;
  const other = createSettingsStore({ filePath });
  const started = Date.now();
  await other.save({ uploadTimeoutMinutes: 20 });
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  const saved = await onDisk(filePath);
  assert.equal(saved.sessionDurationDays, 4);
  assert.equal(saved.uploadTimeoutMinutes, 20);
});

lockTest("first creation and migration by two processes at once leave one valid file", async () => {
  for (const legacy of [false, true]) {
    const filePath = join(await settingsDir(), "settings.json");
    if (legacy) await writeFile(filePath, JSON.stringify({ settingsVersion: 1, passwordHash: hashPassword("x"), basicAuthUser: "eagle", authEnabled: true }));
    const [first, second] = [await writer(filePath), await writer(filePath)];
    const [a, b] = await Promise.all([first.request({ type: "load" }), second.request({ type: "load" })]);
    assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
    // Both read what one of them wrote: the same new session secret.
    assert.equal(a.settings!.sessionSecret, b.settings!.sessionSecret);
    const saved = await onDisk(filePath);
    assert.equal(saved.settingsVersion, 2);
    assert.equal(saved.sessionSecret, a.settings!.sessionSecret);
    if (legacy) assert.equal(saved.authUsers[0].username, "eagle");
    const names = (await readdir(join(filePath, ".."))).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(names, []);
  }
});

// A save through `viaPath` waits for a holder of the real file's lock, then writes through to the real file.
async function savesThroughLink(filePath: string, viaPath: string) {
  const holder = await writer(filePath);
  const held = holder.request({ type: "save", pause: "before-rename", input: { sessionDurationDays: 2 } });
  await holder.paused();
  await assert.rejects(() => createSettingsStore({ filePath: viaPath }).save({ autoStart: true }), BUSY, viaPath);
  holder.resume();
  assert.ok((await held).ok);
  await createSettingsStore({ filePath: viaPath }).save({ uploadTimeoutMinutes: 25 });
  assert.equal((await onDisk(filePath)).uploadTimeoutMinutes, 25);
  assert.deepEqual((await readdir(join(filePath, ".."))).filter((name) => name.endsWith(".lock")), ["settings.json.lock"]);
}

async function realSettings() {
  const dir = await settingsDir();
  const realDir = join(dir, "real");
  await mkdir(realDir);
  const filePath = join(realDir, "settings.json");
  await seed(filePath);
  return { dir, realDir, filePath };
}

lockTest("a symlinked folder (a junction on Windows) shares the file's lock", async () => {
  const { dir, realDir, filePath } = await realSettings();
  await symlink(realDir, join(dir, "linked"), process.platform === "win32" ? "junction" : "dir");
  await savesThroughLink(filePath, join(dir, "linked", "settings.json"));
  assert.deepEqual((await readdir(dir)).sort(), ["linked", "real"]);
});

lockTest("a symlink to the file shares the file's lock, and stays a link when saved through", async (context) => {
  const { dir, filePath } = await realSettings();
  await fileSymlink(context, filePath, join(dir, "settings-link.json"));
  await savesThroughLink(filePath, join(dir, "settings-link.json"));
  assert.ok((await stat(join(dir, "settings-link.json"))).isFile());
  assert.ok((await lstat(join(dir, "settings-link.json"))).isSymbolicLink());
  assert.deepEqual((await readdir(dir)).sort(), ["real", "settings-link.json"]);
});

lockTest("two settings files in one folder have their own lock and epoch; one never waits for the other", async () => {
  const dir = await settingsDir();
  const [a, b] = [join(dir, "a.json"), join(dir, "b.json")];
  await seed(a);
  await seed(b);
  const holder = await writer(a);
  const held = holder.request({ type: "save", pause: "before-rename", input: { autoStart: true } });
  await holder.paused();
  const started = Date.now();
  await createSettingsStore({ filePath: b }).save({ autoStart: true });
  assert.ok(Date.now() - started < 1000);
  holder.resume();
  assert.ok((await held).ok);
  const names = (await readdir(dir)).sort();
  for (const name of ["a.json.epoch", "a.json.lock", "b.json.epoch", "b.json.lock"]) assert.ok(names.includes(name), names.join(", "));
  assert.notEqual(await readFile(join(dir, "a.json.epoch"), "utf8"), await readFile(join(dir, "b.json.epoch"), "utf8"));
});

lockTest("a lock that can't be opened for another reason fails the save and changes nothing", async () => {
  const filePath = join(await settingsDir(), "settings.json");
  await seed(filePath, { sessionDurationDays: 3 });
  const before = await readFile(filePath, "utf8");
  // A folder where the lock file goes: the save fails with something other than "busy" (macOS refuses
  // the folder at open; Windows can open it, and the lock then rejects it as not a regular file).
  await mkdir(`${filePath}.lock`);
  await assert.rejects(() => createSettingsStore({ filePath }).save({ sessionDurationDays: 5 }), (error: NodeJS.ErrnoException) => !BUSY.test(error.message) && Boolean(error.code));
  assert.equal(await readFile(filePath, "utf8"), before);
});

test("epoch: created once, replaced only when the Tailscale address changes, untouched by hand edits", async () => {
  const filePath = join(await settingsDir(), "settings.json");
  const epochPath = `${filePath}.epoch`;
  const store = createSettingsStore({ filePath });
  await store.load();
  const created = await readFile(epochPath, "utf8");
  assert.match(created, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(await store.ensureEpoch(), created);
  await store.save({ sessionDurationDays: 3 });
  assert.equal(await readFile(epochPath, "utf8"), created);
  await store.save({ externalUrl: "https://mac.tail1234.ts.net" });
  const rotated = await readFile(epochPath, "utf8");
  assert.notEqual(rotated, created);
  await store.save({ externalUrl: "" });
  const cleared = await readFile(epochPath, "utf8");
  assert.ok(![created, rotated].includes(cleared));
  // A hand edit is read as it is and doesn't touch the epoch.
  const text = JSON.parse(await readFile(filePath, "utf8"));
  await writeFile(filePath, JSON.stringify({ ...text, sessionDurationDays: 11, externalUrl: "https://other.tail1234.ts.net" }));
  const loaded = await createSettingsStore({ filePath }).load();
  assert.equal(loaded.sessionDurationDays, 11);
  assert.equal(loaded.externalUrl, "https://other.tail1234.ts.net");
  assert.equal(await readFile(epochPath, "utf8"), cleared);
  // A missing epoch is created again by the next start or write, with a new value.
  const { rm } = await import("node:fs/promises");
  await rm(epochPath);
  const fresh = await createSettingsStore({ filePath }).ensureEpoch();
  assert.ok(![created, rotated, cleared].includes(fresh));
});

function pluginManager(filePath: string) {
  return createServerManager({
    accessLog: { load: async () => {}, record() {}, flush: async () => {}, filePath: `${filePath}.log` },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
  });
}

lockTest("a plugin block-list change made while another process holds the lock keeps that process's block", async () => {
  const filePath = join(await settingsDir(), "settings.json");
  await seed(filePath);
  const panel = await writer(filePath);
  const held = panel.request({ type: "update", pause: "before-rename", input: { blockedAddresses: [{ address: "192.168.1.10", addedAt: 1 }] } });
  await panel.paused();
  const manager = pluginManager(filePath);
  const blocking = manager.blockAddress("192.168.1.20");
  await new Promise((resolveWait) => setTimeout(resolveWait, 300));
  panel.resume();
  assert.ok((await held).ok);
  const snapshot = await blocking;
  const both = ["192.168.1.10", "192.168.1.20"];
  assert.deepEqual(snapshot.settings.blockedAddresses.map((entry: { address: string }) => entry.address), both);
  assert.deepEqual((await onDisk(filePath)).blockedAddresses.map((entry: { address: string }) => entry.address), both);
  // Unblocking works from the file too: the other process's block stays.
  await manager.unblockAddress("192.168.1.20");
  assert.deepEqual((await onDisk(filePath)).blockedAddresses.map((entry: { address: string }) => entry.address), ["192.168.1.10"]);
});

lockTest("a plugin form save sends its revision: a change saved by the panel since is never undone", async () => {
  const filePath = join(await settingsDir(), "settings.json");
  await seed(filePath, { port: 41532 });
  const manager = pluginManager(filePath);
  // The form as the plugin shows it, then saved by the Auto start switch with every field.
  const form = await manager.status();
  assert.equal(typeof form.settingsRevision, "string");
  const panel = await writer(filePath);
  const { revision } = await panel.request({ type: "read" });
  assert.ok((await panel.request({ type: "update", revision, input: { port: 41600 } })).ok);
  const payload = { ...form.settings, autoStart: true, revision: form.settingsRevision };
  await assert.rejects(manager.saveSettings(payload), /Settings changed/);
  assert.equal((await onDisk(filePath)).port, 41600);
  assert.equal((await onDisk(filePath)).autoStart, false);
  // Reloaded, the same switch saves on top of the panel's change.
  const reloaded = await manager.status();
  assert.equal(reloaded.settings.port, 41600);
  const saved = await manager.saveSettings({ ...reloaded.settings, autoStart: true, revision: reloaded.settingsRevision });
  assert.equal(saved.settings.port, 41600);
  assert.equal(saved.settings.autoStart, true);
  assert.equal((await onDisk(filePath)).port, 41600);
});

lockTest("a link retargeted while a save waits for the lock doesn't mix two settings files", async (context) => {
  const dir = await settingsDir();
  const [a, b] = [join(dir, "a.json"), join(dir, "b.json")];
  await seed(a, { port: 41600 });
  await seed(b, { port: 41700 });
  const link = join(dir, "settings.json");
  await fileSymlink(context, a, link);
  const holder = await writer(a);
  const held = holder.request({ type: "save", pause: "before-rename", input: { sessionDurationDays: 2 } });
  await holder.paused();
  // Resolved to a.json and waiting for its lock; the link then moves to b.json.
  const saving = createSettingsStore({ filePath: link }).save({ uploadTimeoutMinutes: 25 });
  await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  await unlink(link);
  await symlink(b, link);
  holder.resume();
  assert.ok((await held).ok);
  await saving;
  const [savedA, savedB] = [await onDisk(a), await onDisk(b)];
  // The save is applied to the file it locked, from that file's own content.
  assert.equal(savedA.port, 41600);
  assert.equal(savedA.sessionDurationDays, 2);
  assert.equal(savedA.uploadTimeoutMinutes, 25);
  assert.equal(savedB.port, 41700);
  assert.equal(savedB.uploadTimeoutMinutes, undefined);
});
