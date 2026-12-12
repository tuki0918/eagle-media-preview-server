import { test } from "vitest";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { build as esbuild } from "esbuild";
import { JSDOM } from "jsdom";

// The plugin window with the Tailscale tab (the switch, the HTTPS address and the command the user
// runs), its dialogs and the built-in HTTPS banner, driven through the built app with a fake
// manager, or the real one on a settings file. The plugin never reads or changes Tailscale.

const require = createRequire(import.meta.url);
const { createServerManager, createSettingsStore, describeExternalUrl, hashPassword } = require(path.resolve("dist/.generated/plugin-service/runtime.cjs"));
const DNS = "studio-mac.tail1234.ts.net";
const ORIGIN = `https://${DNS}`;

let bundled: Promise<string> | null = null;
function appBundle() {
  bundled ??= esbuild({
    bundle: true,
    define: { "process.env.NODE_ENV": JSON.stringify("test") },
    entryPoints: [new URL("./app.tsx", import.meta.url).pathname],
    format: "iife",
    platform: "browser",
    write: false,
  }).then((result) => result.outputFiles[0].text);
  return bundled;
}

async function waitFor(predicate: () => boolean, { timeoutMs = 2000 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

type Json = Record<string, any>;

const users = [{ username: "admin", role: "admin", passwordHash: "hash" }];

// The served address as the real manager reads it: the saved one while Tailscale is on.
function servedOf(settings: Json = {}) {
  const on = typeof settings.tailscaleEnabled === "boolean" ? settings.tailscaleEnabled : String(settings.externalUrl || "").trim() !== "";
  return on ? settings.externalUrl : "";
}

/** The plugin window with a fake manager (or a real one, `real`) and Eagle's message box. */
async function panel({ status, answers = [], real = null }: { status: Json; answers?: string[]; real?: Json | null }) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { runScripts: "outside-only", url: "http://localhost/plugin/index.html" } as unknown as ConstructorParameters<typeof JSDOM>[1]);
  const win = dom.window as unknown as Window & { require(id: string): unknown; eval(source: string): void; eagle: unknown };
  const dialogs: Json[] = [];
  const calls: Array<[string, unknown]> = [];
  const required: string[] = [];
  // The manager's canonical reading of the served address, as the real snapshot reports it; a
  // test's own values win.
  const described = (next: Json): Json => ({ configuredOrigin: describeExternalUrl(servedOf(next.settings)).origin, ...next });
  const state: { status: Json } = { status: described({ settingsRevision: "r0", ...status }) };
  let revisions = 0;
  const saved = (next: Json): Json => {
    const { configuredOrigin: _o, ...rest } = state.status;
    state.status = described({ ...rest, ...next, settingsRevision: `s${++revisions}` });
    return state.status;
  };
  const checkRevision = (name: string, revision: unknown, payload: Json) => {
    if (revision === undefined || revision === state.status.settingsRevision) return;
    calls.push(["refused", { name, ...payload }]);
    throw new Error("Settings changed on disk. Reload settings and try again.");
  };
  const recordedManager = (target: Json): Json => {
    const record = (name: string, method: string, entry: (input: Json) => unknown) => async (input: Json) => {
      try {
        const result = await target[method](input);
        calls.push([name, entry(input)]);
        return result;
      } catch (error) {
        calls.push(["refused", { name, ...(input || {}) }]);
        throw error;
      }
    };
    const wrapped: Json = {
      saveSettings: record("save", "saveSettings", ({ revision: _revision, ...payload }: Json) => payload),
      start: record("start", "start", () => null),
      stop: record("stop", "stop", () => null),
      resolveLegacyHttps: record("resolve", "resolveLegacyHttps", (input: Json) => input),
    };
    return new Proxy(target, { get: (object, key: string) => key in wrapped ? wrapped[key] : typeof object[key] === "function" ? object[key].bind(object) : object[key] });
  };
  const manager: Json = real ? recordedManager(real) : {
    describeAddress: describeExternalUrl,
    init: async () => state.status,
    status: async () => state.status,
    saveSettings: async ({ revision, ...payload }: Json) => {
      checkRevision("save", revision, payload);
      calls.push(["save", payload]);
      return saved({ settings: { ...state.status.settings, ...payload } });
    },
    start: async () => {
      calls.push(["start", null]);
      state.status = manager.startResult ?? { ...state.status, state: "running" };
      return state.status;
    },
    stop: async () => {
      calls.push(["stop", null]);
      state.status = { ...state.status, state: "stopped" };
      return state.status;
    },
    resolveLegacyHttps: async (input: Json) => {
      checkRevision("resolve", input.revision, {});
      calls.push(["resolve", input]);
      const settings = { ...state.status.settings, httpsEnabled: false, ...(input.to === "tailscale" ? { externalUrl: input.externalUrl, tailscaleEnabled: true, host: "127.0.0.1" } : { externalUrl: "", tailscaleEnabled: false }) };
      return saved({ settings, state: "stopped", legacyHttps: { value: "off", held: false, notice: null } });
    },
    dismissLegacyHttpsNotice: async () => { calls.push(["dismiss", null]); state.status = { ...state.status, legacyHttps: { ...state.status.legacyHttps, notice: null } }; return state.status; },
  };
  win.require = (id: string) => {
    required.push(id);
    if (id === "path") return path;
    return { createServerManager: () => manager };
  };
  const pending = [...answers];
  win.eagle = {
    clipboard: { writeText: async (value: string) => { calls.push(["copy", value]); } },
    shell: { openExternal: async (value: string) => { calls.push(["open", value]); } },
    dialog: {
      async showMessageBox(options: Json) {
        dialogs.push(JSON.parse(JSON.stringify(options)));
        const answer = pending.shift();
        const index = answer === undefined ? -1 : options.buttons.indexOf(answer);
        assert.ok(answer === undefined || index >= 0, `"${answer}" is not a button of "${options.message}": ${options.buttons.join(", ")}`);
        return { response: index < 0 ? options.buttons.length - 1 : index };
      },
    },
  };
  win.eval(await appBundle());
  const doc = dom.window.document;
  const text = () => doc.body.textContent || "";
  const button = (label: string) => Array.from(doc.querySelectorAll("button")).find((element) => element.textContent === label) as HTMLButtonElement | undefined;
  const toggle = (label: string) => doc.querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="${label}"]`)!;
  const names = () => calls.map(([name]) => name).filter((name) => name !== "copy" && name !== "open");
  const saves = () => calls.filter(([name]) => name === "save").map(([, payload]) => payload as Json);
  await waitFor(() => Boolean(toggle("Tailscale") && !toggle("Tailscale").disabled));
  return { dom, doc, win, dialogs, calls, required, state, manager, text, button, toggle, names, saves, close: () => dom.window.close() };
}

// Tailscale on with a saved address, as a file saved before the switch existed reads (no tailscaleEnabled).
const stoppedTailscale = (extra: Json = {}) => ({ state: "stopped", url: ORIGIN, port: 41532, settings: { host: "127.0.0.1", port: 41532, authEnabled: true, authUsers: users, externalUrl: ORIGIN, ...extra } });
const stoppedLocal = (extra: Json = {}) => ({ state: "stopped", url: "http://localhost:41532", port: 41532, settings: { host: "127.0.0.1", port: 41532, authEnabled: true, authUsers: users, externalUrl: "", ...extra } });

function setInput(p: Awaited<ReturnType<typeof panel>>, selector: string, value: string) {
  const input = p.doc.querySelector<HTMLInputElement>(selector)!;
  Object.getOwnPropertyDescriptor(p.dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new p.dom.window.Event("input", { bubbles: true }));
  return input;
}

const submitForm = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector("form")!.dispatchEvent(new p.dom.window.Event("submit", { bubbles: true, cancelable: true }));
const power = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector<HTMLInputElement>('[aria-label="Start or stop server"] input')!.click();
const powerSwitch = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector<HTMLInputElement>('[aria-label="Start or stop server"] input')!;
/** Clicks the power switch once it shows `from` and takes clicks: a click while a command runs is ignored. */
async function powerFrom(p: Awaited<ReturnType<typeof panel>>, from: "running" | "stopped") {
  await waitFor(() => powerSwitch(p).checked === (from === "running") && !powerSwitch(p).disabled, { timeoutMs: 5000 });
  powerSwitch(p).click();
}
const statusSection = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector("section")!;
const statusLineText = (p: Awaited<ReturnType<typeof panel>>) => statusSection(p).querySelector('[data-testid="statusForwarding"]')?.textContent || "";
const address = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector<HTMLInputElement>('[aria-label="HTTPS address"]');
const copyButton = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector<HTMLButtonElement>('#tailscaleSettingsPanel button[aria-label="Copy"]');
const saveButton = (p: Awaited<ReturnType<typeof panel>>) => p.button("Save settings")!;
const saveMessage = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector<HTMLElement>('form [aria-live="polite"]')!;
const COMMAND_HELP = "Run this in Terminal and keep the window open; Control-C stops access.";
const PASTE_HELP = "Paste the https://….ts.net address it prints, then click Save settings.";

test("Server Status rows and the Settings tabs; the tab holds the switch, the command with its copy icon and the address; nothing reads Tailscale; no shortcut hints and no middle dots", async () => {
  const p = await panel({ status: stoppedTailscale() });
  try {
    for (const label of ["Auto start", "Password protection", "Tailscale", "Public Network"]) assert.ok(p.toggle(label), label);
    const statusPanel = statusSection(p);
    assert.deepEqual(Array.from(statusPanel.querySelectorAll('input[type="checkbox"][aria-label]')).map((input) => input.getAttribute("aria-label")).filter((label) => label !== "Start or stop server"), ["Auto start", "Password protection", "Public Network"]);
    assert.ok(p.doc.querySelector("#tailscaleSettingsPanel")!.contains(p.toggle("Tailscale")));
    assert.deepEqual(Array.from(p.doc.querySelectorAll('[aria-label="Settings sections"] [role="tab"]')).map((tab) => tab.textContent), ["General", "Access", "Libraries", "Tailscale"]);
    const tab = p.doc.querySelector("#tailscaleSettingsPanel")!;
    const header = p.toggle("Tailscale").closest(".grid")!;
    assert.match(header.textContent || "", /^HTTPS over TailscaleAccess from your other devices\.Guide/);
    assert.equal(Array.from(tab.querySelectorAll("button")).filter((element) => element.textContent === "Guide").length, 1);
    // An older file with an address and no switch reads as on.
    assert.equal(p.toggle("Tailscale").checked, true);
    // One sentence, the command with its copy icon, then the address; nothing about what Tailscale
    // reports, and no action button but copy.
    const commands = tab.querySelector('[data-testid="copyCommands"]')!;
    assert.equal(commands.textContent, `${COMMAND_HELP}tailscale serve --https=443 --set-path=/ http://127.0.0.1:41532`);
    assert.ok(commands.compareDocumentPosition(tab.querySelector('[data-testid="httpsAddressSection"]')!) & p.dom.window.Node.DOCUMENT_POSITION_FOLLOWING, "the command comes before the field");
    assert.equal(address(p)?.value, ORIGIN);
    assert.deepEqual(Array.from(tab.querySelectorAll("button")).map((element) => element.getAttribute("aria-label") || element.textContent), ["Guide", "Copy"]);
    assert.doesNotMatch(tab.textContent || "", /Show command|Hide command|Save address|Devices connect while|Keep the Terminal window open/);
    // The copy icon: named Copy, with the tooltip Copy; a check and Copied for a moment once copied.
    const copy = copyButton(p)!;
    assert.deepEqual([copy.textContent, copy.title, copy.querySelectorAll("svg").length], ["", "Copy", 1]);
    copy.click();
    await waitFor(() => p.calls.some(([name]) => name === "copy"));
    assert.deepEqual(p.calls.find(([name]) => name === "copy"), ["copy", "tailscale serve --https=443 --set-path=/ http://127.0.0.1:41532"]);
    await waitFor(() => copyButton(p)!.title === "Copied");
    assert.equal(copyButton(p)!.getAttribute("aria-label"), "Copy");
    assert.equal(copyButton(p)!.dataset.copied, "true");
    await waitFor(() => copyButton(p)!.title === "Copy", { timeoutMs: 3000 });
    assert.equal(copyButton(p)!.dataset.copied, undefined);
    assert.doesNotMatch(p.text(), /--bg|set-path=\/ off|Tailscale connected|isn't installed|Check connection|Connection check|Turn on forwarding|Turn off forwarding|Forwarding: |Use this address|admin console|serve status/);
    assert.equal(tab.querySelector('[data-testid="tailscaleStatus"]'), null);
    assert.equal(tab.querySelector('[data-testid="forwardingLine"]'), null);
    // Server Status: the address grey with its caption while stopped, and no warning line.
    const endpoint = p.doc.querySelector<HTMLInputElement>("#accessUrl")!;
    assert.equal(endpoint.value, ORIGIN);
    assert.match(endpoint.className, /text-\[#9a9ea6\]/);
    assert.equal(statusPanel.querySelector('[data-testid="routeLine"]'), null);
    assert.equal(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Available while running.");
    assert.equal(statusPanel.querySelector('[data-testid="statusForwarding"]'), null);
    // The window loads the server manager only: no Tailscale module.
    assert.deepEqual([...new Set(p.required.filter((id) => id !== "path").map((id) => id.split("/").pop()))], ["runtime.cjs"]);
    assert.doesNotMatch(p.text(), /⌘|Ctrl\+/);
    assert.doesNotMatch(p.doc.body.innerHTML, /aria-label="[^"]*(⌘|Ctrl\+)/);
    assert.doesNotMatch(p.text(), /·/);
  } finally {
    p.close();
  }
});

