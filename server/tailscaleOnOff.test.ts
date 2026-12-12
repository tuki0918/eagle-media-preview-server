import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

// Tailscale on or off is one setting next to the saved address. Off keeps the address and ends the
// external sign-ins; on again serves the same address. A file saved before the setting existed is on
// exactly when it has an address. The plugin and the CLI only show the command; nothing runs it.

const require = createRequire(import.meta.url);
const GENERATED = resolve("dist/.generated/plugin-service");
const { createServerManager, createSettingsStore, hashPassword } = require(`${GENERATED}/runtime.cjs`);
const { servedExternalUrl, serveCommandFor, tailscaleOn } = require(`${GENERATED}/externalUrl.cjs`);
const { runStandalone } = require(`${GENERATED}/standalone.cjs`);

const ORIGIN = "https://studio-mac.tail1234.ts.net";
const USERS = [{ username: "admin", role: "admin", passwordHash: hashPassword("pass-1234") }];
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function freePort() {
  const reservation = createServer();
  await new Promise<void>((done) => reservation.listen(0, "127.0.0.1", done));
  const { port } = reservation.address() as { port: number };
  await new Promise<void>((done) => reservation.close(() => done()));
  return port;
}

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), "emps-onoff-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function settingsFile(dir: string, settings: Record<string, unknown>) {
  const filePath = join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "onoff-test-secret-0123456789abcdef", host: "127.0.0.1", port: 41532, authEnabled: true, authUsers: USERS, ...settings }, null, 2));
  return filePath;
}

/** A real manager on the file, with a viewer that records the address it serves. */
async function manager(settings: Record<string, unknown>) {
  const dir = await workspace();
  const filePath = await settingsFile(dir, settings);
  const served: string[] = [];
  const real = createServerManager({
    settingsStore: createSettingsStore({ filePath }),
    lanAddressProvider: () => [],
    viewerServerFactory: (options: { externalUrl: string; host: string; port: number }) => {
      served.push(options.externalUrl);
      let state = "stopped";
      return { start: async () => { state = "running"; }, stop: async () => { state = "stopped"; }, status: () => ({ state, host: options.host, port: options.port }) };
    },
  });
  cleanups.push(() => real.stop().catch(() => {}));
  const stored = async () => JSON.parse(await readFile(filePath, "utf8"));
  const epoch = () => readFile(`${filePath}.epoch`, "utf8").catch(() => "none");
  return { real, served, stored, epoch };
}

test("on is the saved setting; without one, on exactly when an address is saved; the served address is the saved one only while on", () => {
  assert.equal(tailscaleOn({ externalUrl: ORIGIN }), true);
  assert.equal(tailscaleOn({ externalUrl: "" }), false);
  assert.equal(tailscaleOn({}), false);
  assert.equal(tailscaleOn({ externalUrl: ORIGIN, tailscaleEnabled: false }), false);
  assert.equal(tailscaleOn({ externalUrl: "", tailscaleEnabled: true }), true);
  assert.equal(servedExternalUrl({ externalUrl: ORIGIN }), ORIGIN);
  assert.equal(servedExternalUrl({ externalUrl: ORIGIN, tailscaleEnabled: false }), "");
  assert.equal(servedExternalUrl({ externalUrl: "", tailscaleEnabled: true }), "");
  // The command the guide and the panel show: foreground, Control-C stops it.
  assert.equal(serveCommandFor(ORIGIN, 41532), "tailscale serve --https=443 --set-path=/ http://127.0.0.1:41532");
  assert.equal(serveCommandFor(`${ORIGIN}:8443`, 41600), "tailscale serve --https=8443 --set-path=/ http://127.0.0.1:41600");
  assert.equal(serveCommandFor("https://studio-mac.tail1234.ts.net:99999", 41532), null);
});

test("an old file with an address and no setting reads as on and serves the address", async () => {
  const m = await manager({ externalUrl: ORIGIN });
  const status = await m.real.init();
  assert.equal(status.configuredOrigin, ORIGIN);
  await m.real.start();
  assert.deepEqual(m.served, [ORIGIN]);
  // Nothing rewrites the file to add the setting.
  assert.equal("tailscaleEnabled" in await m.stored(), false);
});

