// @vitest-environment jsdom
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, test, vi } from "vitest";
import type { PanelServer, PanelSnapshot } from "../service/standalonePanel.cjs";

// The standalone panel's own component against a real panel server (runStandalone --panel), with real panel requests.

const require = createRequire(import.meta.url);
const GENERATED = resolve("dist/.generated/plugin-service");
const { hashPassword } = require(`${GENERATED}/runtime.cjs`);
const { runStandalone } = require(`${GENERATED}/standalone.cjs`);

const USERS = [{ username: "admin", passwordHash: hashPassword("correct horse"), role: "admin" }];
const TAILSCALE = "https://mac.tail1234.ts.net";
const realFetch = globalThis.fetch;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function freePort() {
  const reservation = createServer();
  await new Promise<void>((done) => reservation.listen(0, "127.0.0.1", done));
  const { port } = reservation.address() as { port: number };
  await new Promise<void>((done) => reservation.close(() => done()));
  return port;
}

async function library(dir: string) {
  const libraryPath = join(dir, "Photos.library");
  const itemDir = join(libraryPath, "images", "A.info");
  await mkdir(itemDir, { recursive: true });
  await writeFile(join(libraryPath, "metadata.json"), JSON.stringify({ folders: [], smartFolders: [], tagsGroups: [], applicationVersion: "4.0.0" }));
  await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ A: 1, all: 1 }));
  await writeFile(join(itemDir, "metadata.json"), JSON.stringify({ id: "A", name: "sunset", ext: "jpg", tags: [], folders: [], modificationTime: 1 }));
  await writeFile(join(itemDir, "sunset.jpg"), "sunset");
  return libraryPath;
}

/**
 * A stopped standalone server with its panel, and the panel's Settings rendered in this document.
 * `between` runs after each panel request is answered (a change on disk between two requests).
 */