test("turning Tailscale on: the add-a-user dialog without users opens Access; the Public Network question with Same network on; then it saves on and this computer only, and shows the command before any address", async () => {
  const noUsers = await panel({ status: stoppedLocal({ authEnabled: false, authUsers: [] }), answers: ["Open Access settings"] });
  try {
    noUsers.toggle("Tailscale").click();
    await waitFor(() => noUsers.dialogs.length === 1);
    assert.equal(noUsers.dialogs[0].message, "Add a user with a password first.");
    assert.equal(noUsers.dialogs[0].title, "Media Preview Server");
    await waitFor(() => noUsers.doc.querySelector("#accessSettingsTab")?.getAttribute("aria-selected") === "true");
    assert.equal(noUsers.saves().length, 0);
  } finally {
    noUsers.close();
  }
  const p = await panel({ status: stoppedLocal({ host: "0.0.0.0" }), answers: ["Turn off and continue"] });
  try {
    assert.equal(p.toggle("Tailscale").checked, false);
    assert.equal(address(p), null, "no address field before Tailscale is on or an address is saved");
    p.toggle("Tailscale").click();
    await waitFor(() => p.saves().length === 1);
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn off Public Network?"]);
    assert.deepEqual([p.saves()[0].tailscaleEnabled, p.saves()[0].host], [true, "127.0.0.1"]);
    await waitFor(() => p.toggle("Tailscale").checked);
    // No address yet: nothing to serve, so nothing starts.
    assert.equal(p.names().includes("start"), false);
    await waitFor(() => Boolean(p.doc.querySelector('[data-testid="setupCommand"]')));
    const tab = p.doc.querySelector("#tailscaleSettingsPanel")!.textContent || "";
    assert.equal(p.doc.querySelector('[data-testid="copyCommands"]')!.textContent, `${COMMAND_HELP}tailscale serve --https=443 --set-path=/ http://127.0.0.1:41532`);
    // The empty field shows only the paste instruction: no error before a save is tried.
    assert.equal(p.doc.querySelector('[data-testid="httpsAddressSection"]')!.textContent, `HTTPS address${PASTE_HELP}`);
    assert.equal(p.doc.querySelector('[data-testid="httpsAddressSection"] [role="status"]'), null);
    assert.ok(tab.indexOf("serve --https") < tab.indexOf("HTTPS address") && tab.indexOf("HTTPS address") < tab.indexOf("Paste the"));
    assert.doesNotMatch(tab, /--bg|Start the server|Save address/);
  } finally {
    p.close();
  }
});

