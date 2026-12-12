import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import assert from "node:assert/strict";
import { test } from "vitest";

// The Tailscale address (externalUrl), and the start plan and start check for the plugin.

const require = createRequire(import.meta.url);
const { ExternalUrlError, normalizeExternalUrl } = require("../dist/.generated/plugin-service/externalUrl.cjs");
const { StartBlockedError, planServer, startBlock } = require("../dist/.generated/plugin-service/startPlan.cjs");
const { createServerManager, createSettingsStore, hashPassword } = require("../dist/.generated/plugin-service/runtime.cjs");
const { createViewerServer } = require("../dist/.generated/plugin-service/viewerServer.cjs");

const URL_OK = "https://mac.tail1234.ts.net";
const USERS = [{ username: "alice", passwordHash: hashPassword("password"), role: "viewer" }];
const CODES = ["remote_requires_password", "remote_url_invalid", "remote_requires_loopback_bind", "remote_and_lan"] as const;
type Code = typeof CODES[number];

test("externalUrl normalization contract", () => {
  const ok = (input: string) => normalizeExternalUrl(input);
  assert.deepEqual(ok(URL_OK), { origin: URL_OK, authority: { host: "mac.tail1234.ts.net", port: null } });
  assert.deepEqual(ok("HTTPS://Mac.Tail1234.TS.NET./"), { origin: URL_OK, authority: { host: "mac.tail1234.ts.net", port: null } });
  assert.deepEqual(ok(`${URL_OK}:443`), { origin: URL_OK, authority: { host: "mac.tail1234.ts.net", port: null } });
  assert.deepEqual(ok(`  ${URL_OK}  `), { origin: URL_OK, authority: { host: "mac.tail1234.ts.net", port: null } });
  assert.deepEqual(ok(`${URL_OK}:8443/`), { origin: `${URL_OK}:8443`, authority: { host: "mac.tail1234.ts.net", port: 8443 } });
  assert.deepEqual(ok(`  ${URL_OK}  `), { origin: URL_OK, authority: { host: "mac.tail1234.ts.net", port: null } });
  assert.equal(ok("https://bücher.example").authority.host, "xn--bcher-kva.example");
  for (const input of [
    "", "   ", "http://mac.tail1234.ts.net", "mac.tail1234.ts.net", "ftp://mac.ts.net", "https://", "https:///",
    "https://100.64.0.1", "https://[::1]", "https://[fd7a::1]:8443", "https://mac.ts.net.123", "https://0x7f000001",
    `${URL_OK}:0`, `${URL_OK}:65536`, `${URL_OK}:08443`, `${URL_OK}:`, `${URL_OK}:+1`, `${URL_OK}:1:2`,
    "https://user@mac.ts.net", "https://user:pass@mac.ts.net", `${URL_OK}/path`, `${URL_OK}//`, `${URL_OK}/?`, `${URL_OK}?q=1`, `${URL_OK}#f`,
    // Controls at either end are refused too, not trimmed away; only spaces are padding.
    `${URL_OK}\n`, `\t${URL_OK}`, `${URL_OK}\r`, `\u0000${URL_OK}`, `${URL_OK}\u007f`, `${URL_OK}\u000b`,
    // The host as typed: no percent escapes or symbols that IDN conversion would turn into a name.
    "https://mac%2Etail1234.ts.net", "https://mac%2etail1234.ts.net", "https://mac.tail1234.ts.net%00", "https://mac_1.ts.net", "https://mac!.ts.net",
    "https://mac.ts.net\\evil", "https://mac\u0000.ts.net", "https://mac .ts.net", "https://mac\t.ts.net", "https://a..b", "https://-a.b", `https://${"a".repeat(64)}.b`,
  ]) {
    assert.throws(() => normalizeExternalUrl(input), ExternalUrlError, JSON.stringify(input));
  }
});

function codeFor(plan: { externalUrl?: unknown; host?: string; httpsEnabled?: boolean; hasUsers?: boolean }) {
  return startBlock(planServer({ externalUrl: URL_OK, host: "127.0.0.1", httpsEnabled: false, hasUsers: true, ...plan }))?.code ?? null;
}