async function standalone(settings: Record<string, unknown>, between: (path: string, init?: RequestInit) => Promise<void> = async () => {}) {
  const dir = await mkdtemp(join(tmpdir(), "emps-s6b2-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "index.html"), "<title>Panel</title>");
  await writeFile(join(dir, "app.js"), "");
  const settingsPath = join(dir, "settings.json");
  await writeFile(settingsPath, JSON.stringify({
    settingsVersion: 2,
    sessionSecret: "s6b-review-2-secret-0123456789abcdef",
    host: "127.0.0.1",
    port: await freePort(),
    autoStart: false,
    sharedLibraries: [{ path: await library(dir), name: "Photos" }],
    ...settings,
  }, null, 2));
  const running = await runStandalone(["--panel", "--panel-port", "0"], { log: () => {}, panelAssets: dir, panelStateDir: dir, lanAddresses: [] });
  cleanups.push(() => running.stop());
  const url = new URL(running.panelUrl);
  const requests: string[] = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("Origin", url.origin);
    const response = await realFetch(url.origin + path, { ...init, headers });
    if (init?.method === "POST") requests.push(path);
    await between(path, init);
    return response;
  });
  vi.stubGlobal("confirm", () => true);
  const alerts: string[] = [];
  vi.stubGlobal("alert", (message: string) => { alerts.push(message); });
  sessionStorage.setItem("standalone-panel-token", url.hash.slice(1));
  const { StandaloneSettings } = await import("./StandaloneSettings");
  const container = document.createElement("div");
  document.body.append(container);
  const root: Root = createRoot(container);
  cleanups.push(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const status = async (): Promise<PanelSnapshot> => (await realFetch(`${url.origin}/api/status`, { headers: { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin } })).json();
  const show = async (server: PanelServer) => {
    await act(async () => root.render(<StandaloneSettings server={server} pending={null} onPower={() => {}} onSnapshot={() => {}} />));
  };
  await show((await status()).servers[0]);
  const text = () => container.textContent || "";
  const address = () => container.querySelector<HTMLInputElement>('input[aria-label="HTTPS address"]')!;
  const waitFor = async (check: () => boolean, what: string) => {
    for (let tries = 0; tries < 200; tries += 1) {
      if (check()) return;
      await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    }
    assert.fail(`${what}: ${text()}`);
  };
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const save = async () => {
    await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  };
  const stored = async () => JSON.parse(await readFile(settingsPath, "utf8"));
  await waitFor(() => Boolean(address()) && !address().disabled, "the form loads");
  return { url, requests, settingsPath, status, show, text, address, waitFor, type, save, stored, container, alerts };
}

const builtInHttps = async () => {
  const dir = await mkdtemp(join(tmpdir(), "emps-s6b2-cert-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const httpsCertPath = join(dir, "cert.pem");
  const httpsKeyPath = join(dir, "key.pem");
  await writeFile(httpsCertPath, "not read: the server is stopped");
  await writeFile(httpsKeyPath, "not read: the server is stopped");
  return { httpsEnabled: true, httpsCertPath, httpsKeyPath };
};

test("first run in the standalone panel: run the command, paste and save while stopped, then start; settings lock while running", async () => {
  const p = await standalone({ authEnabled: true, authUsers: USERS });
  // Off until it is turned on: only the field, no command.
  const tailscale = () => p.container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="Tailscale"]')!;
  assert.equal(tailscale().checked, false);
  assert.doesNotMatch(p.text(), /Run this in Terminal/);
  await act(async () => { tailscale().click(); });
  // The switch saves at once; the order the panel gives is one the panel allows: the field is
  // editable while stopped.
  await p.waitFor(() => /Run this in Terminal and keep the window open:/.test(p.text()), "the switch saved");
  assert.equal((await p.stored()).tailscaleEnabled, true);
  assert.match(p.text(), /Paste the https:\/\/….ts.net address it prints above, save, then start the server\./);
  assert.doesNotMatch(p.text(), /Start the server, then run this/);
  await p.type(p.address(), TAILSCALE);
  await p.save();
  await p.waitFor(() => /Settings saved\. They apply when the viewer starts\./.test(p.text()), "the address saves while stopped");
  assert.deepEqual([(await p.stored()).externalUrl, (await p.stored()).tailscaleEnabled], [TAILSCALE, true]);
  assert.deepEqual(p.requests, ["/api/settings/switch", "/api/settings"]);
  // After the address: the keep-open text, no first-run order.
  assert.match(p.text(), /Keep the Terminal window open while your devices connect\./);
  // Start, as the power button does.
  const started = await realFetch(`${p.url.origin}/api/servers/0/start`, { method: "POST", headers: { Authorization: `Bearer ${p.url.hash.slice(1)}`, Origin: p.url.origin } });
  assert.equal(started.status, 200, await started.clone().text());
  const server = (await p.status()).servers[0];
  assert.equal(server.state, "running", server.error);
  assert.equal(server.url, TAILSCALE);
  await p.show(server);
  assert.equal(p.address().disabled, true);
  assert.match(p.text(), /Settings are locked while the server is running\. Stop the server to edit them\./);
});

test("Tailscale off in the standalone panel saves at once, keeps the address and serves this computer only, with the sign-ins ended and the reminder to stop the command; on again serves the same address without a paste", async () => {
  // Saved before the switch existed: an address and no tailscaleEnabled reads as on.
  const p = await standalone({ authEnabled: true, authUsers: USERS, externalUrl: TAILSCALE });
  const tailscale = () => p.container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="Tailscale"]')!;
  const epoch = () => readFile(`${p.settingsPath}.epoch`, "utf8").catch(() => "none");
  const post = (path: string) => realFetch(`${p.url.origin}${path}`, { method: "POST", headers: { Authorization: `Bearer ${p.url.hash.slice(1)}`, Origin: p.url.origin } });
  assert.equal(tailscale().checked, true);
  const before = await epoch();
  await act(async () => { tailscale().click(); });
  await p.waitFor(() => !tailscale().checked && p.alerts.length === 1, "the switch saved");
  assert.equal(p.alerts[0], "Also stop Tailscale forwarding?\nPress Control-C in the Terminal window running tailscale serve.");
  assert.equal(p.address().value, TAILSCALE, "the field keeps the address while off");
  assert.doesNotMatch(p.text(), /tailscale serve/);
  assert.deepEqual([(await p.stored()).tailscaleEnabled, (await p.stored()).externalUrl], [false, TAILSCALE]);
  assert.notEqual(await epoch(), before, "off ends the external sign-ins");
  assert.equal((await post("/api/servers/0/start")).status, 200);
  assert.match((await p.status()).servers[0].url, /^http:\/\/(localhost|127\.0\.0\.1):/);
  assert.equal((await post("/api/servers/0/stop")).status, 200);
  await p.show((await p.status()).servers[0]);
  await p.waitFor(() => !tailscale().disabled, "the switch is enabled");
  await act(async () => { tailscale().click(); });
  await p.waitFor(() => tailscale().checked, "the switch saved");
  assert.deepEqual([(await p.stored()).tailscaleEnabled, (await p.stored()).externalUrl], [true, TAILSCALE]);
  assert.equal(p.alerts.length, 1);
  assert.equal((await post("/api/servers/0/start")).status, 200);
  assert.equal((await p.status()).servers[0].url, TAILSCALE);
});

test("standalone, a saved address with Tailscale off: Public Network on, then Tailscale on asks to turn Public Network off and saves Tailscale on with this computer's bind at once, so the server starts on the address", async () => {
  const p = await standalone({ authEnabled: true, authUsers: USERS, externalUrl: TAILSCALE, tailscaleEnabled: false });
  const confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  const post = (path: string) => realFetch(`${p.url.origin}${path}`, { method: "POST", headers: { Authorization: `Bearer ${p.url.hash.slice(1)}`, Origin: p.url.origin } });
  const tailscale = () => p.container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="Tailscale"]')!;
  assert.equal(tailscale().checked, false);
  await toggle(p.container, "Public Network");
  for (let tries = 0; tries < 100 && (await p.stored()).host !== "0.0.0.0"; tries += 1) await new Promise((done) => setTimeout(done, 20));
  assert.equal((await p.stored()).host, "0.0.0.0");
  await p.waitFor(() => !tailscale().disabled, "the switch saved");
  await act(async () => { tailscale().click(); });
  assert.match(String((confirm.mock.calls.at(-1) as unknown[] | undefined)?.[0]), /^Turn off Public Network\?\nTailscale and Public Network can't be on together\.$/);
  await p.waitFor(() => tailscale().checked, "the switch saved");
  assert.deepEqual([(await p.stored()).tailscaleEnabled, (await p.stored()).host, (await p.stored()).externalUrl], [true, "127.0.0.1", TAILSCALE]);
  assert.equal((await post("/api/servers/0/start")).status, 200);
  const server = (await p.status()).servers[0];
  assert.equal(server.state, "running", server.error);
  assert.equal(server.url, TAILSCALE);
  assert.equal((await post("/api/servers/0/stop")).status, 200);
});

test("standalone: Cancel on the Public Network question leaves Tailscale off and Public Network on", async () => {
  const p = await standalone({ authEnabled: true, authUsers: USERS, externalUrl: TAILSCALE, tailscaleEnabled: false, host: "0.0.0.0" });
  vi.stubGlobal("confirm", vi.fn(() => false));
  const tailscale = () => p.container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="Tailscale"]')!;
  await act(async () => { tailscale().click(); });
  assert.equal(tailscale().checked, false);
  assert.equal((await p.stored()).host, "0.0.0.0");
});