test("off keeps the address in the file, renews the sign-in epoch and restarts the running server without it; on again serves the same address", async () => {
  const m = await manager({ externalUrl: ORIGIN });
  await m.real.init();
  await m.real.start();
  const first = await m.epoch();
  const off = await m.real.saveSettings({ tailscaleEnabled: false });
  assert.deepEqual([(await m.stored()).tailscaleEnabled, (await m.stored()).externalUrl], [false, ORIGIN]);
  assert.notEqual(await m.epoch(), first, "off ends the external sign-ins");
  assert.deepEqual(m.served, [ORIGIN, ""]);
  assert.equal(off.configuredOrigin, "");
  assert.equal(off.settings.externalUrl, ORIGIN, "the panel still shows the address");
  // An address edited while off is saved, not served: no epoch change and no restart.
  const whileOff = await m.epoch();
  const other = "https://studio-mac-2.tail1234.ts.net";
  await m.real.saveSettings({ externalUrl: other });
  assert.equal(await m.epoch(), whileOff);
  assert.deepEqual(m.served, [ORIGIN, ""]);
  // On again: the saved address without a paste, a new epoch, and the server serves it.
  const on = await m.real.saveSettings({ tailscaleEnabled: true });
  assert.deepEqual([(await m.stored()).tailscaleEnabled, (await m.stored()).externalUrl], [true, other]);
  assert.notEqual(await m.epoch(), whileOff);
  assert.deepEqual(m.served, [ORIGIN, "", other]);
  assert.equal(on.configuredOrigin, other);
});

test("on without an address saves the setting and serves nothing", async () => {
  const m = await manager({ externalUrl: "" });
  await m.real.init();
  // The first save writes the epoch a file doesn't have yet; the switch itself writes none.
  await m.real.saveSettings({ autoStart: true });
  const before = await m.epoch();
  await m.real.saveSettings({ tailscaleEnabled: true });
  assert.equal((await m.stored()).tailscaleEnabled, true);
  assert.equal(await m.epoch(), before);
  await m.real.start();
  assert.deepEqual(m.served, [""]);
});

test("a save that gives the address or the switch as undefined keeps them: an explicit off stays off on disk and after a restart, with no new epoch", async () => {
  const m = await manager({ externalUrl: ORIGIN, tailscaleEnabled: false });
  await m.real.init();
  await m.real.saveSettings({ autoStart: true });
  await m.real.start();
  const before = await m.epoch();
  await m.real.saveSettings({ tailscaleEnabled: undefined, externalUrl: undefined });
  const stored = await m.stored();
  assert.deepEqual([stored.tailscaleEnabled, stored.externalUrl], [false, ORIGIN]);
  assert.equal(await m.epoch(), before);
  await m.real.restart();
  assert.deepEqual(m.served, ["", ""]);
});

test("the address check refuses the ports the command can't use: out of range or with leading zeros, as the panel's field does", () => {
  const { normalizeExternalUrl, servePortOf } = require(`${GENERATED}/externalUrl.cjs`);
  for (const port of ["65536", "0", "0443", "99999"]) {
    assert.throws(() => normalizeExternalUrl(`${ORIGIN}:${port}`), /The port must be a number from 1 to 65535, without leading zeros/);
    assert.equal(servePortOf(`${ORIGIN}:${port}`), null);
  }
  assert.equal(servePortOf(ORIGIN), 443);
  assert.equal(servePortOf(`${ORIGIN}:8443`), 8443);
  assert.equal(servePortOf(`${ORIGIN}:65535`), 65535);
});