test("start check: each code, the bind cases, and the precedence between codes", () => {
  assert.equal(codeFor({}), null);
  assert.equal(codeFor({ externalUrl: "" }), null);
  assert.equal(codeFor({ externalUrl: "", host: "0.0.0.0", hasUsers: false }), null);
  assert.equal(codeFor({ hasUsers: false }), "remote_requires_password");
  // Valid or not, an address without sign-in is refused for the password first.
  assert.equal(codeFor({ externalUrl: "http://x", hasUsers: false }), "remote_requires_password");
  assert.equal(codeFor({ externalUrl: "http://x" }), "remote_url_invalid");
  assert.equal(codeFor({ externalUrl: 42 }), "remote_url_invalid");
  for (const host of ["::", "localhost", "::1", "192.168.1.20", "127.0.0.2"]) assert.equal(codeFor({ host }), "remote_requires_loopback_bind", host);
  // Same network is the cause: named so the fix points at it.
  assert.equal(codeFor({ host: "0.0.0.0" }), "remote_and_lan");
  // The removed built-in HTTPS holds the server before any other check.
  assert.equal(codeFor({ httpsEnabled: true }), "legacy_https_unresolved");
  assert.equal(codeFor({ externalUrl: "", httpsEnabled: true, hasUsers: false }), "legacy_https_unresolved");
  const plan = planServer({ externalUrl: URL_OK, host: "127.0.0.1", httpsEnabled: false, hasUsers: true });
  assert.ok(Object.isFrozen(plan));
  for (const code of CODES) assert.ok(startBlock(planServer(blockingPlan(code)))?.fix);
});

test("start check: Tailscale's switch with a Public Network bind is refused before an address is saved, as the settings write reads the pair; the switch with this computer's bind starts a first run", () => {
  const plan = (extra: Record<string, unknown>) => startBlock(planServer({ externalUrl: "", host: "127.0.0.1", httpsEnabled: false, hasUsers: true, ...extra }))?.code ?? null;
  for (const host of ["0.0.0.0", "::", "192.168.1.20"]) {
    assert.equal(plan({ host, tailscaleEnabled: true }), "remote_and_lan", host);
    assert.equal(plan({ host, tailscaleEnabled: true, hasUsers: false }), "remote_and_lan", host);
    assert.equal(plan({ host, tailscaleEnabled: true, externalUrl: URL_OK }), "remote_and_lan", host);
    // Public Network alone, or an address and bind given on the command line (no switch): as before.
    assert.equal(plan({ host }), null, host);
    assert.equal(plan({ host, tailscaleEnabled: false }), null, host);
  }
  assert.equal(plan({ host: "::", externalUrl: URL_OK }), "remote_requires_loopback_bind");
  // First run: the switch on, this computer's bind, no address yet.
  for (const host of ["127.0.0.1", "localhost", "::1"]) assert.equal(plan({ host, tailscaleEnabled: true }), null, host);
  // The built-in HTTPS hold still comes first.
  assert.equal(plan({ host: "0.0.0.0", tailscaleEnabled: true, httpsEnabled: true }), "legacy_https_unresolved");
});

function blockingPlan(code: Code) {
  const plan = { externalUrl: URL_OK, host: "127.0.0.1", httpsEnabled: false, hasUsers: true };
  if (code === "remote_requires_password") return { ...plan, hasUsers: false };
  if (code === "remote_url_invalid") return { ...plan, externalUrl: "http://mac.tail1234.ts.net" };
  if (code === "remote_requires_loopback_bind") return { ...plan, host: "::1" };
  return { ...plan, host: "0.0.0.0" };
}

test("createViewerServer refuses a blocked plan before it is built", () => {
  assert.throws(
    () => createViewerServer({ host: "127.0.0.1", port: 0, externalUrl: URL_OK }),
    (error: unknown) => error instanceof StartBlockedError && (error as { code: string }).code === "remote_requires_password",
  );
  assert.throws(
    () => createViewerServer({ host: "0.0.0.0", port: 0, externalUrl: URL_OK, viewerPassword: "secret" }),
    (error: unknown) => (error as { code?: string }).code === "remote_and_lan",
  );
  // The removed built-in HTTPS is held: no viewer, so nothing listens and no certificate is read.
  assert.throws(
    () => createViewerServer({ host: "127.0.0.1", port: 0, httpsEnabled: true }),
    (error: unknown) => (error as { code?: string }).code === "legacy_https_unresolved",
  );
});