const click = async (container: HTMLElement, label: string) => {
  const button = Array.from(container.querySelectorAll("button")).find((element) => element.textContent === label);
  assert.ok(button, `no "${label}" button: ${container.textContent}`);
  await act(async () => { button.click(); });
  // A button the panel disables while its action runs (the banner's read the settings first): until it is done.
  for (let tries = 0; tries < 200 && button.isConnected && button.disabled; tries += 1) {
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
  }
};

const toggle = async (container: HTMLElement, label: string) => {
  const input = container.querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="${label}"]`);
  assert.ok(input, `no "${label}" switch`);
  await act(async () => { input.click(); });
};

test("the built-in HTTPS resolution: Set up Tailscale asks to use the saved address; one request with the revision shown, HTTPS off, and the server left stopped with one line for an ordinary Start. Without a saved address it is saved first", async () => {
  let sent: unknown = null;
  const p = await standalone({ authEnabled: true, authUsers: USERS, ...await builtInHttps() }, async (path, init) => {
    if (path === "/api/settings/legacy-https") sent = JSON.parse(String(init?.body));
  });
  const confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  // No address yet: General, to save one first; nothing is sent.
  await click(p.container, "Set up Tailscale");
  assert.match(p.text(), /Enter the HTTPS address in General and save it, then choose Set up Tailscale again\./);
  assert.equal(confirm.mock.calls.length, 0);
  await p.type(p.address(), TAILSCALE);
  await p.save();
  await p.waitFor(() => /Settings saved\./.test(p.text()), "the ordinary save");
  assert.deepEqual([(await p.stored()).httpsEnabled, (await p.stored()).externalUrl], [true, TAILSCALE], "an ordinary save keeps the hold");
  const revision = (await (await realFetch(`${p.url.origin}/api/settings`, { headers: { Authorization: `Bearer ${p.url.hash.slice(1)}`, Origin: p.url.origin } })).json()).fileRevision;
  await click(p.container, "Set up Tailscale");
  assert.match(String((confirm.mock.calls.at(-1) as unknown[] | undefined)?.[0]), /Use the saved Tailscale address\?/);
  await p.waitFor(() => sent !== null, "the resolution");
  assert.deepEqual(sent, { action: "tailscale", externalUrl: TAILSCALE, revision });
  assert.deepEqual([(await p.stored()).httpsEnabled, (await p.stored()).externalUrl], [false, TAILSCALE]);
  assert.equal((await p.status()).servers[0].state, "stopped");
  await p.waitFor(() => p.text().includes("Built-in HTTPS is off. Start the server to connect."), "the line");
});

test("one resolve action: ordinary actions after an unfinished or closed setup keep the marker; a raw marker edit since the form loaded, or an address that can't start, is refused and writes nothing", async () => {
  type Panel = Awaited<ReturnType<typeof standalone>>;
  const rows: Array<[string, Record<string, unknown>, (p: Panel, confirm: ReturnType<typeof vi.fn>) => Promise<string | null>]> = [
    ["Set up Tailscale cancelled, Close, Auto start, then Hostname and Save settings", { externalUrl: TAILSCALE }, async (p, confirm) => {
      confirm.mockReturnValue(false);
      await click(p.container, "Set up Tailscale");
      await click(p.container, "Close");
      await p.waitFor(() => p.requests.length === 1, "the dismissal");
      await toggle(p.container, "Auto start");
      await p.waitFor(() => p.requests.length === 2, "the switch");
      await p.type(p.container.querySelector<HTMLInputElement>('input[aria-label="Hostname"]')!, "studio-mac.local");
      await p.save();
      await p.waitFor(() => /Settings saved\./.test(p.text()), "the save");
      assert.deepEqual(p.requests, ["/api/settings/legacy-https", "/api/settings/switch", "/api/settings"]);
      return null;
    }],
    ["no saved address: Set up Tailscale, then Save settings with the address", {}, async (p) => {
      await click(p.container, "Set up Tailscale");
      await p.type(p.address(), TAILSCALE);
      await p.save();
      await p.waitFor(() => /Settings saved\./.test(p.text()), "the save");
      assert.deepEqual(p.requests, ["/api/settings"]);
      return null;
    }],
    ["a raw marker edit while the question is open (true to \"false\", both held)", { externalUrl: TAILSCALE }, async (p, confirm) => {
      confirm.mockImplementation(() => {
        writeFileSync(p.settingsPath, JSON.stringify({ ...JSON.parse(readFileSync(p.settingsPath, "utf8")), httpsEnabled: "false" }, null, 2));
        return true;
      });
      await click(p.container, "Set up Tailscale");
      return "Settings changed on disk";
    }],
    // Close writes the file: the question asked afterwards is for the file as it is then.
    ["Close, then Set up Tailscale", { externalUrl: TAILSCALE }, async (p) => {
      await click(p.container, "Close");
      await p.waitFor(() => p.requests.length === 1, "the dismissal");
      await click(p.container, "Set up Tailscale");
      await p.waitFor(() => p.requests.length === 2, "the resolution");
      return null;
    }],
    ["an address with a path", { externalUrl: `${TAILSCALE}/path` }, async (p) => {
      await click(p.container, "Set up Tailscale");
      return "Nothing was changed. Correct the Tailscale address";
    }],
    ["no password user", { authEnabled: false, externalUrl: TAILSCALE }, async (p) => {
      await click(p.container, "Set up Tailscale");
      return "Nothing was changed. Add a user with a password";
    }],
  ];
  for (const [label, settings, run] of rows) {
    const p = await standalone({ authEnabled: true, authUsers: USERS, ...await builtInHttps(), ...settings });
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const before = await readFile(p.settingsPath, "utf8");
    const error = await run(p, confirm);
    if (error) {
      await p.waitFor(() => p.text().includes(error), `${label}: the refusal`);
      assert.equal(p.container.querySelector("#generalSettingsTab")?.getAttribute("aria-selected"), "true", `${label}: General, where the address is changed`);
      // The edit stays as it was made; otherwise the file is as before.
      if (label.startsWith("a raw marker edit")) assert.equal((await p.stored()).httpsEnabled, "false", label);
      else assert.equal(await readFile(p.settingsPath, "utf8"), before, `${label}: nothing written`);
    } else if (label === "Close, then Set up Tailscale") {
      assert.equal((await p.stored()).httpsEnabled, false, `${label}: resolved`);
    } else {
      assert.equal((await p.stored()).httpsEnabled, true, `${label}: the marker stays`);
    }
    assert.notEqual((await p.status()).servers[0].state, "running", label);
    await act(async () => { await Promise.all(cleanups.splice(0).reverse().map(async (cleanup) => cleanup())); });
    vi.resetModules();
  }
}, 60000);

test("after Close, a start refused by the hold offers Show options, which brings the banner back; Use without encryption still asks first", async () => {
  const p = await standalone({ authEnabled: true, authUsers: USERS, ...await builtInHttps() });
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  await click(p.container, "Close");
  await p.waitFor(() => p.requests.includes("/api/settings/legacy-https"), "the dismissal");
  // The start is then refused by the hold, with the notice closed in the snapshot.
  const start = await realFetch(`${p.url.origin}/api/servers/0/start`, { method: "POST", headers: { Authorization: `Bearer ${p.url.hash.slice(1)}`, Origin: p.url.origin } });
  assert.equal(start.status, 200, await start.clone().text());
  const refused = (await p.status()).servers[0];
  assert.equal(refused.state, "error");
  assert.equal(refused.legacyHttps?.notice, null);
  await p.show(refused);
  const banner = () => p.container.querySelector('[data-testid="bannerB1"]');
  const offered = () => Array.from(p.container.querySelectorAll("button")).some((element) => element.textContent === "Show options" && !element.disabled);
  assert.equal(banner(), null, "closed");
  assert.match(p.text(), /Could not start the server/);
  await click(p.container, "Show options");
  assert.ok(banner(), "back");
  assert.equal(offered(), false, "not offered while the banner shows");
  // Close hides it again; Show options is offered again.
  await click(p.container, "Close");
  await p.waitFor(() => !banner() && offered() && p.requests.length === 2, "closed again");
  await click(p.container, "Show options");
  // Cancel in the confirmation changes nothing; OK resolves.
  await click(p.container, "Use without encryption…");
  assert.equal(confirm.mock.calls.length, 1);
  assert.equal((await p.stored()).httpsEnabled, true);
  confirm.mockReturnValue(true);
  await click(p.container, "Use without encryption…");
  await p.waitFor(() => p.requests.filter((path) => path === "/api/settings/legacy-https").length === 3, "the resolution");
  assert.equal((await p.stored()).httpsEnabled, false);
}, 30000);

// Every mode change in the standalone panel, from each mode, with and without a saved address,
// stopped and running, followed by an unrelated Auto start save (and, while stopped, Save settings):
// the file never has Tailscale and Public Network both on, and the server starts or keeps running.
const MODE_STARTS = {
  tailscale: { tailscaleEnabled: true, host: "127.0.0.1" },
  publicNetwork: { tailscaleEnabled: false, host: "0.0.0.0" },
  // Public Network is any bind but this computer: the IPv6 wildcard and one LAN address.
  publicNetworkIPv6: { tailscaleEnabled: false, host: "::" },
  publicNetworkLan: { tailscaleEnabled: false, host: "192.168.1.20" },
  local: { tailscaleEnabled: false, host: "127.0.0.1" },
} as const;
for (const [start, startSettings] of Object.entries(MODE_STARTS)) {
  for (const address of [TAILSCALE, ""]) {
    // A LAN address that isn't this machine's can't be listened on, so that start is only stopped.
    for (const running of start === "publicNetworkLan" ? [false] : [false, true]) {
      for (const flip of ["Tailscale", "Public Network"] as const) {
        test(`mode table, standalone: from ${start}, ${address ? "an address saved" : "no address"}, ${running ? "running" : "stopped"}: ${flip} switched, then Auto start${running ? "" : " and Save settings"}`, async () => {
          const p = await standalone({ authEnabled: true, authUsers: USERS, externalUrl: address, ...startSettings });
          const confirm = vi.fn((_message?: string) => true);
          vi.stubGlobal("confirm", confirm);
          const post = (path: string) => realFetch(`${p.url.origin}${path}`, { method: "POST", headers: { Authorization: `Bearer ${p.url.hash.slice(1)}`, Origin: p.url.origin } });
          const both = (stored: Record<string, unknown>) => stored.tailscaleEnabled === true && stored.host === "0.0.0.0";
          if (running) {
            assert.equal((await post("/api/servers/0/start")).status, 200);
            const server = (await p.status()).servers[0];
            assert.equal(server.state, "running", server.error);
            await p.show(server);
          }
          const input = () => p.container.querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="${flip}"]`)!;
          const before = await p.stored();
          const wasOn = input().checked;
          await p.waitFor(() => !input().disabled, "the switch is enabled");
          await act(async () => { input().click(); });
          for (let tries = 0; tries < 100 && JSON.stringify(await p.stored()) === JSON.stringify(before); tries += 1) await new Promise((done) => setTimeout(done, 20));
          const switched = await p.stored();
          assert.equal(both(switched), false, JSON.stringify(switched));
          assert.equal(flip === "Tailscale" ? switched.tailscaleEnabled : switched.host === "0.0.0.0", !wasOn);
          assert.equal(switched.externalUrl, address, "the address stays");
          // Asked first exactly when this turns the other mode off; Public Network off is this computer.
          const otherWasOn = flip === "Tailscale" ? start.startsWith("publicNetwork") : start === "tailscale";
          assert.deepEqual(confirm.mock.calls.map(([message]) => String(message).split("\n")[0]), !wasOn && otherWasOn ? [flip === "Tailscale" ? "Turn off Public Network?" : "Turn off Tailscale?"] : []);
          if (flip === "Public Network" && wasOn) assert.equal(switched.host, "127.0.0.1");
          await p.waitFor(() => !p.container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="Auto start"]')!.disabled, "Auto start is enabled");
          await toggle(p.container, "Auto start");
          for (let tries = 0; tries < 100 && (await p.stored()).autoStart !== true; tries += 1) await new Promise((done) => setTimeout(done, 20));
          if (!running) {
            await p.save();
            await p.waitFor(() => /Settings saved\./.test(p.text()), "the save");
          }
          const saved = await p.stored();
          assert.deepEqual([saved.autoStart, saved.tailscaleEnabled, saved.host, saved.externalUrl], [true, switched.tailscaleEnabled, switched.host, address]);
          if (!running) assert.equal((await post("/api/servers/0/start")).status, 200);
          const server = (await p.status()).servers[0];
          assert.equal(server.state, "running", server.error);
          await post("/api/servers/0/stop");
        });
      }
    }
  }
}