test("first run: the command from the real port before any address; the address is locked while the server runs, like the other fields; stopped, Save settings saves it and the server starts with it", async () => {
  const p = await panel({ status: stoppedLocal({ port: 41600, tailscaleEnabled: true }) });
  try {
    await waitFor(() => Boolean(p.doc.querySelector('[data-testid="setupCommand"]')));
    assert.equal(p.doc.querySelector('[data-testid="setupCommand"]')?.textContent, "tailscale serve --https=443 --set-path=/ http://127.0.0.1:41600");
    power(p);
    await waitFor(() => p.names().includes("start"));
    await waitFor(() => saveButton(p).disabled && address(p)?.disabled === true);
    assert.equal(p.doc.querySelector<HTMLInputElement>('[aria-label="Port"]')!.disabled, true);
    // The command and its copy icon stay usable while the server runs.
    assert.equal(copyButton(p)!.disabled, false);
    await powerFrom(p, "running");
    await waitFor(() => p.names().includes("stop") && !powerSwitch(p).checked && address(p)?.disabled === false && !saveButton(p).disabled);
    setInput(p, '[aria-label="HTTPS address"]', `${ORIGIN}:8443`);
    assert.equal(p.doc.querySelectorAll("#tailscaleSettingsPanel button").length, 2, "no button of its own for the address");
    submitForm(p);
    await waitFor(() => p.saves().some((payload) => payload.externalUrl === `${ORIGIN}:8443`));
    assert.deepEqual(p.saves().map((payload) => payload.externalUrl), ["", `${ORIGIN}:8443`], "the start's save of the form, then Save settings");
    assert.equal(p.saves()[1].port, 41600);
    await waitFor(() => saveMessage(p).textContent === "Saved");
    // The saved address's port is in the command now, shown as it is; no paste line once saved.
    await waitFor(() => p.doc.querySelector('[data-testid="setupCommand"]')?.textContent === "tailscale serve --https=8443 --set-path=/ http://127.0.0.1:41600");
    assert.doesNotMatch(p.doc.querySelector("#tailscaleSettingsPanel")!.textContent || "", /Paste the/);
    await powerFrom(p, "stopped");
    await waitFor(() => p.names().filter((name) => name === "start").length === 2);
  } finally {
    p.close();
  }
});

test("Save settings with an address the server refuses: its error in the save line, the Tailscale tab shown, nothing saved and nothing started; an empty field or an address saved earlier saves as before", async () => {
  const bad: Array<[string, string]> = [
    [`http://${DNS}`, "Use the address that starts with https://."],
    [`${ORIGIN}/viewer`, "Enter only the address, ending in .ts.net, with nothing after it."],
    ["https://100.64.0.1", "Use the name address that ends in .ts.net, not the numbers."],
    [`${ORIGIN}:65536`, "The port must be a number from 1 to 65535, without leading zeros."],
  ];
  for (const [value, error] of bad) {
    const p = await panel({ status: stoppedLocal({ tailscaleEnabled: true }) });
    try {
      // Typed in the Tailscale tab, saved from General with another field.
      p.doc.querySelector<HTMLButtonElement>("#tailscaleSettingsTab")!.click();
      setInput(p, '[aria-label="HTTPS address"]', value);
      p.doc.querySelector<HTMLButtonElement>("#generalSettingsTab")!.click();
      await waitFor(() => p.doc.querySelector("#generalSettingsTab")?.getAttribute("aria-selected") === "true");
      setInput(p, '[aria-label="Port"]', "41600");
      submitForm(p);
      await waitFor(() => saveMessage(p).textContent === error);
      assert.equal(saveMessage(p).hidden, false, value);
      assert.equal(p.doc.querySelector("#tailscaleSettingsTab")?.getAttribute("aria-selected"), "true", value);
      assert.deepEqual(p.names(), [], value);
      // Power with the same drafts: the same refusal, no save and no start.
      power(p);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(p.names(), [], value);
      assert.equal(saveMessage(p).textContent, error);
      // Fixed, the next Save settings saves the address with the other fields.
      setInput(p, '[aria-label="HTTPS address"]', ORIGIN);
      submitForm(p);
      await waitFor(() => p.saves().length === 1);
      assert.deepEqual([p.saves()[0].externalUrl, Number(p.saves()[0].port)], [ORIGIN, 41600]);
      await waitFor(() => saveMessage(p).textContent === "Saved");
    } finally {
      p.close();
    }
  }
  // Tailscale off with an address saved: a bad edit is refused the same way.
  const off = await panel({ status: { ...stoppedTailscale({ tailscaleEnabled: false }), url: "http://localhost:41532" } });
  try {
    setInput(off, '[aria-label="HTTPS address"]', `http://${DNS}`);
    submitForm(off);
    await waitFor(() => saveMessage(off).textContent === "Use the address that starts with https://.");
    assert.equal(off.saves().length, 0);
  } finally {
    off.close();
  }
  // An address saved earlier in a form the server refuses (a file edited by hand) doesn't keep the
  // other fields from saving; emptying the field clears it.
  const edited = await panel({ status: stoppedTailscale({ tailscaleEnabled: true, externalUrl: `http://${DNS}` }), answers: ["Done"] });
  try {
    setInput(edited, '[aria-label="Port"]', "41600");
    submitForm(edited);
    await waitFor(() => edited.saves().length === 1);
    assert.deepEqual([edited.saves()[0].externalUrl, Number(edited.saves()[0].port)], [`http://${DNS}`, 41600]);
    setInput(edited, '[aria-label="HTTPS address"]', "");
    submitForm(edited);
    await waitFor(() => edited.saves().length === 2);
    assert.equal(edited.saves()[1].externalUrl, "");
  } finally {
    edited.close();
  }
});

test("turning Tailscale off keeps the address and reminds to stop the command; turning it on again uses the same address without a paste and starts the server", async () => {
  const p = await panel({ status: stoppedTailscale({ tailscaleEnabled: true }), answers: ["Done"] });
  try {
    p.toggle("Tailscale").click();
    await waitFor(() => p.dialogs.length === 1);
    assert.equal(p.dialogs[0].message, "Also stop Tailscale forwarding?");
    assert.equal(p.dialogs[0].detail, "Press Control-C in the Terminal window running tailscale serve.");
    assert.deepEqual(p.dialogs[0].buttons, ["Done"]);
    assert.equal(p.dialogs[0].title, "Media Preview Server");
    assert.deepEqual(p.saves(), [{ ...p.saves()[0], tailscaleEnabled: false, externalUrl: ORIGIN }]);
    await waitFor(() => !p.toggle("Tailscale").checked);
    // Off: the address stays in the field, so a stale one can be edited; no command and no reminder.
    assert.equal(address(p)?.value, ORIGIN);
    assert.equal(p.doc.querySelector('[data-testid="copyCommands"]'), null);
    // Server Status serves this computer only.
    assert.equal(p.doc.querySelector<HTMLInputElement>("#accessUrl")!.value, "");
    // On again: one save, the same address, and the server starts.
    p.toggle("Tailscale").click();
    await waitFor(() => p.names().includes("start"));
    assert.deepEqual(p.names(), ["save", "save", "start"]);
    assert.deepEqual([p.saves()[1].tailscaleEnabled, p.saves()[1].externalUrl, p.saves()[1].host], [true, ORIGIN, "127.0.0.1"]);
    assert.equal(p.dialogs.length, 1, "no question on the way on");
    await waitFor(() => p.toggle("Tailscale").checked && Boolean(p.doc.querySelector('[data-testid="setupCommand"]')));
  } finally {
    p.close();
  }
  // Before an address is saved the tab showed the command, which may be running: the reminder too.
  const q = await panel({ status: stoppedLocal({ tailscaleEnabled: true }), answers: ["Done"] });
  try {
    assert.ok(q.doc.querySelector('[data-testid="setupCommand"]'));
    q.toggle("Tailscale").click();
    await waitFor(() => q.dialogs.length === 1);
    assert.deepEqual([q.saves().length, q.saves()[0].tailscaleEnabled], [1, false]);
    assert.equal(q.dialogs[0].message, "Also stop Tailscale forwarding?");
  } finally {
    q.close();
  }
});