// The plugin's start paths, on a real settings file, with a viewer factory that records what it builds.
async function pluginHarness(settings: Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), "emps-start-"));
  const filePath = join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "s".repeat(43), port: 41999, ...settings }));
  const created: Array<Record<string, unknown>> = [];
  const manager = createServerManager({
    accessLog: { load: async () => {}, record() {}, flush: async () => {}, filePath: join(dir, "log.jsonl") },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
    viewerServerFactory(options: Record<string, unknown>) {
      created.push(options);
      let state = "stopped";
      return {
        async start() { state = "running"; },
        async stop() { state = "stopped"; },
        status: () => ({ state, host: String(options.host), port: Number(options.port) }),
      };
    },
  });
  const edit = async (patch: Record<string, unknown>) => {
    const current = JSON.parse(await readFile(filePath, "utf8"));
    await writeFile(filePath, JSON.stringify({ ...current, ...patch }));
  };
  return { created, edit, filePath, manager };
}

const VALID_REMOTE = { externalUrl: URL_OK, authEnabled: true, authUsers: USERS, host: "127.0.0.1", httpsEnabled: false };

function blockingSettings(code: Code): Record<string, unknown> {
  if (code === "remote_requires_password") return { authEnabled: false };
  if (code === "remote_url_invalid") return { externalUrl: "http://mac.tail1234.ts.net" };
  if (code === "remote_requires_loopback_bind") return { host: "::1" };
  return { host: "0.0.0.0" };
}

function assertBlocked(snapshot: { state: string; startBlock: { code: string } | null }, code: Code) {
  assert.equal(snapshot.state, "blocked", code);
  assert.equal(snapshot.startBlock?.code, code);
}

for (const code of CODES) {
  test(`plugin start paths refuse ${code} from the settings file, and a fixed file starts a new viewer`, async () => {
    const blocking = blockingSettings(code);

    // Manual Start.
    const manual = await pluginHarness({ ...VALID_REMOTE, ...blocking });
    assertBlocked(await manual.manager.start(), code);
    assert.equal(manual.created.length, 0);
    assertBlocked(await manual.manager.status(), code);
    // Fixed by hand: the next start builds a new plan and a new viewer.
    await manual.edit(VALID_REMOTE);
    const fixed = await manual.manager.start();
    assert.equal(fixed.state, "running");
    assert.equal(fixed.startBlock, null);
    assert.equal(manual.created.length, 1);
    assert.equal(manual.created[0].externalUrl, URL_OK);
    await manual.manager.stop();

    // Auto start, from init().
    const auto = await pluginHarness({ ...VALID_REMOTE, ...blocking, autoStart: true });
    assertBlocked(await auto.manager.init(), code);
    assert.equal(auto.created.length, 0);

    // restart(), after the file was edited while running.
    const restart = await pluginHarness(VALID_REMOTE);
    assert.equal((await restart.manager.start()).state, "running");
    await restart.edit(blocking);
    assertBlocked(await restart.manager.restart(), code);
    assert.equal(restart.created.length, 1);

    // A settings save that restarts the running server.
    const save = await pluginHarness(VALID_REMOTE);
    assert.equal((await save.manager.start()).state, "running");
    if (code === "remote_and_lan") {
      // A save never makes both modes on: it is refused, nothing is written and the viewer keeps running.
      const before = await readFile(save.filePath, "utf8");
      await assert.rejects(save.manager.saveSettings(blocking), /Tailscale and Public Network can't be on together\. Turn one of them off with its switch/);
      assert.equal(await readFile(save.filePath, "utf8"), before);
      assert.equal((await save.manager.status()).state, "running");
      assert.equal(save.created.length, 1);
      return;
    }
    assertBlocked(await save.manager.saveSettings(blocking), code);
    assert.equal(save.created.length, 1);
    // The refused settings are saved as they were entered (an invalid address is kept).
    const stored = JSON.parse(await readFile(save.filePath, "utf8"));
    if (code === "remote_url_invalid") assert.equal(stored.externalUrl, "http://mac.tail1234.ts.net");
  });
}

test("the plugin refuses to start a file edited by hand to Tailscale and Public Network both on without an address, at Start and at Auto start; repaired, it starts, and a first run on this computer starts", async () => {
  const { rm } = await import("node:fs/promises");
  const both = { authEnabled: true, authUsers: USERS, externalUrl: "", tailscaleEnabled: true };
  for (const host of ["0.0.0.0", "::", "192.168.1.20"]) {
    const manual = await pluginHarness({ ...both, host });
    try {
      assertBlocked(await manual.manager.start(), "remote_and_lan");
      assert.equal(manual.created.length, 0, host);
      const auto = await pluginHarness({ ...both, host, autoStart: true });
      assertBlocked(await auto.manager.init(), "remote_and_lan");
      assert.equal(auto.created.length, 0, host);
      await rm(join(auto.filePath, ".."), { recursive: true, force: true });
      // Repaired with the Public Network switch's own change: this computer, Tailscale still on.
      await manual.manager.saveSettings({ host: "127.0.0.1" });
      const started = await manual.manager.start();
      assert.equal(started.state, "running", host);
      assert.deepEqual([manual.created.length, manual.created[0].host, manual.created[0].externalUrl], [1, "127.0.0.1", ""]);
      await manual.manager.stop();
    } finally {
      await rm(join(manual.filePath, ".."), { recursive: true, force: true });
    }
  }
  const first = await pluginHarness({ ...both, host: "127.0.0.1" });
  try {
    assert.equal((await first.manager.start()).state, "running");
    await first.manager.stop();
  } finally {
    await rm(join(first.filePath, ".."), { recursive: true, force: true });
  }
});

test("externalUrl is kept as typed, and changing it restarts the server", async () => {
  const harness = await pluginHarness({ authEnabled: true, authUsers: USERS });
  assert.equal((await harness.manager.start()).state, "running");
  const saved = await harness.manager.saveSettings({ externalUrl: `  ${URL_OK}/ ` });
  assert.equal(saved.settings.externalUrl, `  ${URL_OK}/ `);
  assert.equal(saved.state, "running");
  assert.equal(harness.created.length, 2);
  assert.equal(harness.created[1].externalUrl, `  ${URL_OK}/ `);
  await harness.edit({ externalUrl: 123 });
  assert.equal((await harness.manager.restart()).startBlock.code, "remote_url_invalid");
});

test("a start after a failed listen builds a new viewer from the settings checked then", async () => {
  // The port is taken, so the first start fails to listen.
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const port = (blocker.address() as { port: number }).port;
  const dir = await mkdtemp(join(tmpdir(), "emps-retry-"));
  const filePath = join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "s".repeat(43), port, host: "127.0.0.1", authEnabled: false }));
  const manager = createServerManager({
    accessLog: { load: async () => {}, record() {}, flush: async () => {}, touch() {}, activeClients: () => 0, filePath: join(dir, "log.jsonl") },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
  });
  try {
    assert.equal((await manager.start()).state, "error");
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    // Meanwhile password protection and a Tailscale address were saved.
    const current = JSON.parse(await readFile(filePath, "utf8"));
    await writeFile(filePath, JSON.stringify({ ...current, ...VALID_REMOTE }));
    const started = await manager.start();
    assert.equal(started.state, "running");
    // What listens is what was checked: sign-in is required.
    const auth = await (await fetch(`http://127.0.0.1:${port}/api/auth/status`)).json();
    assert.equal(auth.required, true);
  } finally {
    await manager.stop();
    blocker.close();
  }
});