test("the settings store refuses a write that leaves Tailscale on with a Public Network bind, from any path; a file edited by hand to both loads, takes unrelated saves and repairs", async () => {
  const MESSAGE = /Tailscale and Public Network can't be on together\. Turn one of them off with its switch/;
  for (const host of ["0.0.0.0", "::", "192.168.1.20"]) {
    for (const externalUrl of ["", ORIGIN]) {
      const m = await manager({ externalUrl, tailscaleEnabled: false });
      await m.real.init();
      const before = await m.stored();
      await assert.rejects(m.real.saveSettings({ host, tailscaleEnabled: true }), MESSAGE, `${host} ${externalUrl}`);
      const on = await manager({ externalUrl, tailscaleEnabled: true });
      await on.real.init();
      await assert.rejects(on.real.saveSettings({ host }), MESSAGE, `${host} ${externalUrl}`);
      assert.deepEqual(await m.stored(), before);
    }
  }
  // A file saved before the switch existed, on a Public Network bind: saving an address would turn
  // Tailscale on with it, so it is refused; the same address saved with the switch off is not.
  const old = await manager({ externalUrl: "", host: "0.0.0.0" });
  await old.real.init();
  await assert.rejects(old.real.saveSettings({ externalUrl: ORIGIN }), MESSAGE);
  await old.real.saveSettings({ externalUrl: ORIGIN, tailscaleEnabled: false });
  assert.deepEqual([(await old.stored()).externalUrl, (await old.stored()).host], [ORIGIN, "0.0.0.0"]);
  // Edited by hand to both.
  const both = await manager({ externalUrl: ORIGIN, tailscaleEnabled: true, host: "0.0.0.0" });
  assert.equal((await both.real.init()).settings.host, "0.0.0.0");
  await both.real.saveSettings({ autoStart: true });
  assert.deepEqual([(await both.stored()).tailscaleEnabled, (await both.stored()).host, (await both.stored()).autoStart], [true, "0.0.0.0", true]);
  assert.equal((await both.real.start()).startBlock?.code, "remote_and_lan");
  await assert.rejects(both.real.saveSettings({ host: "::" }), MESSAGE);
  await both.real.saveSettings({ tailscaleEnabled: false });
  assert.deepEqual([(await both.stored()).tailscaleEnabled, (await both.stored()).host], [false, "0.0.0.0"]);
});

test("the CLI shows the command for a server with an address, foreground with Control-C to stop it, and runs nothing; without one it shows none", async () => {
  for (const [label, external, command] of [["no address", [], false], ["--external-url", ["--external-url", ORIGIN], true]] as const) {
    const dir = await workspace();
    const library = join(dir, "Photos.library");
    await mkdir(join(library, "images"), { recursive: true });
    await writeFile(join(library, "metadata.json"), JSON.stringify({ folders: [], smartFolders: [], tagsGroups: [], applicationVersion: "4.0.0" }));
    await writeFile(join(library, "mtime.json"), JSON.stringify({ all: 0 }));
    const settingsPath = await settingsFile(dir, {});
    const port = await freePort();
    const lines: string[] = [];
    const running = await runStandalone(["--settings", settingsPath, "--library", library, "--port", String(port), ...external, "--access-log", join(dir, "log.jsonl")], { log: (line: string) => lines.push(line), lanAddresses: [] });
    try {
      const output = lines.join("\n");
      if (command) {
        assert.equal(running.servers[0].url, ORIGIN);
        assert.match(output, /Server 1 through Tailscale: run this in a Terminal window and keep the window open while devices connect\./);
        assert.ok(output.includes(`    tailscale serve --https=443 --set-path=/ http://127.0.0.1:${port}`), output);
        assert.match(output, /Press Control-C in that window to stop it\./);
        assert.doesNotMatch(output, /--bg/);
      } else {
        assert.match(running.servers[0].url, /^http:\/\/localhost:\d+$/, label);
        assert.doesNotMatch(output, /tailscale serve/, label);
      }
    } finally {
      await running.stop();
    }
  }
});

test("the plugin service never starts a process or reads Tailscale: no child_process, exec, spawn, LocalAPI or fixed binary path", async () => {
  const dir = resolve("plugin/service");
  const sources = (await readdir(dir)).filter((name) => /\.(cts|ts)$/.test(name) && !/\.test\./.test(name));
  assert.ok(sources.length > 10, sources.join(","));
  for (const name of sources) {
    const text = await readFile(join(dir, name), "utf8");
    assert.doesNotMatch(text, /child_process/, `${name} imports child_process`);
    assert.doesNotMatch(text, /\b(execFile|execSync|spawn|spawnSync|fork)\s*\(/, `${name} starts a process`);
    assert.doesNotMatch(text, /LocalAPI|localapi|tailscaled\.sock|\/usr\/bin|\/Applications\/Tailscale/i, `${name} reads Tailscale`);
  }
});
