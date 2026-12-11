import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "vitest";

// A model-based test of the plugin manager's operations (design §4.4, §4.6): random interleavings
// of every entry point that starts, stops or changes the listener, or writes the settings, with
// pauses at the await points inside them. The invariants are checked after every step:
// - once a Stop returns, no listener is open;
// - at most one listener is ever open;
// - when everything has settled, the server runs exactly when the last lifecycle call says so, and
//   a running listener has the block list and settings last committed through the manager;
// - a library change reported by Eagle reaches every viewer that is open or starting at once, even
//   while other operations hold the queue, and no listener opens on a library it hasn't heard of;
// - the public reads (status, libraries) answer during all of this, including on a first run with
//   no settings file yet.
// Each seed is reproducible: a failure names it.

const require = createRequire(import.meta.url);
const { createServerManager, createSettingsStore } = require("../dist/.generated/plugin-service/runtime.cjs");
const { settingsLockSupported } = require("../dist/.generated/plugin-service/settingsLock.cjs");

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Op = "init" | "start" | "stop" | "restart" | "save" | "block" | "unblock" | "libraryChanged" | "external" | "status" | "libraries";
const OPS: Op[] = ["start", "stop", "restart", "save", "block", "unblock", "libraryChanged", "external", "status", "libraries"];
const ADDRESSES = ["192.168.1.10", "192.168.1.11", "10.0.0.5"];

interface FakeViewer {
  id: number;
  open: boolean;
  blocked: string[];
  sessionMaxAgeSeconds: number;
  // The library generation this viewer last heard of. A viewer can answer requests from when it is
  // built until its stop() has finished draining the requests it admitted.
  seen: number;
  stopping: boolean;
  drained: boolean;
}