test("a user row without a password hash doesn't count as password protection in the plugin's start check", async () => {
  const harness = await pluginHarness({ ...VALID_REMOTE, authUsers: [{ username: "bob", passwordHash: "", role: "viewer" }] });
  const snapshot = await harness.manager.start();
  assertBlocked(snapshot, "remote_requires_password");
  assert.equal(harness.created.length, 0);
});

test("the viewer's own refusal is reported with its code, not as an error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "emps-defensive-"));
  const filePath = join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "s".repeat(43), port: 41999, ...VALID_REMOTE }));
  const manager = createServerManager({
    accessLog: { load: async () => {}, record() {}, flush: async () => {}, filePath: join(dir, "log.jsonl") },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
    // A factory given what the settings check passed, which refuses it anyway.
    viewerServerFactory: (options: Record<string, unknown>) => createViewerServer({ ...options, authUsers: [] }),
  });
  assertBlocked(await manager.start(), "remote_requires_password");
});

test("an address of only control characters is set and invalid, not off; only spaces are padding", () => {
  for (const externalUrl of ["\t", "\n", "  \r", "\u000b", " \u0000 "]) {
    assert.equal(codeFor({ externalUrl }), "remote_url_invalid", JSON.stringify(externalUrl));
    // The password code still comes first.
    assert.equal(codeFor({ externalUrl, hasUsers: false }), "remote_requires_password", JSON.stringify(externalUrl));
  }
  for (const externalUrl of ["", " ", "   ", null, undefined]) assert.equal(codeFor({ externalUrl }), null, JSON.stringify(externalUrl));
});