test("a saved address with Tailscale off reads as off: this computer's Endpoint, the field with the address, and Save settings saves the edit without serving it", async () => {
  const p = await panel({ status: { ...stoppedTailscale({ tailscaleEnabled: false }), url: "http://localhost:41532" } });
  try {
    assert.equal(p.toggle("Tailscale").checked, false);
    assert.equal(address(p)?.value, ORIGIN);
    assert.equal(p.doc.querySelector<HTMLInputElement>("#accessUrl")!.value, "");
    assert.equal(p.doc.querySelector('[data-testid="copyCommands"]'), null, "no command while off");
    setInput(p, '[aria-label="HTTPS address"]', "https://studio-mac-2.tail1234.ts.net");
    submitForm(p);
    await waitFor(() => p.saves().length === 1);
    assert.equal(p.saves()[0].externalUrl, "https://studio-mac-2.tail1234.ts.net");
    assert.notEqual(p.saves()[0].tailscaleEnabled, true);
    assert.equal(p.state.status.settings.tailscaleEnabled, false);
    // Not served, so no user or Public Network question and no reminder.
    assert.equal(p.dialogs.length, 0);
  } finally {
    p.close();
  }
});

test("the unencrypted Wi-Fi warning before Same network turns on, the Public Network question when Tailscale is on; Tailscale turns off and keeps its address; no Sign out all devices in the panel", async () => {
  const p = await panel({ status: stoppedTailscale(), answers: ["Turn off and continue", "Turn on", "Done"] });
  try {
    assert.equal(p.button("Sign out all devices"), undefined);
    p.toggle("Public Network").click();
    await waitFor(() => p.dialogs.length === 3);
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn off Tailscale?", "Devices on this Wi-Fi connect without encryption.", "Also stop Tailscale forwarding?"]);
    assert.deepEqual(p.dialogs[1].buttons, ["Cancel", "Turn on"]);
    const saved = p.saves()[0];
    assert.deepEqual([saved.host, saved.tailscaleEnabled, saved.externalUrl], ["0.0.0.0", false, ORIGIN]);
  } finally {
    p.close();
  }
});

test("the add-a-user dialog at Start with a served address and no users; a blocked start's fix", async () => {
  const p = await panel({ status: stoppedTailscale({ authEnabled: false }), answers: ["Cancel"] });
  try {
    power(p);
    await waitFor(() => p.dialogs.length === 1);
    assert.equal(p.dialogs[0].message, "Add a user with a password first.");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(p.names().includes("start"), false);
  } finally {
    p.close();
  }
});

test("a blocked start shows the message on the route line with its fix", async () => {
  const p = await panel({ status: { ...stoppedTailscale({ authEnabled: false }), startBlock: { code: "remote_requires_password", fix: "" } } });
  try {
    assert.match(p.doc.querySelector('[data-testid="routeLine"]')?.textContent || "", /Add a user with a password to use Tailscale\./);
    assert.equal(p.doc.querySelector<HTMLInputElement>("#accessUrl")?.value, "");
    p.button("Open Access settings")!.click();
    await waitFor(() => p.doc.querySelector("#accessSettingsTab")?.getAttribute("aria-selected") === "true");
  } finally {
    p.close();
  }
});



test("the port-in-use dialog when another app holds the port offers General settings only", async () => {
  const p = await panel({ status: stoppedTailscale(), answers: ["Open General settings"] });
  try {
    p.manager.startResult = { ...p.state.status, state: "error", lastError: "listen EADDRINUSE: address already in use 127.0.0.1:41532" };
    power(p);
    await waitFor(() => p.dialogs.length === 1);
    assert.equal(p.dialogs[0].message, "Port 41532 is used by another app.");
    assert.deepEqual(p.dialogs[0].buttons, ["Open General settings", "Close"]);
    await waitFor(() => p.doc.querySelector("#generalSettingsTab")?.getAttribute("aria-selected") === "true");
  } finally {
    p.close();
  }
});

test("a status toggle saves only itself; the address and port drafts are neither saved nor lost, with no dialog", async () => {
  const p = await panel({ status: stoppedTailscale({ autoStart: false }) });
  try {
    setInput(p, '[aria-label="Port"]', "41600");
    setInput(p, '[aria-label="HTTPS address"]', `${ORIGIN}:8443`);
    p.toggle("Auto start").click();
    await waitFor(() => p.saves().length === 1);
    assert.deepEqual([p.saves()[0].autoStart, Number(p.saves()[0].port), p.saves()[0].externalUrl], [true, 41532, ORIGIN]);
    assert.equal(p.dialogs.length, 0);
    await waitFor(() => p.doc.querySelector<HTMLInputElement>('[aria-label="Port"]')?.value === "41600");
    assert.equal(address(p)?.value, `${ORIGIN}:8443`);
    p.toggle("Password protection").click();
    await waitFor(() => p.saves().length === 2);
    assert.deepEqual([p.saves()[1].authEnabled, Number(p.saves()[1].port), p.saves()[1].externalUrl, p.saves()[1].authUsers.length], [false, 41532, ORIGIN, 1]);
  } finally {
    p.close();
  }
});

test("Same network saves only the host; a port draft stays a draft", async () => {
  const p = await panel({ status: stoppedLocal(), answers: ["Turn on"] });
  try {
    setInput(p, '[aria-label="Port"]', "41600");
    p.toggle("Public Network").click();
    await waitFor(() => p.calls.some(([call]) => call === "save"));
    const save = p.calls.find(([call]) => call === "save")![1] as Json;
    assert.deepEqual([save.host, Number(save.port)], ["0.0.0.0", 41532]);
    assert.deepEqual(p.dialogs.map((dialog) => dialog.message), ["Devices on this Wi-Fi connect without encryption."]);
    await waitFor(() => p.doc.querySelector<HTMLInputElement>('[aria-label="Port"]')?.value === "41600");
  } finally {
    p.close();
  }
});


test("the Hostname field shows the example hostname.local, enabled with Same network on and disabled without it", async () => {
  for (const [host, disabled] of [["127.0.0.1", true], ["0.0.0.0", false]] as const) {
    const p = await panel({ status: stoppedLocal({ host }) });
    try {
      const field = p.doc.querySelector<HTMLInputElement>('[aria-label="Hostname"]')!;
      assert.equal(field.disabled, disabled, host);
      assert.equal(field.getAttribute("placeholder"), "hostname.local", host);
    } finally {
      p.close();
    }
  }
});

const RESTART = "The server is running with an earlier Tailscale setting. Restart the server to apply the saved one.";

test("running on A with B saved since, with Tailscale turned off since, and locally with A saved since: the restart notice in Server Status and the tab, the running route kept", async () => {
  const other = "https://studio-mac-2.tail1234.ts.net";
  for (const [label, status, endpoint, caption] of [
    ["B saved", { ...stoppedTailscale({ externalUrl: other }), state: "running", url: ORIGIN, activeOrigin: ORIGIN }, ORIGIN, "Open on a device with Tailscale turned on."],
    ["Tailscale off", { ...stoppedTailscale({ tailscaleEnabled: false }), state: "running", url: ORIGIN, activeOrigin: ORIGIN }, ORIGIN, "Open on a device with Tailscale turned on."],
    ["A saved", { ...stoppedTailscale(), state: "running", url: "http://localhost:41532", activeOrigin: "" }, "http://localhost:41532", "Opens only on this computer."],
  ] as const) {
    const p = await panel({ status });
    try {
      await waitFor(() => statusLineText(p) === RESTART);
      assert.equal(p.doc.querySelector('[data-testid="tailscaleProblem"]')?.textContent, RESTART, label);
      assert.equal(p.doc.querySelector<HTMLTextAreaElement>("#accessUrl")!.value, endpoint, label);
      assert.equal(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, caption, label);
    } finally {
      p.close();
    }
  }
  // A trailing dot is the same origin: no notice.
  const q = await panel({ status: { ...stoppedTailscale({ externalUrl: `${ORIGIN}.` }), state: "running", url: ORIGIN, activeOrigin: ORIGIN } });
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(statusLineText(q), "");
    assert.equal(q.doc.querySelector('[data-testid="tailscaleProblem"]'), null);
  } finally {
    q.close();
  }
});