async function runSeed(seed: number) {
  const next = random(seed);
  const pause = () => new Promise((resolve) => setTimeout(resolve, Math.floor(next() * 4)));
  const dir = await mkdtemp(join(tmpdir(), "emps-model-"));
  const filePath = join(dir, "settings.json");
  const autoStart = next() < 0.5;
  // Some runs are a first run: no settings file until a queued operation creates it.
  const firstRun = next() < 0.25;
  if (!firstRun) await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "s".repeat(43), port: 41999, host: "127.0.0.1", autoStart, sessionDurationDays: 7 }));
  const viewers: FakeViewer[] = [];
  // Eagle's library generation: each switch it reports makes everything known about the old one stale.
  let generation = 0;
  let libraryEventsWithViewer = 0;
  let libraryEventsWhileDraining = 0;
  const violations: string[] = [];
  const openCount = () => viewers.filter((viewer) => viewer.open).length;
  const committedBlocks = () => JSON.stringify((existsSync(filePath) ? JSON.parse(readFileSync(filePath, "utf8")).blockedAddresses || [] : []).map((entry: { address: string }) => entry.address).sort());
  // Every open listener has the block list committed in the file (only the manager writes it here).
  const checkBlocks = (when: string) => {
    for (const viewer of viewers.filter((candidate) => candidate.open)) {
      if (JSON.stringify([...viewer.blocked].sort()) !== committedBlocks()) violations.push(`${when}: viewer ${viewer.id} blocks [${viewer.blocked}], committed ${committedBlocks()}`);
    }
  };
  const manager = createServerManager({
    accessLog: { load: pause, record() {}, flush: pause, filePath: join(dir, "log.jsonl") },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
    viewerServerFactory(options: { blockedAddresses: Array<{ address: string }>; sessionMaxAgeSeconds: number }) {
      // A viewer built now reads the library open now.
      const viewer: FakeViewer = { id: viewers.length + 1, open: false, blocked: options.blockedAddresses.map((entry) => entry.address), sessionMaxAgeSeconds: options.sessionMaxAgeSeconds, seen: generation, stopping: false, drained: false };
      viewers.push(viewer);
      return {
        async start() {
          // A start takes a while before it listens: the window where other calls can land.
          await pause();
          await pause();
          viewer.open = true;
          if (openCount() > 1) violations.push(`two listeners open after viewer ${viewer.id} started`);
          if (viewer.seen !== generation) violations.push(`viewer ${viewer.id} opened on library generation ${viewer.seen}, Eagle is on ${generation}`);
          checkBlocks("listener opened");
          await pause();
        },
        async stop() {
          viewer.stopping = true;
          await pause();
          // The listener closes; requests already admitted still run until the drain ends.
          viewer.open = false;
          await pause();
          await pause();
          viewer.drained = true;
        },
        setBlockedAddresses(list: Array<{ address: string }>) {
          viewer.blocked = list.map((entry) => entry.address);
        },
        notifyLibraryChanged() { viewer.seen = generation; },
        status: () => ({ state: viewer.open ? "running" : "stopped", host: "127.0.0.1", port: 41999 }),
      };
    },
  });
  const other = createSettingsStore({ filePath });

  const ops: Op[] = next() < 0.6 ? ["init"] : [];
  const count = 6 + Math.floor(next() * 8);
  for (let index = 0; index < count; index += 1) ops.push(OPS[Math.floor(next() * OPS.length)]);
  let expectRunning = false;
  const pending: Array<Promise<unknown>> = [];
  for (const op of ops) {
    let call: Promise<unknown>;
    if (op === "init") {
      call = manager.init();
      if (autoStart && !firstRun) expectRunning = true;
    } else if (op === "start" || op === "restart") {
      call = manager[op]();
      expectRunning = true;
    } else if (op === "stop") {
      call = manager.stop().then(() => {
        if (openCount() !== 0) violations.push(`a listener was open when Stop returned (ops ${ops.join(",")})`);
      });
      expectRunning = false;
    } else if (op === "save") {
      call = manager.saveSettings({ sessionDurationDays: 1 + Math.floor(next() * 30) });
    } else if (op === "block") {
      call = manager.blockAddress(ADDRESSES[Math.floor(next() * ADDRESSES.length)]).then(() => checkBlocks("block returned"));
    } else if (op === "unblock") {
      call = manager.unblockAddress(ADDRESSES[Math.floor(next() * ADDRESSES.length)]).then(() => checkBlocks("unblock returned"));
    } else if (op === "libraryChanged") {
      // Eagle reports a switch from its own event loop turn, as a host event does, at a random
      // moment: before a start, while one is starting, while it runs, or while a save holds the queue.
      const delay = Math.floor(next() * 80);
      call = new Promise((resolve, reject) => setTimeout(() => {
        generation += 1;
        const logged = manager.libraryChanged(`/library-${generation}`);
        // Every viewer that can still answer (starting, open, or draining after Stop) has dropped the
        // old library before the call returns.
        const answering = viewers.filter((candidate) => !candidate.drained);
        for (const viewer of answering) {
          const phase = viewer.stopping ? "draining" : viewer.open ? "open" : "starting";
          if (viewer.seen !== generation) violations.push(`viewer ${viewer.id} (${phase}) still on library generation ${viewer.seen} after Eagle reported ${generation}`);
        }
        if (answering.length) libraryEventsWithViewer += 1;
        if (answering.some((viewer) => viewer.stopping)) libraryEventsWhileDraining += 1;
        logged.then(resolve, reject);
      }, delay));
    } else if (op === "status") {
      call = manager.status();
    } else if (op === "libraries") {
      call = manager.libraries({ current: null, userDataPath: dir });
    } else {
      // Another window changes a setting the plugin applies only on its next start. Without the
      // settings lock between stores (Linux, owner decision 15), a write that finds the file changed
      // under it is refused rather than losing the other change; that refusal is the expected outcome.
      call = other.update(() => ({ trustForwardedFor: next() < 0.5 }), async () => null).catch((error: Error) => {
        if (!settingsLockSupported && /Settings changed on disk/.test(error.message)) return null;
        throw error;
      });
    }
    pending.push(call.catch((error: Error) => violations.push(`${op} failed: ${error.message}`)));
    if (next() < 0.5) await pause();
  }
  await Promise.all(pending);

  const label = `seed ${seed} [${ops.join(",")}]`;
  const failures = violations.map((violation) => `${label}: ${violation}`);
  const open = viewers.filter((viewer) => viewer.open);
  if (open.length !== (expectRunning ? 1 : 0)) failures.push(`${label}: ${open.length} listener(s) open, expected ${expectRunning ? 1 : 0}`);
  if (open.length === 1) {
    const saved = JSON.parse(await readFile(filePath, "utf8"));
    const committed = saved.blockedAddresses.map((entry: { address: string }) => entry.address).sort();
    if (JSON.stringify([...open[0].blocked].sort()) !== JSON.stringify(committed)) failures.push(`${label}: listener blocks [${open[0].blocked}], committed [${committed}]`);
    if (open[0].sessionMaxAgeSeconds !== saved.sessionDurationDays * 24 * 60 * 60) failures.push(`${label}: listener has an older session length than the committed settings`);
  }
  await manager.stop();
  return { failures, libraryEventsWhileDraining, libraryEventsWithViewer };
}

test("plugin manager: random interleavings of every operation keep the listener invariants", async () => {
  const failures: string[] = [];
  let libraryEventsWithViewer = 0;
  let libraryEventsWhileDraining = 0;
  for (let seed = 1; seed <= 120; seed += 1) {
    const result = await runSeed(seed);
    failures.push(...result.failures);
    libraryEventsWithViewer += result.libraryEventsWithViewer;
    libraryEventsWhileDraining += result.libraryEventsWhileDraining;
  }
  assert.deepEqual(failures, []);
  // The seeds deliver library changes while viewers are starting or open, not only when none exists.
  assert.ok(libraryEventsWithViewer >= 30, `only ${libraryEventsWithViewer} library changes found a viewer`);
  assert.ok(libraryEventsWhileDraining >= 3, `only ${libraryEventsWhileDraining} library changes found a draining viewer`);
}, 120_000);