test("Stop during a start that hasn't listened yet waits for it, and no listener is left open", async () => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const dir = await mkdtemp(join(tmpdir(), "emps-overlap-"));
  const filePath = join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "s".repeat(43), port, host: "127.0.0.1" }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const reachedStart = new Promise<void>((resolve) => { entered = resolve; });
  let created = 0;
  const manager = createServerManager({
    accessLog: { load: async () => {}, record() {}, flush: async () => {}, touch() {}, activeClients: () => 0, filePath: join(dir, "log.jsonl") },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
    // The real viewer, paused just before it opens its listener.
    viewerServerFactory(options: Record<string, unknown>) {
      created += 1;
      const real = createViewerServer(options);
      return {
        async start() { entered(); await gate; await real.start(); },
        stop: () => real.stop(),
        status: () => real.status(),
      };
    },
  });
  const starting = manager.start();
  await reachedStart;
  const secondStart = manager.start();
  const stopping = manager.stop();
  release();
  assert.equal((await starting).state, "running");
  // The second Start, asked while the first was under way, found it running: one viewer only.
  assert.equal((await secondStart).state, "running");
  assert.equal(created, 1);
  assert.equal((await stopping).state, "stopped");
  // Once Stop has returned, nothing answers on the port.
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/auth/status`));
  assert.equal((await manager.status()).state, "stopped");
});

test("a save that restarts the server waits for a start under way, then restarts on the saved settings", async () => {
  const harness = await pluginHarness(VALID_REMOTE);
  const starting = harness.manager.start();
  const saving = harness.manager.saveSettings({ sessionDurationDays: 3 });
  assert.equal((await starting).state, "running");
  const saved = await saving;
  assert.equal(saved.state, "running");
  // Started, then restarted for the new session length: two viewers, the last with the new value.
  assert.equal(harness.created.length, 2);
  assert.equal(harness.created[1].sessionMaxAgeSeconds, 3 * 24 * 60 * 60);
});

test("Stop called while init() is still reading, before Auto start, leaves no listener", async () => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const dir = await mkdtemp(join(tmpdir(), "emps-init-stop-"));
  const filePath = join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "s".repeat(43), port, host: "127.0.0.1", autoStart: true }));
  let release!: () => void;
  const logRead = new Promise<void>((resolve) => { release = resolve; });
  const manager = createServerManager({
    // The access log is still being read when Stop is called.
    accessLog: { load: () => logRead, record() {}, flush: async () => {}, touch() {}, activeClients: () => 0, filePath: join(dir, "log.jsonl") },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
  });
  const init = manager.init();
  const stopping = manager.stop();
  release();
  assert.equal((await init).state, "running");
  assert.equal((await stopping).state, "stopped");
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/auth/status`));
});

test("a block or unblock saved while a start is held reaches the listener that start opens", async () => {
  for (const unblocking of [false, true]) {
    const harness = await pluginHarness(unblocking ? { blockedAddresses: [{ address: "192.168.1.50", addedAt: 1 }] } : {});
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const live: string[][] = [];
    const manager = createServerManager({
      accessLog: { load: async () => {}, record() {}, flush: async () => {}, filePath: `${harness.filePath}.log` },
      lanAddressProvider: () => [],
      settingsStore: createSettingsStore({ filePath: harness.filePath }),
      viewerServerFactory(options: { blockedAddresses: Array<{ address: string }> }) {
        live.push(options.blockedAddresses.map((entry) => entry.address));
        let state = "stopped";
        return {
          async start() { await gate; state = "running"; },
          async stop() { state = "stopped"; },
          setBlockedAddresses(list: Array<{ address: string }>) { live.push(list.map((entry) => entry.address)); },
          status: () => ({ state, host: "127.0.0.1", port: 41999 }),
        };
      },
    });
    const starting = manager.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const change = unblocking ? manager.unblockAddress("192.168.1.50") : manager.blockAddress("192.168.1.50");
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await starting;
    const saved = await change;
    const committed = saved.settings.blockedAddresses.map((entry: { address: string }) => entry.address);
    assert.deepEqual(committed, unblocking ? [] : ["192.168.1.50"]);
    // What the listener enforces last is what was committed.
    assert.deepEqual(live[live.length - 1], committed, unblocking ? "unblock" : "block");
    await manager.stop();
  }
});