test("the built-in HTTPS banner: its text, Close hides it, and Use without encryption… asks first", async () => {
  const closed = await panel({ status: { ...stoppedLocal({ httpsEnabled: true }), legacyHttps: { value: "on", held: true, notice: "removed" } } });
  try {
    closed.button("Close")!.click();
    await waitFor(() => closed.calls.some(([name]) => name === "dismiss"));
    await waitFor(() => !closed.doc.querySelector('[data-testid="bannerB1"]'));
  } finally {
    closed.close();
  }
  const b1 = await panel({ status: { ...stoppedLocal({ httpsEnabled: true }), settingsRevision: "r1", legacyHttps: { value: "on", held: true, notice: "removed" } }, answers: ["Use without encryption"] });
  try {
    assert.match(b1.text(), /This server used built-in HTTPS, which was removed\. It won't start until you choose how devices connect\./);
    assert.match(b1.text(), /Bookmarks, home-screen apps and sign-ins on your devices need to be set up again\./);
    // The removed built-in HTTPS has no settings left in the panel.
    assert.equal(b1.doc.querySelector('[aria-label="TLS certificate path"]'), null);
    b1.button("Use without encryption…")!.click();
    await waitFor(() => b1.calls.some(([name]) => name === "resolve"));
    assert.equal(b1.dialogs[0].message, "Use this server without encryption?");
    assert.deepEqual(JSON.parse(JSON.stringify(b1.calls.find(([name]) => name === "resolve")![1])), { to: "http", revision: "r1" });
  } finally {
    b1.close();
  }
});

test("after Close, a start refused by the hold offers Show options, which brings the banner back; Use without encryption still asks first", async () => {
  const held = { ...stoppedLocal({ httpsEnabled: true }), settingsRevision: "r1", legacyHttps: { value: "on", held: true, notice: null }, startBlock: { code: "legacy_https_unresolved", fix: "" } };
  const p = await panel({ status: held, answers: ["Cancel", "Use without encryption"] });
  try {
    await waitFor(() => Boolean(p.button("Show options")));
    assert.equal(p.doc.querySelector('[data-testid="bannerB1"]'), null, "closed");
    p.button("Show options")!.click();
    await waitFor(() => Boolean(p.doc.querySelector('[data-testid="bannerB1"]')));
    assert.equal(p.button("Show options"), undefined, "not offered while the banner shows");
    // Close hides it again and resolves nothing; Show options is offered again.
    p.button("Close")!.click();
    // Offered again once the dismissal is done (the button takes no click while it runs).
    await waitFor(() => !p.doc.querySelector('[data-testid="bannerB1"]') && p.button("Show options")?.disabled === false);
    assert.equal(p.names().includes("resolve"), false);
    p.button("Show options")!.click();
    await waitFor(() => Boolean(p.button("Use without encryption…")));
    // The same confirmation as before: Cancel changes nothing, then the choice resolves.
    p.button("Use without encryption…")!.click();
    await waitFor(() => p.dialogs.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(p.names().includes("resolve"), false);
    p.button("Use without encryption…")!.click();
    await waitFor(() => p.names().includes("resolve"));
    assert.deepEqual(JSON.parse(JSON.stringify(p.calls.find(([call]) => call === "resolve")![1])), { to: "http", revision: "r1" });
  } finally {
    p.close();
  }
});

test("the banner's Set up Tailscale without a saved address turns Tailscale on and opens the tab, resolving nothing; with one it asks to use it, then resolves to it", async () => {
  const held = (extra: Json) => ({ ...stoppedLocal({ httpsEnabled: true, ...extra }), settingsRevision: "r1", legacyHttps: { value: "on", held: true, notice: "removed" } });
  const p = await panel({ status: held({}) });
  try {
    p.button("Set up Tailscale")!.click();
    await waitFor(() => p.doc.querySelector("#tailscaleSettingsTab")?.getAttribute("aria-selected") === "true");
    await waitFor(() => p.saves().length === 1);
    assert.deepEqual([p.saves()[0].tailscaleEnabled, p.saves()[0].host], [true, "127.0.0.1"]);
    assert.equal(p.names().includes("resolve"), false);
    assert.equal(p.names().includes("start"), false, "a held server doesn't start");
    await waitFor(() => Boolean(address(p)));
  } finally {
    p.close();
  }
  const q = await panel({ status: held({ externalUrl: ORIGIN, tailscaleEnabled: false }), answers: ["Use this address"] });
  try {
    q.button("Set up Tailscale")!.click();
    await waitFor(() => q.names().includes("resolve"));
    assert.equal(q.dialogs[0].message, "Use the saved Tailscale address?");
    assert.deepEqual(q.dialogs[0].buttons, ["Cancel", "Change address", "Use this address"]);
    assert.doesNotMatch(q.dialogs[0].detail, /reads this Mac's Tailscale name/);
    assert.deepEqual(JSON.parse(JSON.stringify(q.calls.find(([name]) => name === "resolve")![1])), { to: "tailscale", externalUrl: ORIGIN, revision: "r1" });
    await waitFor(() => q.text().includes("Built-in HTTPS is off. Start the server to connect."));
  } finally {
    q.close();
  }
});

test("one resolve action in the plugin: ordinary actions after an unfinished or closed setup keep the marker; a stale revision (also a raw marker edit) or an address that can't start is refused and writes nothing", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const replacement = "https://studio-mac.tail9999.ts.net";
  type Opened = { p: Awaited<ReturnType<typeof panel>>; filePath: string; stored: () => Promise<Json>; edit: (change: Json) => Promise<void> };
  const QUESTION = "Use the saved Tailscale address?";
  // [label, settings, answers, run, expected]: expected is the marker afterwards and, for a refusal,
  // the error the panel shows.
  const rows: Array<[string, Json, string[], (o: Opened) => Promise<void>, { marker: unknown; error?: RegExp; externalUrl?: string }]> = [
    ["Change address, then Start", {}, ["Change address"], async ({ p }) => {
      p.button("Set up Tailscale")!.click();
      await waitFor(() => p.doc.querySelector("#tailscaleSettingsTab")?.getAttribute("aria-selected") === "true");
      power(p);
      await waitFor(() => p.names().includes("start"), { timeoutMs: 5000 });
    }, { marker: true }],
    ["Change address, then Save settings with a replacement", {}, ["Change address"], async ({ p }) => {
      p.button("Set up Tailscale")!.click();
      await waitFor(() => p.doc.querySelector("#tailscaleSettingsTab")?.getAttribute("aria-selected") === "true");
      setInput(p, '[aria-label="HTTPS address"]', replacement);
      submitForm(p);
      await waitFor(() => p.names().includes("save"), { timeoutMs: 5000 });
    }, { marker: true, externalUrl: replacement }],
    ["password protection off: Cancel, Close, then Start offers Show options without asking for a user", { authEnabled: false }, ["Cancel"], async ({ p }) => {
      p.button("Set up Tailscale")!.click();
      await waitFor(() => p.dialogs.length === 1);
      p.button("Close")!.click();
      await waitFor(() => !p.doc.querySelector('[data-testid="bannerB1"]'), { timeoutMs: 5000 });
      await waitFor(() => !p.doc.querySelector<HTMLInputElement>('[aria-label="Start or stop server"] input')!.disabled, { timeoutMs: 5000 });
      power(p);
      await waitFor(() => p.names().includes("start") && Boolean(p.button("Show options")), { timeoutMs: 5000 });
      assert.equal(p.dialogs.length, 1, "only the add-a-user question of Set up Tailscale");
    }, { marker: true }],
    ["a port edit while the question is open", {}, ["Use this address"], async ({ p, edit }) => {
      await answeringAfter(p, () => edit({ port: 41600 }));
      await waitFor(() => p.names().includes("refused"), { timeoutMs: 5000 });
    }, { marker: true, error: /Settings were changed in another window\./ }],
    ["a raw marker edit while the question is open (true to \"false\", both held)", {}, ["Use this address"], async ({ p, edit }) => {
      await answeringAfter(p, () => edit({ httpsEnabled: "false" }));
      await waitFor(() => p.names().includes("refused"), { timeoutMs: 5000 });
    }, { marker: "false", error: /Settings were changed in another window\./ }],
    ["an address with a path", { externalUrl: `${ORIGIN}/path` }, ["Use this address"], async ({ p }) => {
      p.button("Set up Tailscale")!.click();
      await waitFor(() => p.names().includes("refused"), { timeoutMs: 5000 });
      await waitFor(() => p.doc.querySelector("#tailscaleSettingsTab")?.getAttribute("aria-selected") === "true");
    }, { marker: true, error: /Nothing was changed\. Correct the Tailscale address/ }],
    ["Use this address", {}, ["Use this address"], async ({ p }) => {
      p.button("Set up Tailscale")!.click();
      await waitFor(() => p.names().includes("resolve"), { timeoutMs: 5000 });
    }, { marker: false }],
    // Without Eagle's message box the question is a yes/no confirm: OK uses the address, never Change address.
    ["the confirm fallback, OK", {}, [], async ({ p }) => {
      const asked = withoutMessageBox(p, true);
      p.button("Set up Tailscale")!.click();
      await waitFor(() => p.names().includes("resolve"), { timeoutMs: 5000 });
      assert.match(asked[0], /^Use the saved Tailscale address\?\n/);
    }, { marker: false }],
    ["the confirm fallback, Cancel", {}, [], async ({ p }) => {
      const asked = withoutMessageBox(p, false);
      p.button("Set up Tailscale")!.click();
      await waitFor(() => asked.length === 1, { timeoutMs: 5000 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.notEqual(p.doc.querySelector("#tailscaleSettingsTab")?.getAttribute("aria-selected"), "true", "Cancel opens nothing");
    }, { marker: true }],
  ];
  // Eagle without its message box: window.confirm answers `ok`, and the questions asked are kept.
  function withoutMessageBox(p: Awaited<ReturnType<typeof panel>>, ok: boolean) {
    const asked: string[] = [];
    delete (p.win as unknown as { eagle: { dialog: Json } }).eagle.dialog.showMessageBox;
    Object.defineProperty(p.win, "confirm", { value: (message: string) => { asked.push(message); return ok; }, configurable: true });
    return asked;
  }
  // Answers the saved-address question only after `before` ran: a change on disk while it is open.
  async function answeringAfter(p: Awaited<ReturnType<typeof panel>>, before: () => Promise<void>) {
    const box = (p.win as unknown as { eagle: { dialog: { showMessageBox(options: Json): Promise<Json> } } }).eagle.dialog;
    const answer = box.showMessageBox.bind(box);
    box.showMessageBox = async (options: Json) => {
      if (options.message === QUESTION) await before();
      return answer(options);
    };
    p.button("Set up Tailscale")!.click();
    await waitFor(() => p.dialogs.some((shown) => shown.message === QUESTION), { timeoutMs: 5000 });
  }
  for (const [label, extra, answers, run, expected] of rows) {
    const dir = await mkdtemp(path.join(tmpdir(), "emps-held-address-"));
    const filePath = path.join(dir, "settings.json");
    await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "held-address-test-secret-0123456789abcdef", host: "127.0.0.1", port: 41532, authEnabled: true, authUsers: [{ username: "admin", role: "admin", passwordHash: hashPassword("pass-1234") }], externalUrl: ORIGIN, httpsEnabled: true, ...extra }, null, 2));
    const viewerServerFactory = (options: Json) => {
      let state = "stopped";
      return { start: async () => { state = "running"; }, stop: async () => { state = "stopped"; }, status: () => ({ state, host: options.host, port: options.port }) };
    };
    const real = createServerManager({ settingsStore: createSettingsStore({ filePath }), viewerServerFactory, lanAddressProvider: () => [] });
    const p = await panel({ status: {}, answers, real });
    const stored = async () => JSON.parse(await readFile(filePath, "utf8"));
    const edit = async (change: Json) => writeFile(filePath, JSON.stringify({ ...await stored(), ...change }, null, 2));
    try {
      await waitFor(() => Boolean(p.button("Set up Tailscale")), { timeoutMs: 5000 });
      const before = await readFile(filePath, "utf8");
      await run({ p, filePath, stored, edit });
      const file = await stored();
      assert.deepEqual(file.httpsEnabled, expected.marker, `${label}: the marker`);
      if (expected.externalUrl) assert.equal(file.externalUrl, expected.externalUrl, label);
      if (expected.marker !== false) assert.equal(p.names().filter((name) => name === "resolve").length, 0, `${label}: nothing resolved`);
      if (expected.error) {
        await waitFor(() => expected.error!.test(p.text()), { timeoutMs: 5000 }).catch(() => assert.fail(`${label}: ${p.text().slice(0, 300)}`));
        // Only the edit made while the question was open is in the file.
        if (label === "an address with a path") assert.equal(await readFile(filePath, "utf8"), before, `${label}: nothing written`);
      }
    } finally {
      p.close();
      await real.stop().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  }
}, 90000);

test("the real settings manager: off keeps the address in the file and renews the sign-in epoch; on again serves the same address", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(path.join(tmpdir(), "emps-switch-"));
  const filePath = path.join(dir, "settings.json");
  // Saved before the switch existed: an address and no tailscaleEnabled.
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "switch-test-secret-0123456789abcdef", host: "127.0.0.1", port: 41532, authEnabled: true, authUsers: [{ username: "admin", role: "admin", passwordHash: hashPassword("pass-1234") }], externalUrl: ORIGIN }, null, 2));
  const served: string[] = [];
  const viewerServerFactory = (options: Json) => {
    served.push(options.externalUrl);
    let state = "stopped";
    return { start: async () => { state = "running"; }, stop: async () => { state = "stopped"; }, status: () => ({ state, host: options.host, port: options.port }) };
  };
  const real = createServerManager({ settingsStore: createSettingsStore({ filePath }), viewerServerFactory, lanAddressProvider: () => [] });
  const p = await panel({ status: {}, answers: ["Done"], real });
  const stored = async () => JSON.parse(await readFile(filePath, "utf8"));
  const epoch = () => readFile(`${filePath}.epoch`, "utf8").catch(() => "none");
  try {
    await waitFor(() => p.toggle("Tailscale").checked);
    power(p);
    await waitFor(() => served.length === 1);
    assert.deepEqual(served, [ORIGIN]);
    const before = await epoch();
    p.toggle("Tailscale").click();
    await waitFor(() => p.dialogs.length === 1);
    const off = await stored();
    assert.deepEqual([off.tailscaleEnabled, off.externalUrl], [false, ORIGIN]);
    assert.notEqual(await epoch(), before, "off ends the external sign-ins");
    // The running server restarted without the address.
    await waitFor(() => served.length === 2);
    assert.equal(served[1], "");
    const afterOff = await epoch();
    p.toggle("Tailscale").click();
    await waitFor(() => served.length === 3);
    assert.equal(served[2], ORIGIN);
    assert.deepEqual([(await stored()).tailscaleEnabled, (await stored()).externalUrl], [true, ORIGIN]);
    assert.notEqual(await epoch(), afterOff);
  } finally {
    p.close();
    await real.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("first run before an address is saved: Public Network turns Tailscale off and reminds to stop the command the tab showed", async () => {
  const p = await panel({ status: stoppedLocal({ tailscaleEnabled: true }), answers: ["Turn off and continue", "Turn on", "Done"] });
  try {
    assert.ok(p.doc.querySelector('[data-testid="setupCommand"]'));
    p.toggle("Public Network").click();
    await waitFor(() => p.dialogs.length === 3);
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn off Tailscale?", "Devices on this Wi-Fi connect without encryption.", "Also stop Tailscale forwarding?"]);
    assert.deepEqual([p.saves()[0].host, p.saves()[0].tailscaleEnabled], ["0.0.0.0", false]);
  } finally {
    p.close();
  }
});

test("an address with a port the server refuses: the field says so and the tab offers no command; a valid port gives its command", async () => {
  const p = await panel({ status: stoppedTailscale({ externalUrl: `${ORIGIN}:65536`, tailscaleEnabled: true }) });
  try {
    await waitFor(() => /The port must be a number from 1 to 65535, without leading zeros\./.test(p.text()));
    assert.equal(p.doc.querySelector('[data-testid="setupCommand"]'), null);
    assert.equal(copyButton(p), null);
    assert.doesNotMatch(p.text(), /--https=65536/);
  } finally {
    p.close();
  }
  const q = await panel({ status: stoppedTailscale({ externalUrl: `${ORIGIN}:8443`, tailscaleEnabled: true }) });
  try {
    await waitFor(() => q.doc.querySelector('[data-testid="setupCommand"]')?.textContent === "tailscale serve --https=8443 --set-path=/ http://127.0.0.1:41532");
    assert.doesNotMatch(q.text(), /The port must be/);
  } finally {
    q.close();
  }
});

test("the real settings manager on an empty localhost file: Tailscale on writes the switch, shows the command and leaves the running server as it is; off writes it and reminds to stop the command", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(path.join(tmpdir(), "emps-firstrun-"));
  const filePath = path.join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "firstrun-test-secret-0123456789abcdef", host: "127.0.0.1", port: 41532, authEnabled: true, authUsers: [{ username: "admin", role: "admin", passwordHash: hashPassword("pass-1234") }], externalUrl: "" }, null, 2));
  const served: string[] = [];
  const viewerServerFactory = (options: Json) => {
    served.push(options.externalUrl);
    let state = "stopped";
    return { start: async () => { state = "running"; }, stop: async () => { state = "stopped"; }, status: () => ({ state, host: options.host, port: options.port }) };
  };
  const real = createServerManager({ settingsStore: createSettingsStore({ filePath }), viewerServerFactory, lanAddressProvider: () => [] });
  const p = await panel({ status: {}, answers: ["Done"], real });
  const stored = async () => JSON.parse(await readFile(filePath, "utf8"));
  try {
    assert.equal(p.toggle("Tailscale").checked, false);
    power(p);
    await waitFor(() => served.length === 1);
    await waitFor(() => !p.toggle("Tailscale").disabled);
    p.toggle("Tailscale").click();
    await waitFor(() => p.saves().length === 1);
    await waitFor(() => p.toggle("Tailscale").checked && Boolean(p.doc.querySelector('[data-testid="setupCommand"]')));
    assert.equal((await stored()).tailscaleEnabled, true);
    assert.deepEqual(served, [""], "nothing to serve yet: no restart");
    assert.deepEqual(p.names(), ["start", "save"]);
    await waitFor(() => !p.toggle("Tailscale").disabled);
    p.toggle("Tailscale").click();
    await waitFor(() => p.dialogs.length === 1);
    assert.equal((await stored()).tailscaleEnabled, false);
    assert.equal(p.dialogs[0].message, "Also stop Tailscale forwarding?");
    await waitFor(() => !p.toggle("Tailscale").checked);
    assert.deepEqual(served, [""]);
  } finally {
    p.close();
    await real.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("the real settings manager: Save settings saves the address with the other fields; a bad one writes nothing; a new served address renews the sign-in epoch and the next start serves it; off keeps it", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(path.join(tmpdir(), "emps-unified-save-"));
  const filePath = path.join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "unified-test-secret-0123456789abcdef", host: "127.0.0.1", port: 41532, tailscaleEnabled: true, authEnabled: true, authUsers: [{ username: "admin", role: "admin", passwordHash: hashPassword("pass-1234") }], externalUrl: "" }, null, 2));
  const served: string[] = [];
  let viewerState = "stopped";
  const viewerServerFactory = (options: Json) => {
    served.push(options.externalUrl);
    return { start: async () => { viewerState = "running"; }, stop: async () => { viewerState = "stopped"; }, status: () => ({ state: viewerState, host: options.host, port: options.port }) };
  };
  const real = createServerManager({ settingsStore: createSettingsStore({ filePath }), viewerServerFactory, lanAddressProvider: () => [] });
  const p = await panel({ status: {}, answers: ["Done"], real });
  const stored = async () => JSON.parse(await readFile(filePath, "utf8"));
  const epoch = () => readFile(`${filePath}.epoch`, "utf8").catch(() => "none");
  const other = "https://studio-mac-2.tail1234.ts.net";
  try {
    await waitFor(() => p.toggle("Tailscale").checked && Boolean(address(p)) && !saveButton(p).disabled);
    const fileBefore = await readFile(filePath, "utf8");
    const epochBefore = await epoch();
    setInput(p, '[aria-label="HTTPS address"]', `http://${DNS}`);
    submitForm(p);
    await waitFor(() => saveMessage(p).textContent === "Use the address that starts with https://.");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await readFile(filePath, "utf8"), fileBefore, "nothing written");
    assert.equal(await epoch(), epochBefore);
    assert.deepEqual(p.saves(), []);
    setInput(p, '[aria-label="HTTPS address"]', ORIGIN);
    setInput(p, '[aria-label="Port"]', "41600");
    submitForm(p);
    await waitFor(() => p.saves().length === 1 && saveMessage(p).textContent === "Saved");
    const first = await stored();
    assert.deepEqual([first.externalUrl, first.tailscaleEnabled, first.port, first.host], [ORIGIN, true, 41600, "127.0.0.1"]);
    const epochFirst = await epoch();
    assert.notEqual(epochFirst, epochBefore, "a new served address renews the epoch");
    await waitFor(() => p.doc.querySelector('[data-testid="setupCommand"]')?.textContent === "tailscale serve --https=443 --set-path=/ http://127.0.0.1:41600");
    await powerFrom(p, "stopped");
    await waitFor(() => served.length === 1 && viewerState === "running");
    assert.deepEqual(served, [ORIGIN]);
    await waitFor(() => address(p)?.disabled === true);
    // Stop only once the switch shows running and takes clicks: while Start is still busy it is
    // disabled, and a click then is ignored.
    await powerFrom(p, "running");
    await waitFor(() => viewerState === "stopped" && !powerSwitch(p).checked && address(p)?.disabled === false && !saveButton(p).disabled, { timeoutMs: 5000 });
    setInput(p, '[aria-label="HTTPS address"]', other);
    submitForm(p);
    await waitFor(() => p.saves().length === 2);
    assert.equal((await stored()).externalUrl, other);
    assert.notEqual(await epoch(), epochFirst);
    await waitFor(() => !p.toggle("Tailscale").disabled);
    p.toggle("Tailscale").click();
    await waitFor(() => p.dialogs.length === 1);
    assert.deepEqual([(await stored()).tailscaleEnabled, (await stored()).externalUrl], [false, other]);
  } finally {
    p.close();
    await real.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("the copy icon shows no check when the copy fails: no clipboard method, or a write that throws; the panel says it could not copy", async () => {
  for (const clipboard of [{}, { writeText: async () => { throw new Error("denied"); } }]) {
    const p = await panel({ status: stoppedTailscale({ tailscaleEnabled: true }) });
    try {
      (p.win.eagle as Json).clipboard = clipboard;
      copyButton(p)!.click();
      await waitFor(() => /Could not copy the command/.test(p.text()));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(copyButton(p)!.title, "Copy", JSON.stringify(Object.keys(clipboard)));
      assert.equal(copyButton(p)!.dataset.copied, undefined);
    } finally {
      p.close();
    }
  }
});

test("the real settings manager: Save settings and the save before Start check a changed address with the server's own reading; a bare host name, https:// with no host, a user name or a space in the host, each with a Port draft, write nothing and keep the epoch", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(path.join(tmpdir(), "emps-canonical-save-"));
  const filePath = path.join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "canonical-test-secret-0123456789abcdef", host: "127.0.0.1", port: 41532, tailscaleEnabled: true, authEnabled: true, authUsers: [{ username: "admin", role: "admin", passwordHash: hashPassword("pass-1234") }], externalUrl: "" }, null, 2));
  const served: string[] = [];
  const viewerServerFactory = (options: Json) => {
    served.push(options.externalUrl);
    let state = "stopped";
    return { start: async () => { state = "running"; }, stop: async () => { state = "stopped"; }, status: () => ({ state, host: options.host, port: options.port }) };
  };
  const real = createServerManager({ settingsStore: createSettingsStore({ filePath }), viewerServerFactory, lanAddressProvider: () => [] });
  const p = await panel({ status: {}, real });
  const epoch = () => readFile(`${filePath}.epoch`, "utf8").catch(() => "none");
  try {
    await waitFor(() => p.toggle("Tailscale").checked && Boolean(address(p)) && !saveButton(p).disabled);
    const fileBefore = await readFile(filePath, "utf8");
    const epochBefore = await epoch();
    const refused: Array<[string, string]> = [
      [DNS, "The HTTPS address isn't valid. The address must start with https://."],
      ["https://", "The HTTPS address isn't valid. The address needs a host name."],
      [`https://admin@${DNS}`, "The HTTPS address isn't valid. The address can't contain a user name or password."],
      ["https://studio mac.tail1234.ts.net", "The HTTPS address isn't valid. The address can't contain spaces or \\."],
    ];
    for (const [value, error] of refused) {
      setInput(p, '[aria-label="HTTPS address"]', value);
      setInput(p, '[aria-label="Port"]', "41600");
      submitForm(p);
      await waitFor(() => saveMessage(p).textContent === error);
      // The save before Start: the same refusal, and nothing starts.
      await powerFrom(p, "stopped");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(await readFile(filePath, "utf8"), fileBefore, value);
      assert.equal(await epoch(), epochBefore, value);
      assert.deepEqual(p.names(), [], value);
      assert.deepEqual(served, [], value);
      assert.equal(saveMessage(p).textContent, error);
    }
  } finally {
    p.close();
    await real.stop().catch(() => {});
  }
  // A malformed address saved earlier (by hand) and left as it is: other fields save; emptying the
  // field clears it.
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "canonical-test-secret-0123456789abcdef", host: "127.0.0.1", port: 41532, tailscaleEnabled: true, authEnabled: true, authUsers: [{ username: "admin", role: "admin", passwordHash: hashPassword("pass-1234") }], externalUrl: DNS }, null, 2));
  const again = createServerManager({ settingsStore: createSettingsStore({ filePath }), viewerServerFactory, lanAddressProvider: () => [] });
  const q = await panel({ status: {}, answers: ["Done"], real: again });
  const stored = async () => JSON.parse(await readFile(filePath, "utf8"));
  try {
    await waitFor(() => address(q)?.value === DNS && !saveButton(q).disabled);
    setInput(q, '[aria-label="Port"]', "41600");
    submitForm(q);
    await waitFor(() => q.saves().length === 1 && saveMessage(q).textContent === "Saved");
    assert.deepEqual([(await stored()).externalUrl, (await stored()).port], [DNS, 41600]);
    await waitFor(() => !saveButton(q).disabled);
    setInput(q, '[aria-label="HTTPS address"]', "");
    submitForm(q);
    await waitFor(() => q.saves().length === 2);
    assert.deepEqual([(await stored()).externalUrl, (await stored()).tailscaleEnabled], ["", true]);
  } finally {
    q.close();
    await again.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

// Every mode change in the plugin, from each mode, with and without a saved address, stopped and
// running, followed by an unrelated Auto start save (and, while stopped, Save settings), against the
// real settings manager: the file never has Tailscale and Public Network both on, the address stays,
// and the server starts or keeps running.
const MODE_STARTS = {
  tailscale: { tailscaleEnabled: true, host: "127.0.0.1" },
  publicNetwork: { tailscaleEnabled: false, host: "0.0.0.0" },
  // Public Network is any bind but this computer: the IPv6 wildcard and one LAN address.
  publicNetworkIPv6: { tailscaleEnabled: false, host: "::" },
  publicNetworkLan: { tailscaleEnabled: false, host: "192.168.1.20" },
  local: { tailscaleEnabled: false, host: "127.0.0.1" },
} as const;
for (const [start, startSettings] of Object.entries(MODE_STARTS)) {
  for (const savedAddress of [ORIGIN, ""]) {
    for (const running of [false, true]) {
      for (const flip of ["Tailscale", "Public Network"] as const) {
        test(`mode table, plugin: from ${start}, ${savedAddress ? "an address saved" : "no address"}, ${running ? "running" : "stopped"}: ${flip} switched, then Auto start${running ? "" : " and Save settings"}`, async () => {
          const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
          const { tmpdir } = await import("node:os");
          const dir = await mkdtemp(path.join(tmpdir(), "emps-modes-"));
          const filePath = path.join(dir, "settings.json");
          await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "modes-test-secret-0123456789abcdef", port: 41532, autoStart: false, authEnabled: true, authUsers: [{ username: "admin", role: "admin", passwordHash: hashPassword("pass-1234") }], externalUrl: savedAddress, ...startSettings }, null, 2));
          let viewerState = "stopped";
          const viewerServerFactory = (options: Json) => ({ start: async () => { viewerState = "running"; }, stop: async () => { viewerState = "stopped"; }, status: () => ({ state: viewerState, host: options.host, port: options.port }) });
          const real = createServerManager({ settingsStore: createSettingsStore({ filePath }), viewerServerFactory, lanAddressProvider: () => [] });
          const tailscaleWasOn = start === "tailscale";
          const publicWasOn = start.startsWith("publicNetwork");
          const answers = flip === "Tailscale"
            ? (tailscaleWasOn ? ["Done"] : publicWasOn ? ["Turn off and continue"] : [])
            : (publicWasOn ? [] : tailscaleWasOn ? ["Turn off and continue", "Turn on", "Done"] : ["Turn on"]);
          const p = await panel({ status: {}, answers, real });
          const stored = async () => JSON.parse(await readFile(filePath, "utf8"));
          const both = (settings: Json) => settings.tailscaleEnabled === true && settings.host === "0.0.0.0";
          try {
            if (running) {
              power(p);
              await waitFor(() => viewerState === "running");
            }
            await waitFor(() => !p.toggle(flip).disabled);
            const wasOn = p.toggle(flip).checked;
            assert.equal(wasOn, flip === "Tailscale" ? tailscaleWasOn : publicWasOn);
            p.toggle(flip).click();
            await waitFor(() => p.saves().length === 1 && p.dialogs.length === answers.length && !p.toggle(flip).disabled && p.toggle(flip).checked === !wasOn, { timeoutMs: 5000 });
            const switched = await stored();
            assert.equal(both(switched), false, JSON.stringify(switched));
            assert.equal(switched.externalUrl, savedAddress, "the address stays");
            await waitFor(() => !p.toggle("Auto start").disabled);
            p.toggle("Auto start").click();
            await waitFor(() => p.saves().length === 2 && !p.toggle("Auto start").disabled);
            if (!running && viewerState !== "running") {
              submitForm(p);
              await waitFor(() => p.saves().length === 3 || /Saved/.test(p.text()));
            }
            const saved = await stored();
            assert.deepEqual([saved.autoStart, saved.tailscaleEnabled, saved.host, saved.externalUrl], [true, switched.tailscaleEnabled, switched.host, savedAddress]);
            const status = viewerState === "running" ? await real.status() : await real.start();
            assert.equal(status.state, "running", JSON.stringify(status.startBlock ?? null));
          } finally {
            p.close();
            await real.stop().catch(() => {});
            await rm(dir, { recursive: true, force: true });
          }
        }, 30000);
      }
    }
  }
}
