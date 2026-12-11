// @vitest-environment jsdom
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, test, vi } from "vitest";
import type { PanelServer, PanelSnapshot } from "../service/standalonePanel.cjs";

// S6b code review round 2 (`code-review-s6b-2.md`), findings 1 and 2: the standalone panel's own
// component against a real panel server (runStandalone --panel), with real panel requests.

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
  const running = await runStandalone(["--panel", "--panel-port", "0"], { log: () => {}, panelAssets: dir, panelStateDir: dir, lanAddresses: [], legacyHttpsHold: false });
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
  return { url, requests, settingsPath, status, show, text, address, waitFor, type, save, stored, container };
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

test("finding 1: first run in the standalone panel: run the command, paste and save while stopped, then start; settings lock while running", async () => {
  const p = await standalone({ authEnabled: true, authUsers: USERS });
  // The order the panel gives is one the panel allows: the field is editable while stopped.
  assert.match(p.text(), /Run this in Terminal and keep the window open:/);
  assert.match(p.text(), /Paste the https:\/\/….ts.net address it prints above, save, then start the server\./);
  assert.doesNotMatch(p.text(), /Start the server, then run this/);
  await p.type(p.address(), TAILSCALE);
  await p.save();
  await p.waitFor(() => /Settings saved\. They apply when the viewer starts\./.test(p.text()), "the address saves while stopped");
  assert.equal((await p.stored()).externalUrl, TAILSCALE);
  assert.deepEqual(p.requests, ["/api/settings"]);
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

test("finding 2: B2 resolution with a user and Password protection: one request, HTTPS off, the address saved and the server started", async () => {
  const p = await standalone({ authEnabled: true, authUsers: USERS, ...await builtInHttps() });
  await p.type(p.address(), TAILSCALE);
  await p.save();
  await p.waitFor(() => /Built-in HTTPS is off; the server uses the Tailscale address\./.test(p.text()), "success");
  assert.deepEqual(p.requests, ["/api/settings/legacy-https"]);
  const file = await p.stored();
  assert.deepEqual([file.httpsEnabled, file.externalUrl], [false, TAILSCALE]);
  assert.equal((await p.status()).servers[0].state, "running");
});

test("finding 2: B2 resolution without a password user is refused before anything changes; HTTPS and the old settings stay", async () => {
  for (const settings of [{}, { authEnabled: false, authUsers: USERS }]) {
    const p = await standalone({ ...settings, ...await builtInHttps() });
    const before = await readFile(p.settingsPath, "utf8");
    await p.type(p.address(), TAILSCALE);
    await p.save();
    await p.waitFor(() => /Nothing was changed\. Add a user with a password in Settings → Access, and turn on Password protection\./.test(p.text()), "the refusal");
    assert.doesNotMatch(p.text(), /Settings saved/);
    assert.equal(await readFile(p.settingsPath, "utf8"), before, "the file is untouched");
    assert.notEqual((await p.status()).servers[0].state, "running");
    // The address stays in the field to try again.
    assert.equal(p.address().value, TAILSCALE);
    await act(async () => { await Promise.all(cleanups.splice(0).reverse().map(async (cleanup) => cleanup())); });
    vi.resetModules();
  }
});

test("finding 2: other changes go with the resolution in one request, also with a certificate that no longer loads", async () => {
  const p = await standalone({ authEnabled: true, authUsers: USERS, ...await builtInHttps() });
  await p.type(p.container.querySelector<HTMLInputElement>('input[aria-label="Network name"]')!, "studio-mac.local");
  await p.type(p.address(), TAILSCALE);
  await p.save();
  await p.waitFor(() => /Built-in HTTPS is off; the server uses the Tailscale address\./.test(p.text()), "success");
  assert.deepEqual(p.requests, ["/api/settings/legacy-https"]);
  const file = await p.stored();
  assert.deepEqual([file.customDomain, file.httpsEnabled, file.externalUrl], ["studio-mac.local", false, TAILSCALE]);
});

test("finding 2: a stale request (the file changed after the form loaded) saves nothing and keeps every draft", async () => {
  const p = await standalone({ authEnabled: true, authUsers: USERS, ...await builtInHttps() });
  // Another writer: a different session length on disk.
  await writeFile(p.settingsPath, JSON.stringify({ ...await p.stored(), sessionDurationDays: 3 }, null, 2));
  const before = await readFile(p.settingsPath, "utf8");
  const domain = p.container.querySelector<HTMLInputElement>('input[aria-label="Network name"]')!;
  await p.type(domain, "studio-mac.local");
  await p.type(p.address(), TAILSCALE);
  await p.save();
  await p.waitFor(() => /Settings changed on disk\. Reload settings and try again\./.test(p.text()), "the conflict");
  assert.deepEqual(p.requests, ["/api/settings/legacy-https"]);
  assert.equal(await readFile(p.settingsPath, "utf8"), before, "nothing saved");
  assert.deepEqual([domain.value, p.address().value], ["studio-mac.local", TAILSCALE]);
  assert.doesNotMatch(p.text(), /Settings saved/);
});

test("finding 2: the server doesn't start after the resolution (port taken): the error is shown, not success", async () => {
  const blocker = createServer();
  await new Promise<void>((done) => blocker.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise((done) => blocker.close(done)));
  const p = await standalone({ port: (blocker.address() as { port: number }).port, authEnabled: true, authUsers: USERS, ...await builtInHttps() });
  await p.type(p.address(), TAILSCALE);
  await p.save();
  await p.waitFor(() => /Built-in HTTPS is off and the address is saved, but the server didn't start\./.test(p.text()), "the start failure");
  assert.doesNotMatch(p.text(), /Settings saved/);
});

test("finding 7: Built-in HTTPS shows in the status row and in the form together: saved paths with HTTPS off show both, nothing saved shows neither", async () => {
  const shown = (p: Awaited<ReturnType<typeof standalone>>) => [
    Boolean(p.container.querySelector('input[aria-label="Built-in HTTPS (being removed)"]')),
    Boolean(p.container.querySelector('[aria-label="TLS certificate path"]')),
  ];
  const { httpsCertPath, httpsKeyPath } = await builtInHttps();
  const withPaths = await standalone({ httpsEnabled: false, httpsCertPath, httpsKeyPath });
  assert.deepEqual(shown(withPaths), [true, true]);
  await act(async () => { await Promise.all(cleanups.splice(0).reverse().map(async (cleanup) => cleanup())); });
  vi.resetModules();
  const none = await standalone({});
  assert.deepEqual(shown(none), [false, false]);
});

// S6b code review round 3, finding 4: the combined B2 save with the last library removed in the same draft.
test("S6b-3 finding 4: no library left: without a password user it is refused; with one, the address is saved for later and the text says no viewer runs", async () => {
  for (const [settings, refused] of [[{}, true], [{ authEnabled: true, authUsers: USERS }, false]] as const) {
    const p = await standalone({ ...settings, ...await builtInHttps() });
    const before = await readFile(p.settingsPath, "utf8");
    await act(async () => { p.container.querySelector<HTMLInputElement>('input[aria-label="Share Photos"]')!.click(); });
    await p.type(p.address(), TAILSCALE);
    await p.save();
    if (refused) {
      await p.waitFor(() => /Nothing was changed\. Add a user with a password in Settings → Access, and turn on Password protection\./.test(p.text()), "the refusal");
      assert.equal(await readFile(p.settingsPath, "utf8"), before, "the file is untouched");
    } else {
      await p.waitFor(() => /Built-in HTTPS is off and the Tailscale address is saved for later\. No viewer is running: add a library, then start the server\./.test(p.text()), "saved for later");
      assert.doesNotMatch(p.text(), /the server uses the Tailscale address/);
      const file = await p.stored();
      assert.deepEqual([file.httpsEnabled, file.externalUrl, file.sharedLibraries], [false, TAILSCALE, []]);
      assert.equal((await p.status()).servers[0].state, "stopped");
    }
    await act(async () => { await Promise.all(cleanups.splice(0).reverse().map(async (cleanup) => cleanup())); });
    vi.resetModules();
  }
}, 30000);