// A fake viewer that counts library-change notifications and can hold its start.
function libraryProbeManager(filePath: string, options: { checkpoints?: Record<string, () => Promise<void>>; startGate?: Promise<void>; stopGate?: Promise<void> } = {}) {
  const viewers: Array<{ notified: number; state: string }> = [];
  let entered!: () => void;
  const startEntered = new Promise<void>((resolve) => { entered = resolve; });
  let enteredStop!: () => void;
  const stopEntered = new Promise<void>((resolve) => { enteredStop = resolve; });
  const manager = createServerManager({
    accessLog: { load: async () => {}, record() {}, flush: async () => {}, filePath: `${filePath}.log` },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath, checkpoints: options.checkpoints }),
    viewerServerFactory() {
      const probe = { notified: 0, state: "stopped" };
      viewers.push(probe);
      return {
        async start() { entered(); await options.startGate; probe.state = "running"; },
        // Held while its admitted requests drain.
        async stop() { enteredStop(); await options.stopGate; probe.state = "stopped"; },
        notifyLibraryChanged() { probe.notified += 1; },
        status: () => ({ state: probe.state, host: "127.0.0.1", port: 41999 }),
      };
    },
  });
  return { manager, startEntered, stopEntered, viewers };
}

test("a library change reaches the running viewer at once, even while a save is held before its write", async () => {
  const harness = await pluginHarness({});
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  let entered!: () => void;
  const reachedWrite = new Promise<void>((resolve) => { entered = resolve; });
  const { manager, viewers } = libraryProbeManager(harness.filePath, {
    checkpoints: { async beforeRename() { if (held) { entered(); await gate; } } },
  });
  await manager.start();
  assert.equal(viewers.length, 1);
  held = true;
  // An Auto start save, which doesn't restart, is held just before its rename.
  const saving = manager.saveSettings({ autoStart: true });
  await reachedWrite;
  const logged = manager.libraryChanged("/tmp/Other.library");
  // The running viewer already dropped the old library, before the save is released.
  assert.equal(viewers[0].notified, 1, "the library change waited for the held save");
  release();
  await saving;
  await logged;
  assert.equal(viewers[0].notified, 1);
  await manager.stop();
});

test("a library change during a start that hasn't listened yet reaches that viewer before it serves", async () => {
  const harness = await pluginHarness({});
  let release!: () => void;
  const startGate = new Promise<void>((resolve) => { release = resolve; });
  const { manager, startEntered, viewers } = libraryProbeManager(harness.filePath, { startGate });
  const starting = manager.start();
  await startEntered;
  const logged = manager.libraryChanged("/tmp/Other.library");
  assert.equal(viewers[0].state, "stopped");
  assert.equal(viewers[0].notified, 1, "the starting viewer was not told of the library change");
  release();
  assert.equal((await starting).state, "running");
  await logged;
  await manager.stop();
});

test("status() and libraries() during init write nothing: the settings file is created in init's turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "emps-read-only-"));
  const filePath = join(dir, "settings.json");
  let release!: () => void;
  const logRead = new Promise<void>((resolve) => { release = resolve; });
  const manager = createServerManager({
    // init() is held at the access-log load, before it reads the settings.
    accessLog: { load: () => logRead, record() {}, flush: async () => {}, touch() {}, activeClients: () => 0, filePath: join(dir, "log.jsonl") },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
  });
  const init = manager.init();
  const status = manager.status();
  const libraries = manager.libraries({ current: null, userDataPath: dir });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const settingsFiles = async () => (await readdir(dir)).filter((name) => name.startsWith("settings.json"));
  assert.deepEqual(await settingsFiles(), [], "a public read created or migrated the settings outside the queue");
  release();
  await init;
  assert.equal((await status).state, "stopped");
  assert.ok(Array.isArray((await libraries).items));
  assert.ok((await settingsFiles()).includes("settings.json"));
  await manager.stop();
});

test("a library change while Stop drains the viewer still reaches it, and none after the drain", async () => {
  const harness = await pluginHarness({});
  let release!: () => void;
  const stopGate = new Promise<void>((resolve) => { release = resolve; });
  const { manager, stopEntered, viewers } = libraryProbeManager(harness.filePath, { stopGate });
  await manager.start();
  const stopping = manager.stop();
  await stopEntered;
  // The listener is closing, but requests it already admitted can still run: they must drop the old library.
  const logged = manager.libraryChanged("/tmp/Other.library");
  assert.equal(viewers[0].notified, 1, "the draining viewer was not told of the library change");
  release();
  assert.equal((await stopping).state, "stopped");
  await logged;
  // Once drained, the viewer is gone: later switches don't reach it.
  await manager.libraryChanged("/tmp/Third.library");
  assert.equal(viewers[0].notified, 1);
});
