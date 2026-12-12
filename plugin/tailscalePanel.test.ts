import { test } from "vitest";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { build as esbuild } from "esbuild";
import { JSDOM } from "jsdom";

// The plugin window with the Tailscale row, the forwarding line, the dialogs and the built-in HTTPS
// banner, driven through the built app with a fake manager and a fake forwarding
// service (the service itself is tested in server/tailscale*.test.ts).

const require = createRequire(import.meta.url);
const { copyCommands } = require(path.resolve("dist/.generated/plugin-service/tailscaleForwarding.cjs"));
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

function offer(action: string, extra: Json = {}): Json {
  const { bound, ...rest } = extra;
  return { action, confirm: null, scope: "configured", bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, state: "off", targetPort: null, viewerPort: 41532, etag: "e".repeat(64), ...bound }, ...rest };
}

function view(code: string, { targetPort = 41532 as number | null, offers = [] as Json[], check = null as Json | null, addressSet = true, port = 41532 } = {}): Json {
  return {
    available: true,
    identity: { profileId: "p", nodeId: "n", dnsName: DNS, origin: ORIGIN },
    build: null,
    address: { host: DNS, servePort: 443, origin: ORIGIN },
    addressMatches: addressSet,
    httpsReady: true,
    addressSet,
    forwarding: { code, style: "normal", servePort: 443, targetPort, listener: null, offers },
    alsoForwarded: [],
    check,
    commands: copyCommands(443, port),
  };
}

const users = [{ username: "admin", role: "admin", passwordHash: "hash" }];

/** The plugin window with a fake manager, an optional fake forwarding service and Eagle's message box. */
async function panel({ status, forwarding = null, answers = [], real = null }: { status: Json; forwarding?: Json | null; answers?: string[]; real?: Json | null }) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { runScripts: "outside-only", url: "http://localhost/plugin/index.html" } as unknown as ConstructorParameters<typeof JSDOM>[1]);
  const win = dom.window as unknown as Window & { require(id: string): unknown; eval(source: string): void; eagle: unknown };
  const dialogs: Json[] = [];
  const calls: Array<[string, unknown]> = [];
  // The manager's canonical reading of the saved address, as the real snapshot reports it; a test's
  // own values win.
  const described = (next: Json): Json => {
    const configured = describeExternalUrl(next.settings?.externalUrl);
    return { configuredOrigin: configured.origin, configuredTailscaleName: configured.tailscaleName, configuredServePort: configured.servePort, ...next };
  };
  // Revisions as the real settings store keeps them: each save makes a new one, and a save that names
  // another is refused with the store's message and changes nothing.
  const state: { status: Json } = { status: described({ settingsRevision: "r0", ...status }) };
  let revisions = 0;
  const saved = (next: Json): Json => {
    const { configuredOrigin: _o, configuredTailscaleName: _t, configuredServePort: _p, ...rest } = state.status;
    state.status = described({ ...rest, ...next, settingsRevision: `s${++revisions}` });
    return state.status;
  };
  const checkRevision = (name: string, revision: unknown, payload: Json) => {
    if (revision === undefined || revision === state.status.settingsRevision) return;
    calls.push(["refused", { name, ...payload }]);
    throw new Error("Settings changed on disk. Reload settings and try again.");
  };
  // Another window saves: a new revision, nothing recorded as the panel's.
  const saveElsewhere = (settings: Json) => saved({ settings: { ...state.status.settings, ...settings } });
  // Writes and checks go into the same list as saves and starts, so a test can see their order.
  if (forwarding && !forwarding.recorded) {
    const { act, checkConnection } = forwarding;
    forwarding.act = async (chosen: Json) => { calls.push(["act", chosen.action]); return act(chosen); };
    forwarding.checkConnection = async (target: Json) => { calls.push(["check", null]); return checkConnection(target); };
    forwarding.recorded = true;
  }
  // A real settings manager (`real`): the same calls are recorded; the rest goes to it as it is.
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
    signOutAllDevices: async () => { calls.push(["signOut", null]); },
    // The resolution saves built-in HTTPS off (and the address for Tailscale), then starts the server.
    resolveLegacyHttps: async (input: Json) => {
      checkRevision("resolve", input.revision, {});
      calls.push(["resolve", input]);
      const settings = { ...state.status.settings, httpsEnabled: false, ...(input.to === "tailscale" ? { externalUrl: input.externalUrl, host: "127.0.0.1" } : {}) };
      return saved({ settings, state: "running", legacyHttps: { value: "off", held: false, notice: null } });
    },
    dismissLegacyHttpsNotice: async () => { calls.push(["dismiss", null]); state.status = { ...state.status, legacyHttps: { ...state.status.legacyHttps, notice: null } }; return state.status; },
    ...(forwarding ? { whileSettled: async () => null, beginConnectionCheck: () => null } : {}),
  };
  win.require = (id: string) => {
    if (id === "path") return path;
    if (id.endsWith("tailscaleForwarding.cjs")) return forwarding ? { createTailscaleForwarding: () => forwarding, forwardingServerFromManager: () => ({}) } : {};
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
  const note = () => doc.querySelector('[data-testid="tailscaleNote"]')?.textContent ?? null;
  const lines = () => Array.from(doc.querySelectorAll('[data-testid="forwardingLine"]')).map((element) => element.textContent);
  const names = () => calls.map(([name]) => name).filter((name) => name !== "copy" && name !== "open");
  await waitFor(() => Boolean(toggle("Tailscale") && !toggle("Tailscale").disabled));
  return { dom, doc, win, dialogs, calls, state, manager, saveElsewhere, text, button, toggle, note, lines, names, close: () => dom.window.close() };
}

/** A promise the test resolves itself, to look at the window while a write is in flight. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fakeForwarding(initial: Json, { act = async (_offer: Json): Promise<Json> => ({ kind: "done", view: initial }), readOverride = async (_override: Json) => initial } = {}) {
  const acts: Json[] = [];
  const forwarding: Json = {
    current: initial,
    acts,
    read: async (override?: Json) => override ? readOverride(override) : forwarding.current,
    act: async (chosen: Json) => {
      acts.push(chosen);
      const result = await act(chosen);
      forwarding.current = result.view;
      return result;
    },
    checkConnection: async () => ({ outcome: "ok", view: forwarding.current }),
    refreshProbe: async (current: Json) => current,
  };
  return forwarding;
}

const stoppedTailscale = (extra: Json = {}) => ({ state: "stopped", url: ORIGIN, port: 41532, settings: { host: "127.0.0.1", port: 41532, authEnabled: true, authUsers: users, externalUrl: ORIGIN, ...extra } });
const stoppedLocal = (extra: Json = {}) => ({ state: "stopped", url: "http://localhost:41532", port: 41532, settings: { host: "127.0.0.1", port: 41532, authEnabled: true, authUsers: users, externalUrl: "", ...extra } });

test("Server Status rows and the Settings tabs; no shortcut hints and no middle dots anywhere in the window", async () => {
  const p = await panel({ status: stoppedTailscale(), forwarding: fakeForwarding(view("on_stopped", { offers: [offer("turn_off")] })) });
  try {
    for (const label of ["Auto start", "Password protection", "Tailscale", "Public Network"]) assert.ok(p.toggle(label), label);
    // The Tailscale switch is in Settings, Tailscale; Server Status keeps three switches.
    const statusPanel = p.doc.querySelector("section")!;
    assert.deepEqual(Array.from(statusPanel.querySelectorAll('input[type="checkbox"][aria-label]')).map((input) => input.getAttribute("aria-label")).filter((label) => label !== "Start or stop server"), ["Auto start", "Password protection", "Public Network"]);
    assert.ok(p.doc.querySelector("#tailscaleSettingsPanel")!.contains(p.toggle("Tailscale")));
    // Built-in HTTPS only while it is on, has saved paths or is held.
    assert.equal(p.toggle("Built-in HTTPS (being removed)"), null);
    assert.equal(p.doc.querySelector('[aria-label="TLS certificate path"]'), null);
    // Stopped: the caption alone says when the address works.
    assert.doesNotMatch(p.text(), /Start the server to open the viewer|Start the server to get a URL/);
    assert.deepEqual(Array.from(p.doc.querySelectorAll('[aria-label="Settings sections"] [role="tab"]')).map((tab) => tab.textContent), ["General", "Access", "Libraries", "Tailscale"]);
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    // The original wording.
    assert.doesNotMatch(p.text(), /Not needed for Tailscale|Same network|Network name|Advanced(?! Sort)/);
    assert.match(p.text(), /Allow access from other devices on the network\./);
    assert.match(p.text(), /Optional\. Used for the endpoint URL and QR code\./);
    const tab = p.doc.querySelector("#tailscaleSettingsPanel")!;
    const connection = p.doc.querySelector("#generalSettingsPanel")!;
    // One header row, the icon, "Tailscale", the subtitle and Guide, then the switch; the
    // status line under it; no Guide at the bottom.
    const header = p.toggle("Tailscale").closest(".grid")!;
    assert.match(header.textContent || "", /^HTTPS over TailscaleAccess from your other devices\.Guide/);
    assert.equal(Array.from(tab.querySelectorAll("button")).filter((element) => element.textContent === "Guide").length, 1);
    assert.ok(header.querySelector('[data-testid="tailscaleStatus"]'));
    // 5: the switch is the forwarding; this state's one line has no link (the switch removes it).
    assert.deepEqual(p.lines(), ["Forwarding stays on while the server is stopped. To remove it, turn Tailscale off."]);
    assert.doesNotMatch(p.text(), /Forwarding: |Check connection|Turn on forwarding|Turn off forwarding/);
    // 8: no Device addresses and no Sessions; Hostname, then Port.
    assert.doesNotMatch(p.text(), /Device addresses|Show each device's own address|Sessions|Sign out all devices/);
    const labels = Array.from(connection.querySelectorAll("input[aria-label]")).map((input) => input.getAttribute("aria-label"));
    assert.deepEqual(labels.slice(0, 2), ["Hostname", "Port"]);
    // Stopped in Tailscale mode: the address grey and the caption; no route line.
    const endpoint = p.doc.querySelector<HTMLInputElement>("#accessUrl")!;
    assert.equal(endpoint.value, ORIGIN);
    assert.match(endpoint.className, /text-\[#9a9ea6\]/);
    assert.equal(statusPanel.querySelector('[data-testid="routeLine"]'), null);
    assert.equal(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Available while running.");
    // An ordinary stop: the tab says the forwarding stays on, and Server Status stays quiet.
    // No forwarding button there in any state.
    assert.equal(statusPanel.querySelector('[data-testid="statusForwarding"]'), null);
    assert.equal(Array.from(statusPanel.querySelectorAll("button")).find((element) => /Turn on|Turn off|Change/.test(element.textContent || "")), undefined);
    for (const selector of ['[data-testid="tailscaleStatus"]', '[data-testid="forwardingLine"]']) {
      assert.ok(tab.querySelector(selector), selector);
      assert.equal(connection.querySelector(selector), null, selector);
    }
    // This Mac reads its name from Tailscale, so there is no HTTPS address field.
    assert.equal(p.doc.querySelector('[aria-label="HTTPS address"]'), null);
    const all = p.doc.body.innerHTML;
    assert.doesNotMatch(p.text(), /⌘|Ctrl\+/);
    assert.doesNotMatch(all, /aria-label="[^"]*(⌘|Ctrl\+)/);
    assert.doesNotMatch(p.text(), /·/);
  } finally {
    p.close();
  }
});

test("turning Tailscale on asks the Turn on dialog, then the no-Serve-settings dialog for no Serve settings; Cancel saves and sends nothing; Turn on saves this Mac's name, then one write, and only then the switch is on; every dialog has the plugin's title", async () => {
  const created = deferred<Json>();
  const forwarding = fakeForwarding(view("null_config", { targetPort: null, addressSet: false, offers: [offer("turn_on", { confirm: "D14", bound: { state: "null_config" } })] }), {
    act: () => created.promise,
  });
  const p = await panel({ status: stoppedLocal(), forwarding, answers: ["Cancel", "Turn on", "Cancel", "Turn on", "Turn on"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    p.toggle("Tailscale").click();
    await waitFor(() => p.dialogs.length === 1);
    assert.equal(p.dialogs[0].message, "Turn on Tailscale?");
    assert.equal(p.dialogs[0].detail, `Tailscale will forward ${ORIGIN} to this server. The forwarding stays on when the server stops, until you turn Tailscale off here.`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(p.names(), [], "Cancel in D7 saves and sends nothing");
    assert.equal(p.toggle("Tailscale").checked, false);

    p.toggle("Tailscale").click();
    await waitFor(() => p.dialogs.length === 3);
    assert.deepEqual(p.dialogs.slice(1).map((entry) => entry.message), ["Turn on Tailscale?", "Tailscale has no Serve settings for this account."]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(p.names(), [], "Cancel in D14 saves and sends nothing");
    assert.equal(p.toggle("Tailscale").checked, false);

    p.toggle("Tailscale").click();
    await waitFor(() => p.names().includes("act"));
    assert.deepEqual(p.dialogs.slice(3).map((entry) => entry.message), ["Turn on Tailscale?", "Tailscale has no Serve settings for this account."], "D14 once, before the save");
    // The name is saved first (the write is bound to it), and the switch stays off until the write is done.
    assert.deepEqual(p.names(), ["save", "act"]);
    assert.equal((p.calls[0][1] as Json).externalUrl, ORIGIN);
    assert.equal(p.toggle("Tailscale").checked, false);
    assert.equal(p.toggle("Tailscale").disabled, true);
    created.resolve({ kind: "done", view: view("on", { offers: [offer("turn_off")] }) });
    await waitFor(() => p.toggle("Tailscale").checked);
    await waitFor(() => p.names().includes("start"));
    assert.deepEqual(p.names().slice(0, 3), ["save", "act", "start"]);
    assert.equal(forwarding.acts.length, 1);
    assert.equal(forwarding.acts[0].action, "turn_on");
    assert.equal(p.note(), null);
    assert.ok([...p.dialogs].every((entry) => entry.title === "Media Preview Server"));
  } finally {
    p.close();
  }
});

test("Change… opens the change-port dialog with Turn off and Move for the port shown; a write that finds Tailscale changed says so in one line, with no dialog and no second write", async () => {
  const turnOff = offer("turn_off", { confirm: "D8", bound: { state: "other_port", targetPort: 3000, viewerPort: null } });
  const move = offer("move", { confirm: "D8", bound: { state: "other_port", targetPort: 3000 } });
  const forwarding = fakeForwarding(view("other_port", { targetPort: 3000, offers: [turnOff, move] }), {
    act: async () => ({ kind: "not_changed", view: view("other_port", { targetPort: 3000, offers: [turnOff, move] }) }),
  });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Move to port 41532"] });
  try {
    await waitFor(() => Boolean(p.button("Change…")));
    assert.deepEqual(p.lines(), [`Tailscale forwards ${ORIGIN} to port 3000, not to this server's port 41532. Change…`]);
    p.button("Change…")!.click();
    await waitFor(() => p.note() !== null);
    assert.equal(p.dialogs.length, 1);
    assert.equal(p.dialogs[0].message, "Change the forwarding to port 3000?");
    assert.deepEqual(p.dialogs[0].buttons, ["Cancel", "Turn off forwarding", "Move to port 41532"]);
    assert.equal(forwarding.acts.length, 1);
    assert.deepEqual(forwarding.acts[0], move);
    assert.equal(p.note(), "Tailscale's settings changed meanwhile. Nothing was changed.");
  } finally {
    p.close();
  }
});

test("turning on finds port 443 used in Serve (a stale offer): one write, nothing stays saved, the switch stays off, one line says why", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [offer("turn_on")] }), {
    act: async () => ({ kind: "stale", reoffer: null, view: view("other_settings", { targetPort: null }) }),
  });
  const p = await panel({ status: stoppedLocal(), forwarding, answers: ["Turn on"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    p.toggle("Tailscale").click();
    await waitFor(() => p.note() !== null);
    assert.equal(p.note(), "Port 443 is already used in Tailscale Serve. Nothing was changed.");
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn on Tailscale?"]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(forwarding.acts.length, 1, "no second write: the user turns the switch on again");
    // The name saved for the write, then cleared again; the server isn't started.
    assert.deepEqual(p.names(), ["save", "act", "save"]);
    assert.deepEqual(p.calls.filter(([name]) => name === "save").map(([, payload]) => (payload as Json).externalUrl), [ORIGIN, ""]);
    assert.equal(p.toggle("Tailscale").checked, false);
  } finally {
    p.close();
  }
});

test("the switch's write goes only to what the Turn on dialog confirmed: another P, port, Serve state or device after the save sends nothing, clears the address and says why", async () => {
  const at8443: Json = { ...view("off", { targetPort: null, offers: [offer("turn_on", { bound: { servePort: 8443 } })] }), address: { host: DNS, servePort: 8443, origin: `${ORIGIN}:8443` } };
  at8443.forwarding = { ...at8443.forwarding, servePort: 8443 };
  const nullConfig = view("null_config", { targetPort: null, offers: [offer("turn_on", { confirm: "D14", bound: { state: "null_config" } })] });
  const cases: Array<[string, Json]> = [
    ["another P (a second store saved :8443)", at8443],
    ["another port", view("off", { targetPort: null, offers: [offer("turn_on", { bound: { viewerPort: 41600 } })] })],
    ["another Serve state", nullConfig],
    ["another device", { ...view("off", { targetPort: null, offers: [offer("turn_on", { bound: { nodeId: "n2" } })] }), identity: { profileId: "p", nodeId: "n2", dnsName: DNS, origin: ORIGIN } }],
  ];
  for (const [name, after] of cases) {
    const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [offer("turn_on")] }));
    const p = await panel({ status: stoppedLocal(), forwarding, answers: ["Turn on", "Turn on"] });
    try {
      await waitFor(() => p.text().includes("Tailscale connected"));
      const save = p.manager.saveSettings;
      p.manager.saveSettings = async (input: Json) => {
        if (input.externalUrl === ORIGIN) forwarding.current = after;
        return save(input);
      };
      p.toggle("Tailscale").click();
      await waitFor(() => p.note() !== null);
      assert.equal(p.note(), "Tailscale's settings changed meanwhile. Nothing was changed.", name);
      assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn on Tailscale?"], name);
      assert.equal(forwarding.acts.length, 0, name);
      assert.deepEqual(p.calls.filter(([call]) => call === "save").map(([, payload]) => (payload as Json).externalUrl), [ORIGIN, ""], name);
      assert.equal(p.toggle("Tailscale").checked, false, name);
      assert.equal(p.names().includes("start"), false, name);
    } finally {
      p.close();
    }
  }
}, 30000);

test("a Funnel or another Serve setting on 443 keeps the switch off with its line: no dialog, no save, no write", async () => {
  for (const code of ["funnel", "other_settings", "on_listener", "other_port"]) {
    const forwarding = fakeForwarding(view(code, { targetPort: code === "other_port" ? 3000 : code === "on_listener" ? 41532 : null, addressSet: false }));
    const p = await panel({ status: stoppedLocal(), forwarding, answers: ["Turn on"] });
    try {
      await waitFor(() => p.text().includes("Tailscale connected"));
      await waitFor(() => p.lines().length === 1);
      const line = p.lines()[0];
      p.toggle("Tailscale").click();
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(p.dialogs, [], code);
      assert.deepEqual(p.names(), [], code);
      assert.equal(p.toggle("Tailscale").checked, false, code);
      assert.deepEqual(p.lines(), [line], code);
    } finally {
      p.close();
    }
  }
}, 30000);

test("a removal the read after it can't confirm keeps Tailscale on with one line; a read that shows nothing on 443 for the same account turns it off", async () => {
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const cases: Array<[string, Json, string | null]> = [
    ["unreadable Serve settings", { kind: "unexpected_after", view: view("unknown_keys", { targetPort: null }) }, "Tailscale's settings didn't look as expected afterwards. Check with tailscale serve status --json."],
    ["another account", { kind: "account_changed", view: { ...view("off", { targetPort: null }), identity: { profileId: "p2", nodeId: "n", dnsName: DNS, origin: ORIGIN } } }, "Tailscale's account changed during the change. Check tailscale serve status --json in each account."],
    ["still on", { kind: "no_answer", view: view("on", { offers: [turnOff] }) }, "Tailscale didn't answer, so the plugin can't tell whether the change was applied."],
    ["gone, same account", { kind: "no_answer", view: view("off", { targetPort: null }) }, null],
  ];
  for (const [name, result, expected] of cases) {
    const forwarding = fakeForwarding(view("on", { offers: [turnOff] }), { act: async () => result });
    const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn off"] });
    try {
      await waitFor(() => p.text().includes("Tailscale connected"));
      p.toggle("Tailscale").click();
      await waitFor(() => forwarding.acts.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn off Tailscale?"], name);
      if (expected) {
        assert.equal(p.note(), expected, name);
        assert.equal(p.names().includes("save"), false, name);
        assert.equal(p.toggle("Tailscale").checked, true, name);
      } else {
        assert.deepEqual(p.calls.filter(([call]) => call === "save").map(([, payload]) => (payload as Json).externalUrl), [""], name);
        assert.equal(p.note(), null, name);
        await waitFor(() => !p.toggle("Tailscale").checked);
      }
    } finally {
      p.close();
    }
  }
}, 30000);

test("after a failed write the rollback goes onto the revision the click's save made, for the switch (also while held for built-in HTTPS) and Use this address; a save elsewhere meanwhile stays, and the line says the address stays", async () => {
  const proxy = "https://proxy.example.com";
  const turnOn = offer("turn_on");
  const off = view("off", { targetPort: null, offers: [turnOn] });
  const proxyView = { ...view("off", { targetPort: null }), addressMatches: false, address: { host: "proxy.example.com", servePort: 443, origin: proxy } };
  const flows: Array<[string, Json, Json, string, (p: Awaited<ReturnType<typeof panel>>) => void]> = [
    ["switch", stoppedLocal(), view("off", { targetPort: null, addressSet: false, offers: [turnOn] }), "", (p) => p.toggle("Tailscale").click()],
    ["held", { ...stoppedLocal({ httpsEnabled: true }), settingsRevision: "r1", legacyHttps: { value: "on", held: true, notice: "removed" } }, view("off", { targetPort: null, addressSet: false, offers: [turnOn] }), "", (p) => p.toggle("Tailscale").click()],
    ["Use this address", stoppedTailscale({ externalUrl: proxy }), proxyView, proxy, (p) => p.button("Use this address")!.click()],
  ];
  for (const [name, status, initial, previous, click] of flows) {
    for (const elsewhere of [false, true]) {
      const label = `${name}${elsewhere ? ", saved elsewhere meanwhile" : ""}`;
      let p = null as unknown as Awaited<ReturnType<typeof panel>>;
      const forwarding = fakeForwarding(initial, {
        readOverride: async () => view("off", { targetPort: null }),
        act: async () => {
          if (elsewhere) p.saveElsewhere({ sessionDurationDays: 3 });
          return { kind: "failed", view: off };
        },
      });
      p = await panel({ status, forwarding, answers: ["Turn on"] });
      try {
        await waitFor(() => p.text().includes("Tailscale connected"));
        if (name === "Use this address") await waitFor(() => Boolean(p.button("Use this address")));
        const save = p.manager.saveSettings;
        p.manager.saveSettings = async (input: Json) => {
          if (input.externalUrl === ORIGIN) forwarding.current = off;
          return save(input);
        };
        click(p);
        await waitFor(() => forwarding.acts.length === 1);
        await waitFor(() => p.note() !== null);
        const settings = p.state.status.settings;
        if (elsewhere) {
          assert.equal(p.calls.filter(([call]) => call === "refused").length, 1, label);
          assert.equal(settings.sessionDurationDays, 3, label);
          assert.equal(settings.externalUrl, ORIGIN, label);
          assert.equal(p.note(), `Tailscale refused the change. Nothing was changed. The settings changed meanwhile, so ${ORIGIN} stays saved.`, label);
        } else {
          assert.equal(p.names().includes("refused"), false, label);
          assert.equal(settings.externalUrl, previous, label);
          assert.equal(p.note(), "Tailscale refused the change. Nothing was changed.", label);
          assert.equal(p.toggle("Tailscale").checked, Boolean(previous), label);
        }
        // The switch never resolves the hold.
        if (name === "held") assert.equal(p.names().includes("resolve"), false, label);
      } finally {
        p.close();
      }
    }
  }
}, 60000);

test("the real settings manager: after a failed write the switch (also while held for built-in HTTPS) and Use this address put the address back in the file; a save in another window meanwhile stays, with one line", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const proxy = "https://proxy.example.com";
  const turnOn = offer("turn_on");
  const off = view("off", { targetPort: null, offers: [turnOn] });
  const proxyView = { ...view("off", { targetPort: null }), addressMatches: false, address: { host: "proxy.example.com", servePort: 443, origin: proxy } };
  const flows: Array<[string, Json, Json, string]> = [
    ["switch", {}, view("off", { targetPort: null, addressSet: false, offers: [turnOn] }), ""],
    ["held", { httpsEnabled: true, httpsCertPath: "/nowhere/c.pem", httpsKeyPath: "/nowhere/k.pem" }, view("off", { targetPort: null, addressSet: false, offers: [turnOn] }), ""],
    ["Use this address", { externalUrl: proxy }, proxyView, proxy],
  ];
  for (const [name, extra, initial, previous] of flows) {
    for (const elsewhere of [false, true]) {
      const label = `${name}${elsewhere ? ", saved elsewhere meanwhile" : ""}`;
      const dir = await mkdtemp(path.join(tmpdir(), "emps-s6e-fix2-"));
      const filePath = path.join(dir, "settings.json");
      await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "s6e-fix2-test-secret-0123456789abcdef", host: "127.0.0.1", port: 41532, authEnabled: true, authUsers: [{ username: "admin", role: "admin", passwordHash: hashPassword("pass-1234") }], ...extra }, null, 2));
      // No listener: a viewer that only reports its state.
      const viewerServerFactory = (options: Json) => {
        let state = "stopped";
        return { start: async () => { state = "running"; }, stop: async () => { state = "stopped"; }, status: () => ({ state, host: options.host, port: options.port }) };
      };
      const real = createServerManager({ settingsStore: createSettingsStore({ filePath }), viewerServerFactory, lanAddressProvider: () => [], tailscaleName: async () => ({ kind: "name", dnsName: DNS, origin: ORIGIN }) });
      const other = createSettingsStore({ filePath });
      const forwarding = fakeForwarding(initial, {
        readOverride: async () => view("off", { targetPort: null }),
        act: async () => {
          if (elsewhere) await other.save({ sessionDurationDays: 3 });
          return { kind: "failed", view: off };
        },
      });
      const p = await panel({ status: {}, forwarding, answers: ["Turn on"], real });
      try {
        await waitFor(() => p.text().includes("Tailscale connected"), { timeoutMs: 5000 });
        if (name === "Use this address") await waitFor(() => Boolean(p.button("Use this address")));
        // After the click's save, Tailscale offers the write for the saved name.
        const read = forwarding.read;
        forwarding.read = async (override?: Json) => {
          if (!override && JSON.parse(await readFile(filePath, "utf8")).externalUrl === ORIGIN && forwarding.acts.length === 0) return off;
          return read(override);
        };
        if (name === "Use this address") p.button("Use this address")!.click();
        else p.toggle("Tailscale").click();
        await waitFor(() => forwarding.acts.length === 1, { timeoutMs: 5000 });
        await waitFor(() => p.note() !== null, { timeoutMs: 5000 });
        const saved = JSON.parse(await readFile(filePath, "utf8"));
        if (elsewhere) {
          assert.equal(p.calls.filter(([call]) => call === "refused").length, 1, label);
          assert.equal(saved.sessionDurationDays, 3, label);
          assert.equal(saved.externalUrl, ORIGIN, label);
          assert.equal(p.note(), `Tailscale refused the change. Nothing was changed. The settings changed meanwhile, so ${ORIGIN} stays saved.`, label);
        } else {
          assert.equal(p.names().includes("refused"), false, label);
          assert.equal(saved.externalUrl ?? "", previous, label);
          assert.equal(p.note(), "Tailscale refused the change. Nothing was changed.", label);
          assert.equal(p.toggle("Tailscale").checked, Boolean(previous), label);
        }
        // The switch never resolves the hold.
        if (name === "held") assert.equal(saved.httpsEnabled, true, label);
      } finally {
        p.close();
        await real.stop().catch(() => {});
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
  // The switch whose write succeeds: one save, then the start, with nothing refused.
  const dir = await mkdtemp(path.join(tmpdir(), "emps-s6e-fix2-"));
  const filePath = path.join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "s6e-fix2-test-secret-0123456789abcdef", host: "127.0.0.1", port: 41532, authEnabled: true, authUsers: [{ username: "admin", role: "admin", passwordHash: hashPassword("pass-1234") }] }, null, 2));
  const viewerServerFactory = (options: Json) => {
    let state = "stopped";
    return { start: async () => { state = "running"; }, stop: async () => { state = "stopped"; }, status: () => ({ state, host: options.host, port: options.port }) };
  };
  const real = createServerManager({ settingsStore: createSettingsStore({ filePath }), viewerServerFactory, lanAddressProvider: () => [], tailscaleName: async () => ({ kind: "name", dnsName: DNS, origin: ORIGIN }) });
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [turnOn] }), { act: async () => ({ kind: "done", view: view("on", { offers: [offer("turn_off")] }) }) });
  const p = await panel({ status: {}, forwarding, answers: ["Turn on"], real });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"), { timeoutMs: 5000 });
    p.toggle("Tailscale").click();
    await waitFor(() => p.names().includes("start"), { timeoutMs: 5000 });
    assert.deepEqual(p.names().filter((call) => call !== "check"), ["save", "act", "start"]);
    assert.equal(JSON.parse(await readFile(filePath, "utf8")).externalUrl, ORIGIN);
    await waitFor(() => p.toggle("Tailscale").checked);
  } finally {
    p.close();
    await real.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}, 90000);

test("while the switch's transition waits for its write, the power switch and the other controls take no click; the rollback then reaches the real settings file, the hold stays, and a later Start is refused by the hold with Show options", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(path.join(tmpdir(), "emps-s6e-fix3-"));
  const filePath = path.join(dir, "settings.json");
  await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "s6e-fix3-test-secret-0123456789abcdef", host: "127.0.0.1", port: 41532, authEnabled: true, authUsers: [{ username: "admin", role: "admin", passwordHash: hashPassword("pass-1234") }], httpsEnabled: true, httpsCertPath: "/nowhere/c.pem", httpsKeyPath: "/nowhere/k.pem" }, null, 2));
  // A viewer whose Stop takes a while, as the Activity log's flush does.
  const viewerServerFactory = (options: Json) => {
    let state = "stopped";
    return { start: async () => { state = "running"; }, stop: async () => { await new Promise((resolve) => setTimeout(resolve, 200)); state = "stopped"; }, status: () => ({ state, host: options.host, port: options.port }) };
  };
  const real = createServerManager({ settingsStore: createSettingsStore({ filePath }), viewerServerFactory, lanAddressProvider: () => [], tailscaleName: async () => ({ kind: "name", dnsName: DNS, origin: ORIGIN }) });
  const turnOn = offer("turn_on");
  const off = view("off", { targetPort: null, offers: [turnOn] });
  const written = deferred<Json>();
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [turnOn] }), { act: () => written.promise });
  const p = await panel({ status: {}, forwarding, answers: ["Turn on"], real });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"), { timeoutMs: 5000 });
    p.toggle("Tailscale").click();
    await waitFor(() => forwarding.acts.length === 1, { timeoutMs: 5000 });
    // The switch saved the address and keeps the hold; the write is pending.
    const powerInput = p.doc.querySelector<HTMLInputElement>('[aria-label="Start or stop server"] input')!;
    assert.equal(powerInput.disabled, true, "no Start while the transition runs");
    assert.equal(p.toggle("Public Network").disabled, true);
    assert.equal(p.toggle("Password protection").disabled, true);
    power(p);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(p.names().includes("start"), false);
    written.resolve({ kind: "failed", view: off });
    await waitFor(() => p.note() !== null, { timeoutMs: 5000 });
    assert.equal(p.note(), "Tailscale refused the change. Nothing was changed.");
    const saved = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(saved.externalUrl ?? "", "", "the rollback reached the file");
    assert.equal(saved.httpsEnabled, true, "the switch never resolves the hold");
    assert.equal(p.names().includes("refused"), false);
    assert.equal(p.names().includes("resolve"), false);
    assert.equal(p.toggle("Tailscale").checked, false);
    // Done: Start takes a click again, and the hold refuses it.
    await waitFor(() => !powerInput.disabled, { timeoutMs: 5000 });
    power(p);
    await waitFor(() => p.names().includes("start"), { timeoutMs: 5000 });
    assert.equal(JSON.parse(await readFile(filePath, "utf8")).httpsEnabled, true);
  } finally {
    p.close();
    await real.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("a forwarding adapter that throws: the address goes back, and the switch's line keeps the error after the rollback's save", async () => {
  const turnOn = offer("turn_on");
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [turnOn] }), {
    act: async () => { throw new Error("The forwarding service stopped unexpectedly."); },
  });
  const p = await panel({ status: stoppedLocal(), forwarding, answers: ["Turn on"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    p.toggle("Tailscale").click();
    await waitFor(() => p.note() !== null);
    assert.equal(p.note(), "The forwarding service stopped unexpectedly.");
    assert.deepEqual(p.calls.filter(([call]) => call === "save").map(([, payload]) => (payload as Json).externalUrl), [ORIGIN, ""]);
    assert.equal(p.toggle("Tailscale").checked, false);
    await waitFor(() => !p.doc.querySelector<HTMLInputElement>('[aria-label="Start or stop server"] input')!.disabled);
  } finally {
    p.close();
  }
});

test("a rollback refused because another window cleared the address says no address is saved now, and the switch shows off", async () => {
  let p = null as unknown as Awaited<ReturnType<typeof panel>>;
  const turnOn = offer("turn_on");
  const off = view("off", { targetPort: null, offers: [turnOn] });
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [turnOn] }), {
    act: async () => {
      p.saveElsewhere({ externalUrl: "", sessionDurationDays: 3 });
      return { kind: "failed", view: off };
    },
  });
  p = await panel({ status: stoppedLocal(), forwarding, answers: ["Turn on"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    p.toggle("Tailscale").click();
    await waitFor(() => p.note() !== null);
    assert.equal(p.note(), "Tailscale refused the change. Nothing was changed. The settings changed meanwhile, and no address is saved now.");
    assert.equal(p.calls.filter(([call]) => call === "refused").length, 1);
    assert.equal(p.state.status.settings.sessionDurationDays, 3);
    assert.equal(p.toggle("Tailscale").checked, false);
  } finally {
    p.close();
  }
});

test("Use this address offers this Mac's name on 443 even when the saved proxy address has a port, and the write is for 443", async () => {
  const proxy = "https://proxy.example.com:8443";
  const before: Json = { ...view("off", { targetPort: null }), addressMatches: false, address: { host: "proxy.example.com", servePort: 8443, origin: proxy } };
  before.forwarding = { ...before.forwarding, servePort: 8443 };
  const turnOn = offer("turn_on");
  const forwarding = fakeForwarding(before, {
    readOverride: async (override: Json) => override.externalUrl === ORIGIN ? view("off", { targetPort: null }) : before,
    act: async () => ({ kind: "done", view: view("on", { offers: [offer("turn_off")] }) }),
  });
  const p = await panel({ status: stoppedTailscale({ externalUrl: proxy }), forwarding, answers: ["Turn on"] });
  try {
    await waitFor(() => Boolean(p.button("Use this address")));
    assert.match(p.text(), new RegExp(`${ORIGIN.replace(/\./g, "\\.")}Use this address`));
    assert.doesNotMatch(p.text(), /ts\.net:8443/);
    const save = p.manager.saveSettings;
    p.manager.saveSettings = async (input: Json) => {
      if (input.externalUrl === ORIGIN) forwarding.current = view("off", { targetPort: null, offers: [turnOn] });
      return save(input);
    };
    p.button("Use this address")!.click();
    await waitFor(() => forwarding.acts.length === 1);
    assert.equal(forwarding.acts[0].bound.servePort, 443);
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn on Tailscale?"]);
    assert.equal(p.state.status.settings.externalUrl, ORIGIN);
  } finally {
    p.close();
  }
});

test("Use this address for a saved proxy address goes through the Turn on dialog and the write; a failed write puts the old address back with one line", async () => {
  const proxy = "https://proxy.example.com";
  const before = { ...view("off", { targetPort: null }), addressMatches: false, address: { host: "proxy.example.com", servePort: 443, origin: proxy } };
  for (const outcome of ["done", "failed"]) {
    const turnOn = offer("turn_on");
    const forwarding = fakeForwarding(before, {
      readOverride: async () => view("off", { targetPort: null }),
      act: async () => outcome === "done" ? { kind: "done", view: view("on", { offers: [offer("turn_off")] }) } : { kind: "failed", view: view("off", { targetPort: null, offers: [turnOn] }) },
    });
    const p = await panel({ status: stoppedTailscale({ externalUrl: proxy }), forwarding, answers: ["Turn on"] });
    try {
      await waitFor(() => Boolean(p.button("Use this address")));
      const save = p.manager.saveSettings;
      p.manager.saveSettings = async (input: Json) => {
        if (input.externalUrl === ORIGIN) forwarding.current = view("off", { targetPort: null, offers: [turnOn] });
        if (input.externalUrl === proxy) forwarding.current = before;
        return save(input);
      };
      p.button("Use this address")!.click();
      await waitFor(() => forwarding.acts.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn on Tailscale?"], outcome);
      const saved = p.calls.filter(([call]) => call === "save").map(([, payload]) => (payload as Json).externalUrl);
      if (outcome === "done") {
        assert.deepEqual(saved, [ORIGIN]);
        assert.equal(p.note(), null);
      } else {
        assert.deepEqual(saved, [ORIGIN, proxy]);
        await waitFor(() => p.note() !== null);
        assert.equal(p.note(), "Tailscale refused the change. Nothing was changed.");
      }
      assert.equal(p.names().includes("start"), false, "the address alone doesn't start the server");
    } finally {
      p.close();
    }
  }
}, 30000);

test("turning Tailscale off asks the Turn off dialog; Cancel keeps it on and sends nothing; Turn off removes the forwarding first, then saves off", async () => {
  const forwarding = fakeForwarding(view("on", { offers: [offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } })] }), {
    act: async () => ({ kind: "done", view: view("off", { targetPort: null }) }),
  });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Cancel", "Turn off"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    p.toggle("Tailscale").click();
    await waitFor(() => p.dialogs.length === 1);
    assert.equal(p.dialogs[0].message, "Turn off Tailscale?");
    assert.equal(p.dialogs[0].detail, `Tailscale will stop forwarding ${ORIGIN} to this server.`);
    assert.deepEqual(p.dialogs[0].buttons, ["Cancel", "Turn off"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(p.names(), []);
    assert.equal(p.toggle("Tailscale").checked, true);
    p.toggle("Tailscale").click();
    await waitFor(() => p.names().includes("save"));
    assert.deepEqual(p.names(), ["act", "save"]);
    assert.equal(forwarding.acts[0].action, "turn_off");
    assert.equal((p.calls.find(([name]) => name === "save")![1] as Json).externalUrl, "");
    await waitFor(() => !p.toggle("Tailscale").checked);
    assert.equal(p.dialogs.length, 2, "no D3 on the verified path");
  } finally {
    p.close();
  }
});

test("a removal that fails or can't be confirmed keeps Tailscale on, with one line that says why; nothing is saved", async () => {
  for (const [kind, line] of [
    ["failed", "Tailscale refused the change. Nothing was changed."],
    ["no_answer", "Tailscale didn't answer, so the plugin can't tell whether the change was applied."],
    ["stale", "Tailscale's settings changed meanwhile. Nothing was changed."],
  ]) {
    const on = view("on", { offers: [offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } })] });
    const forwarding = fakeForwarding(on, { act: async () => ({ kind, reoffer: null, view: on }) });
    const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn off"] });
    try {
      await waitFor(() => p.text().includes("Tailscale connected"));
      p.toggle("Tailscale").click();
      await waitFor(() => p.note() !== null);
      assert.equal(p.note(), line, kind);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(p.names(), ["act"], kind);
      assert.equal(p.toggle("Tailscale").checked, true, kind);
    } finally {
      p.close();
    }
  }
  // Uncertain, but the read after it shows the forwarding gone: removed, so Tailscale turns off.
  const forwarding = fakeForwarding(view("on", { offers: [offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } })] }), {
    act: async () => ({ kind: "no_answer", view: view("off", { targetPort: null }) }),
  });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn off"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    p.toggle("Tailscale").click();
    await waitFor(() => p.names().includes("save"));
    assert.deepEqual(p.names(), ["act", "save"]);
    assert.equal(p.note(), null);
  } finally {
    p.close();
  }
});

test("copy path: the Tailscale row shows the setup command from the real ports, never an off command; mode off shows the stop-forwarding dialog", async () => {
  // The App Store app: Tailscale can't be read, so the commands are shown.
  const unreadable = { available: false, reason: "app_store", commands: copyCommands(443, 41600) };
  const p = await panel({ status: stoppedTailscale({ port: 41600 }), forwarding: fakeForwarding(unreadable), answers: ["Done"] });
  try {
    // After setup the command is behind Show command; the stop warning stays.
    await waitFor(() => Boolean(p.button("Show command")));
    assert.match(p.text(), /Forwarding runs from a Terminal window\./);
    assert.match(p.text(), /Stopping the server doesn't turn off Tailscale forwarding\./);
    assert.equal(p.doc.querySelector('[data-testid="setupCommand"]'), null);
    p.button("Show command")!.click();
    await waitFor(() => Boolean(p.doc.querySelector('[data-testid="setupCommand"]')));
    // The App Store app: the app's own executable, quoted, in the command itself.
    assert.equal(p.doc.querySelector('[data-testid="setupCommand"]')?.textContent, '"/Applications/Tailscale.app/Contents/MacOS/Tailscale" serve --https=443 --set-path=/ http://127.0.0.1:41600');
    const block = p.doc.querySelector('[data-testid="copyCommands"]')!.textContent || "";
    assert.match(block, /Keep the Terminal window open while your devices connect\. To stop, press Control-C\./);
    assert.doesNotMatch(p.text(), /in place of|Use the commands below with the App Store app/);
    assert.equal(p.text().split("Tailscale (App Store app) can't be changed from the plugin. Run the command below.").length, 2, "the status line once");
    // The unreadable-setup warning stays on the copy path.
    assert.match(p.doc.querySelector('[data-testid="forwardingLine"]')?.textContent || "", /Stopping the server doesn't turn off Tailscale forwarding\. Check with tailscale serve status --json\./);
    assert.doesNotMatch(block, /--bg|set-path=\/ off/);
    assert.match(p.text(), /Paste the https:\/\/….ts.net address that tailscale serve printed\./);
    p.toggle("Tailscale").click();
    await waitFor(() => p.dialogs.length === 1);
    assert.equal(p.dialogs[0].message, "Also stop Tailscale forwarding?");
    assert.match(p.dialogs[0].detail, /Press Control-C in the Terminal window running tailscale serve/);
    assert.match(p.dialogs[0].detail, /Closing the window also stops it/);
    assert.deepEqual(p.dialogs[0].buttons, ["Done"]);
    assert.equal((p.calls.find(([name]) => name === "save")![1] as Json).externalUrl, "");
  } finally {
    p.close();
  }
});

test("turning Tailscale on: the add-a-user dialog without users opens Access; the Public Network question with Same network on, then the suggested address is saved and the server starts", async () => {
  const noUsers = await panel({ status: stoppedLocal({ authEnabled: false, authUsers: [] }), answers: ["Open Access settings"] });
  try {
    noUsers.toggle("Tailscale").click();
    await waitFor(() => noUsers.dialogs.length === 1);
    assert.equal(noUsers.dialogs[0].message, "Add a user with a password first.");
    await waitFor(() => noUsers.doc.querySelector("#accessSettingsTab")?.getAttribute("aria-selected") === "true");
    assert.equal(noUsers.calls.filter(([name]) => name === "save").length, 0);
  } finally {
    noUsers.close();
  }
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [offer("turn_on")] }), { act: async () => ({ kind: "done", view: view("on", { offers: [offer("turn_off")] }) }) });
  const p = await panel({ status: stoppedLocal({ host: "0.0.0.0" }), forwarding, answers: ["Turn off and continue", "Turn on"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([name]) => name === "start"));
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn off Public Network?", "Turn on Tailscale?"]);
    assert.deepEqual(p.calls.find(([name]) => name === "save")![1], { ...(p.calls.find(([name]) => name === "save")![1] as Json), externalUrl: ORIGIN, host: "127.0.0.1" });
  } finally {
    p.close();
  }
});

test("the unencrypted Wi-Fi warning before Same network turns on, the Public Network question when Tailscale is on; no Sign out all devices in the panel", async () => {
  const p = await panel({ status: stoppedTailscale(), answers: ["Turn off and continue", "Turn on", "Done"] });
  try {
    assert.equal(p.button("Sign out all devices"), undefined);
    p.toggle("Public Network").click();
    await waitFor(() => p.dialogs.length === 3);
    // Leaving Tailscale this way is the same flow as its toggle: the stop-forwarding dialog on the copy path.
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn off Tailscale?", "Devices on this Wi-Fi connect without encryption.", "Also stop Tailscale forwarding?"]);
    assert.deepEqual(p.dialogs[1].buttons, ["Cancel", "Turn on"]);
    const saved = p.calls.find(([name]) => name === "save")![1] as Json;
    assert.equal(saved.host, "0.0.0.0");
    assert.equal(saved.externalUrl, "");
  } finally {
    p.close();
  }
});

test("Same network on the verified path: the Public Network question is the question, so the forwarding is removed without the Turn off dialog, then the save; a failed removal keeps Tailscale on", async () => {
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const forwarding = fakeForwarding(view("on", { offers: [turnOff] }), { act: async () => ({ kind: "done", view: view("off", { targetPort: null }) }) });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn off and continue", "Turn on"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    p.toggle("Public Network").click();
    await waitFor(() => p.names().includes("save"));
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn off Tailscale?", "Devices on this Wi-Fi connect without encryption."]);
    assert.deepEqual(p.names(), ["act", "save"]);
    assert.equal((p.calls[1][1] as Json).externalUrl, "");
  } finally {
    p.close();
  }
  const failing = fakeForwarding(view("on", { offers: [turnOff] }), { act: async () => ({ kind: "failed", view: view("on", { offers: [turnOff] }) }) });
  const q = await panel({ status: stoppedTailscale(), forwarding: failing, answers: ["Turn off and continue", "Turn on"] });
  try {
    await waitFor(() => q.text().includes("Tailscale connected"));
    q.toggle("Public Network").click();
    await waitFor(() => q.note() !== null);
    assert.equal(q.note(), "Tailscale refused the change. Nothing was changed.");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(q.names(), ["act"]);
    assert.equal(q.toggle("Tailscale").checked, true);
    assert.equal(q.toggle("Public Network").checked, false);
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

test("the port-in-use dialog when another app holds the port: with forwarding on to it, Turn off forwarding is offered", async () => {
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const forwarding = fakeForwarding(view("on_stopped", { offers: [turnOff] }), { act: async () => ({ kind: "done", view: view("off", { targetPort: null }) }) });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn off forwarding"] });
  try {
    p.manager.startResult = { ...p.state.status, state: "error", lastError: "listen EADDRINUSE: address already in use 127.0.0.1:41532" };
    await waitFor(() => p.text().includes("Forwarding stays on while the server is stopped."));
    p.doc.querySelector<HTMLInputElement>('[aria-label="Start or stop server"] input')!.click();
    await waitFor(() => forwarding.acts.length === 1);
    assert.equal(p.dialogs[0].message, "Port 41532 is used by another app.");
    assert.deepEqual(p.dialogs[0].buttons, ["Turn off forwarding", "Open General settings", "Close"]);
    assert.deepEqual(forwarding.acts[0], turnOff);
  } finally {
    p.close();
  }
});

test("the forwarding question on saving a new port: Move acts on the read after the save only when it is the mapping confirmed before; Keep just saves", async () => {
  const before = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const move = offer("move", { confirm: "D8", bound: { state: "other_port", targetPort: 41532, viewerPort: 41600 } });
  const forwarding = fakeForwarding(view("on", { offers: [before] }), { act: async () => ({ kind: "done", view: view("on", { port: 41600, offers: [] }) }) });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Move forwarding"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    const portInput = p.doc.querySelector<HTMLInputElement>('[aria-label="Port"]')!;
    Object.getOwnPropertyDescriptor(p.dom.window.HTMLInputElement.prototype, "value")!.set!.call(portInput, "41600");
    portInput.dispatchEvent(new p.dom.window.Event("input", { bubbles: true }));
    await waitFor(() => portInput.getAttribute("value") === "41600");
    forwarding.read = async () => (forwarding.current = view("other_port", { targetPort: 41532, port: 41600, offers: [offer("turn_off", { confirm: "D8" }), move] }));
    p.doc.querySelector("form")!.dispatchEvent(new p.dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await waitFor(() => forwarding.acts.length === 1);
    assert.equal(p.dialogs[0].message, "Move Tailscale forwarding to port 41600 too?");
    assert.equal(p.dialogs[0].detail, `${ORIGIN} forwards to port 41532, the port this server used until now.`);
    assert.deepEqual(forwarding.acts[0], move);
    assert.equal((p.calls.find(([name]) => name === "save")![1] as Json).port, "41600");
  } finally {
    p.close();
  }
});

test("the forwarding question on saving a new address: on the verified path there is no address to save, so a save with the mapping on asks nothing and writes nothing", async () => {
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const forwarding = fakeForwarding(view("on", { offers: [turnOff] }));
  const p = await panel({ status: stoppedTailscale(), forwarding });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    assert.equal(p.doc.querySelector('[aria-label="HTTPS address"]'), null);
    p.doc.querySelector("form")!.dispatchEvent(new p.dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(p.dialogs.length, 0);
    assert.equal(forwarding.acts.length, 0);
  } finally {
    p.close();
  }
});

test("the connection check runs by itself at a start the panel sees, with no button; only a failure shows, as one line; the copy path has none", async () => {
  const check = { bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: ORIGIN } };
  const forwarding = fakeForwarding(view("on", { check, offers: [offer("turn_off")] }));
  const p = await panel({ status: { ...stoppedTailscale(), state: "running", activeOrigin: ORIGIN }, forwarding });
  try {
    await waitFor(() => p.names().includes("check"));
    assert.equal(p.button("Check connection"), undefined);
    assert.equal(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Open on a device with Tailscale turned on.");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(p.note(), null, "ok shows nothing");
  } finally {
    p.close();
  }
  const failing = fakeForwarding(view("on_stopped", { offers: [offer("turn_off")] }));
  failing.checkConnection = async () => ({ outcome: "no_answer", view: failing.current });
  const q = await panel({ status: stoppedTailscale(), forwarding: failing });
  try {
    await waitFor(() => q.text().includes("Tailscale connected"));
    assert.equal(q.names().includes("check"), false, "nothing is checked while stopped");
    failing.current = view("on", { check, offers: [offer("turn_off")] });
    power(q);
    await waitFor(() => q.note() !== null);
    assert.equal(q.note(), "Connection check failed: no answer at this address. Check that Tailscale is running on this Mac.");
    assert.deepEqual(q.names().filter((name) => name !== "save"), ["start", "check"]);
  } finally {
    q.close();
  }
  const copy = await panel({ status: { ...stoppedTailscale(), state: "running" } });
  try {
    // The Endpoint itself opens the address; no button in Server Status, and no check.
    assert.equal(copy.button("Open in browser"), undefined);
    assert.equal(copy.button("Check connection"), undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(copy.names().includes("check"), false);
  } finally {
    copy.close();
  }
});

test("turning Tailscale on while the server runs checks the connection right after the write; a failure is the one line, with the switch on", async () => {
  const check = { bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: ORIGIN } };
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [offer("turn_on")] }), {
    act: async () => ({ kind: "done", view: view("on", { check, offers: [offer("turn_off")] }) }),
  });
  forwarding.checkConnection = async () => ({ outcome: "certificate", view: forwarding.current });
  const p = await panel({ status: { ...stoppedLocal(), state: "running", url: "http://localhost:41532", activeOrigin: "" }, forwarding, answers: ["Turn on"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    p.manager.saveSettings = (({ save }) => async (payload: Json) => {
      const next = await save(payload);
      // The running server restarts with the saved address.
      p.state.status = { ...next, activeOrigin: next.configuredOrigin };
      return p.state.status;
    })({ save: p.manager.saveSettings });
    p.toggle("Tailscale").click();
    await waitFor(() => p.note() !== null);
    assert.deepEqual(p.names(), ["save", "act", "check"]);
    assert.equal(p.note(), "Connection check failed: the address's certificate isn't ready yet. Restart the server in a minute to check again.");
    assert.equal(p.toggle("Tailscale").checked, true);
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


function setInput(p: Awaited<ReturnType<typeof panel>>, selector: string, value: string) {
  const input = p.doc.querySelector<HTMLInputElement>(selector)!;
  Object.getOwnPropertyDescriptor(p.dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new p.dom.window.Event("input", { bubbles: true }));
  return input;
}

const submitForm = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector("form")!.dispatchEvent(new p.dom.window.Event("submit", { bubbles: true, cancelable: true }));
const power = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector<HTMLInputElement>('[aria-label="Start or stop server"] input')!.click();

test("the switch's write acts only for the account, device and name the user confirmed in the Turn on dialog; another account on the read after the save needs a new click", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [offer("turn_on")] }));
  const p = await panel({ status: stoppedLocal(), forwarding, answers: ["Turn on"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    // The read after the save: the same name, for a different profile and node.
    const other = offer("turn_on", { bound: { profileId: "q", nodeId: "m" } });
    const original = forwarding.read;
    p.manager.saveSettings = (({ save }) => async (payload: Json) => {
      forwarding.read = async () => (forwarding.current = { ...view("off", { targetPort: null, offers: [other] }), identity: { profileId: "q", nodeId: "m", dnsName: DNS, origin: ORIGIN } });
      return save(payload);
    })({ save: p.manager.saveSettings });
    p.toggle("Tailscale").click();
    await waitFor(() => p.note() !== null);
    assert.equal(p.note(), "Tailscale's settings changed meanwhile. Nothing was changed.");
    assert.equal(forwarding.acts.length, 0, "no write for the other account without a new click");
    assert.deepEqual(p.calls.filter(([name]) => name === "save").map(([, payload]) => (payload as Json).externalUrl), [ORIGIN, ""]);
    assert.equal(p.toggle("Tailscale").checked, false);
    void original;
  } finally {
    p.close();
  }
});

for (const [name, forwarding] of [["unavailable service", null], ["unverified service (App Store)", "app_store"]] as const) {
  test(`first-run copy path with the ${name}: the command from the real port before any address, start, then paste the address while running`, async () => {
    const service = forwarding ? fakeForwarding({ available: false, reason: forwarding, commands: copyCommands(443, 41600) }) : null;
    const p = await panel({ status: stoppedLocal({ port: 41600 }), forwarding: service });
    try {
      p.toggle("Tailscale").click();
      await waitFor(() => Boolean(p.doc.querySelector('[data-testid="setupCommand"]')));
      const cli = forwarding ? '"/Applications/Tailscale.app/Contents/MacOS/Tailscale"' : "tailscale";
      assert.equal(p.doc.querySelector('[data-testid="setupCommand"]')?.textContent, `${cli} serve --https=443 --set-path=/ http://127.0.0.1:41600`);
      const block = p.doc.querySelector('[data-testid="copyCommands"]')!.textContent || "";
      assert.match(block, /Start the server, then run this in Terminal and keep the window open:/);
      assert.match(block, /Paste the https:\/\/….ts.net address it prints above, then click Save address\./);
      // The command, then the field, then the paste line, in one block (as the standalone panel).
      assert.ok(p.doc.querySelector('[data-testid="copyCommands"] [aria-label="HTTPS address"]'));
      assert.ok(block.indexOf("serve --https") < block.indexOf("Paste the"));
      assert.doesNotMatch(block, /--bg/);
      assert.equal(p.calls.filter(([call]) => call === "save").length, 0, "nothing saved yet: no address");
      power(p);
      await waitFor(() => p.calls.some(([call]) => call === "start"));
      await waitFor(() => p.doc.querySelector<HTMLInputElement>('[aria-label="HTTPS address"]')?.disabled === false);
      setInput(p, '[aria-label="HTTPS address"]', ORIGIN);
      await waitFor(() => Boolean(p.button("Save address")));
      p.button("Save address")!.click();
      await waitFor(() => p.calls.some(([call, payload]) => call === "save" && (payload as Json).externalUrl === ORIGIN));
      await waitFor(() => p.toggle("Tailscale").checked);
    } finally {
      p.close();
    }
  });
}

test("the forwarding question Keep saves, reads Tailscale again and shows the new line; a Move whose target changed says so and sends nothing", async () => {
  const before = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const forwarding = fakeForwarding(view("on", { offers: [before] }));
  let reads = 0;
  const otherPort = view("other_port", { targetPort: 41532, port: 41600, offers: [offer("turn_off", { confirm: "D8" }), offer("move", { confirm: "D8", bound: { state: "other_port", targetPort: 41532, viewerPort: 41600 } })] });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Keep"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    forwarding.read = async () => { reads += 1; return (forwarding.current = otherPort); };
    setInput(p, '[aria-label="Port"]', "41600");
    submitForm(p);
    await waitFor(() => Boolean(p.button("Change…")));
    assert.equal(p.dialogs[0].message, "Move Tailscale forwarding to port 41600 too?");
    assert.ok(reads >= 1);
    assert.equal(forwarding.acts.length, 0, "Keep and the save itself send nothing");
    assert.equal(p.button("Turn off forwarding"), undefined);
  } finally {
    p.close();
  }
  const moved = fakeForwarding(view("on", { offers: [before] }));
  const q = await panel({ status: stoppedTailscale(), forwarding: moved, answers: ["Move forwarding"] });
  try {
    await waitFor(() => q.text().includes("Tailscale connected"));
    // After the save the mapping points somewhere else: the Move isn't the one confirmed.
    moved.read = async () => (moved.current = view("other_port", { targetPort: 3000, port: 41600, offers: [offer("move", { confirm: "D8", bound: { state: "other_port", targetPort: 3000, viewerPort: 41600 } })] }));
    setInput(q, '[aria-label="Port"]', "41600");
    submitForm(q);
    await waitFor(() => q.text().includes("Tailscale changed meanwhile, so the forwarding wasn't moved."));
    assert.equal(moved.acts.length, 0);
  } finally {
    q.close();
  }
});

test("the banner's Set up Tailscale opens Settings, Tailscale without resolving; turning Tailscale on saves this Mac's address and creates the forwarding, still held; Set up Tailscale then asks to use it, with no Change address on the verified path", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [offer("turn_on")] }), { act: async () => ({ kind: "done", view: view("on", { offers: [offer("turn_off")] }) }) });
  const p = await panel({ status: { ...stoppedLocal({ httpsEnabled: true, httpsCertPath: "/c.pem", httpsKeyPath: "/k.pem" }), settingsRevision: "r1", legacyHttps: { value: true, held: true, notice: "removed" } }, forwarding, answers: ["Cancel", "Turn on", "Use this address"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    p.button("Set up Tailscale")!.click();
    await waitFor(() => p.doc.querySelector("#tailscaleSettingsTab")?.getAttribute("aria-selected") === "true");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(p.calls.some(([call]) => call === "resolve"), false, "no resolution before an address");
    // Cancel in the Turn on dialog: nothing resolved, nothing written, the switch off.
    p.toggle("Tailscale").click();
    await waitFor(() => p.dialogs.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(p.dialogs[0].message, "Turn on Tailscale?");
    assert.deepEqual(p.names().filter((name) => name !== "check"), []);
    assert.equal(p.toggle("Tailscale").checked, false);
    p.toggle("Tailscale").click();
    await waitFor(() => forwarding.acts.length === 1);
    await waitFor(() => p.toggle("Tailscale").checked);
    assert.deepEqual(p.names().filter((name) => name !== "check"), ["save", "act"], "the save and the one write; no resolution and no start");
    assert.equal(forwarding.acts[0].action, "turn_on");
    // The saved address is resolved only by the banner's own confirmation, with the revision shown.
    const revision = p.state.status.settingsRevision;
    p.button("Set up Tailscale")!.click();
    await waitFor(() => p.names().includes("resolve"));
    assert.equal(p.dialogs[2].message, "Use the saved Tailscale address?");
    assert.deepEqual(p.dialogs[2].buttons, ["Cancel", "Use this address"]);
    assert.deepEqual(JSON.parse(JSON.stringify(p.calls.find(([call]) => call === "resolve")![1])), { to: "tailscale", externalUrl: ORIGIN, revision });
  } finally {
    p.close();
  }
});

test("while held, the switch whose write fails clears the address again with one line; the switch stays off", async () => {
  const turnOn = offer("turn_on");
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [turnOn] }), { act: async () => ({ kind: "failed", view: view("off", { targetPort: null, offers: [turnOn] }) }) });
  const p = await panel({ status: { ...stoppedLocal({ httpsEnabled: true, httpsCertPath: "/c.pem", httpsKeyPath: "/k.pem" }), settingsRevision: "r1", legacyHttps: { value: true, held: true, notice: "removed" } }, forwarding, answers: ["Turn on"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([call, payload]) => call === "save" && (payload as Json).externalUrl === ""));
    assert.deepEqual(p.names().filter((name) => name !== "check"), ["save", "act", "save"]);
    await waitFor(() => Boolean(p.note()));
    assert.equal(p.note(), "Tailscale refused the change. Nothing was changed.");
    assert.equal(p.toggle("Tailscale").checked, false);
  } finally {
    p.close();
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
    const real = createServerManager({ settingsStore: createSettingsStore({ filePath }), viewerServerFactory, lanAddressProvider: () => [], tailscaleName: async () => ({ kind: "copy", reason: "app_store" }) });
    // The copy path: the tab has the address field.
    const p = await panel({ status: {}, forwarding: fakeForwarding({ available: false, reason: "app_store", commands: copyCommands(443, 41532) }), answers, real });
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

test("the verified plugin: Set up Tailscale asks about this Mac's name read now, and resolves to that one, leaving the server stopped with one line; Start is the ordinary start; a name that changes while it asks refuses the resolution and keeps the hold", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const now = "https://studio-mac.tail9999.ts.net";
  for (const changes of [false, true]) {
    const dir = await mkdtemp(path.join(tmpdir(), "emps-held-verified-"));
    const filePath = path.join(dir, "settings.json");
    await writeFile(filePath, JSON.stringify({ settingsVersion: 2, sessionSecret: "held-verified-test-secret-0123456789abcdef", host: "127.0.0.1", port: 41532, authEnabled: true, authUsers: [{ username: "admin", role: "admin", passwordHash: hashPassword("pass-1234") }], externalUrl: ORIGIN, httpsEnabled: true }, null, 2));
    let name = now;
    const served: string[] = [];
    const viewerServerFactory = (options: Json) => {
      served.push(options.externalUrl);
      let state = "stopped";
      return { start: async () => { state = "running"; }, stop: async () => { state = "stopped"; }, status: () => ({ state, host: options.host, port: options.port }) };
    };
    const real = createServerManager({ settingsStore: createSettingsStore({ filePath }), viewerServerFactory, lanAddressProvider: () => [], tailscaleName: async () => ({ kind: "name", dnsName: new URL(name).host, origin: name }) });
    const p = await panel({ status: {}, forwarding: fakeForwarding(view("off", { targetPort: null, offers: [offer("turn_on")] })), answers: ["Use this address"], real });
    try {
      await waitFor(() => Boolean(p.button("Set up Tailscale")), { timeoutMs: 5000 });
      if (changes) {
        const box = (p.win as unknown as { eagle: { dialog: { showMessageBox(options: Json): Promise<Json> } } }).eagle.dialog;
        const answer = box.showMessageBox.bind(box);
        box.showMessageBox = async (options: Json) => {
          name = ORIGIN;
          return answer(options);
        };
      }
      p.button("Set up Tailscale")!.click();
      await waitFor(() => p.names().includes(changes ? "refused" : "resolve"), { timeoutMs: 5000 });
      const question = p.dialogs.find((shown) => shown.message === "Use the saved Tailscale address?")!;
      assert.equal(question.detail, `Built-in HTTPS turns off and ${now} is saved. The server stays stopped until you start it. When you start the server, the plugin reads this Mac's Tailscale name again.`, `${changes}: the name read now`);
      assert.deepEqual(question.buttons, ["Cancel", "Use this address"]);
      const file = JSON.parse(await readFile(filePath, "utf8"));
      if (changes) {
        assert.equal(file.httpsEnabled, true);
        assert.equal(file.externalUrl, ORIGIN);
        assert.deepEqual(served, []);
        await waitFor(() => p.text().includes(`This Mac's Tailscale address is now ${ORIGIN}. Nothing was changed.`), { timeoutMs: 5000 });
      } else {
        assert.equal(file.httpsEnabled, false);
        assert.equal(file.externalUrl, now);
        // Resolved only: stopped, with the line; no viewer until Start.
        await waitFor(() => p.text().includes("Built-in HTTPS is off. Start the server to connect."), { timeoutMs: 5000 });
        assert.deepEqual(served, []);
        assert.equal(p.names().includes("start"), false);
        assert.equal(p.doc.querySelector('[data-testid="bannerB1"]'), null);
        // Start: the ordinary start, with its own name read.
        name = ORIGIN;
        await waitFor(() => !p.doc.querySelector<HTMLInputElement>('[aria-label="Start or stop server"] input')!.disabled, { timeoutMs: 5000 });
        power(p);
        await waitFor(() => served.length === 1, { timeoutMs: 5000 });
        assert.deepEqual(served, [ORIGIN]);
      }
    } finally {
      p.close();
      await real.stop().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  }
}, 30000);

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

test("HTTPS Certificates off: the fixed admin link, and no Turn on", async () => {
  const forwarding = fakeForwarding({ ...view("off", { targetPort: null, offers: [] }), httpsReady: false });
  const p = await panel({ status: stoppedTailscale(), forwarding });
  try {
    await waitFor(() => Boolean(p.doc.querySelector('[data-testid="httpsOff"]')));
    assert.match(p.doc.querySelector('[data-testid="httpsOff"]')!.textContent || "", /Turn on HTTPS Certificates in the Tailscale admin console\./);
    assert.equal(p.button("Turn on forwarding"), undefined);
    p.button("Open admin console")!.click();
    await waitFor(() => p.calls.some(([call, url]) => call === "open" && url === "https://login.tailscale.com/admin/dns"));
  } finally {
    p.close();
  }
});

test("every entry point goes through the same dialogs; Keep, Cancel and the save itself send nothing", async () => {
  // A Terminal command (foreground) and the toggle off: the stop-forwarding dialog.
  const fg = await panel({ status: stoppedTailscale(), forwarding: fakeForwarding(view("foreground", { targetPort: null })), answers: ["Done"] });
  try {
    await waitFor(() => fg.text().includes("A Terminal window running tailscale serve"));
    fg.toggle("Tailscale").click();
    await waitFor(() => fg.dialogs.length === 1);
    assert.equal(fg.dialogs[0].message, "Also stop Tailscale forwarding?");
  } finally {
    fg.close();
  }
  // An exact mapping and Same network from Tailscale: the Public Network question, then the unencrypted Wi-Fi warning; Cancel in the unencrypted Wi-Fi warning sends nothing.
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const exact = fakeForwarding(view("on_stopped", { offers: [turnOff] }));
  const lan = await panel({ status: stoppedTailscale(), forwarding: exact, answers: ["Turn off and continue", "Cancel"] });
  try {
    await waitFor(() => lan.text().includes("Forwarding stays on while the server is stopped."));
    lan.toggle("Public Network").click();
    await waitFor(() => lan.dialogs.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(lan.dialogs.map((entry) => entry.message), ["Turn off Tailscale?", "Devices on this Wi-Fi connect without encryption."]);
    assert.equal(exact.acts.length, 0);
    assert.deepEqual(lan.names(), []);
  } finally {
    lan.close();
  }
  // The power button with a port draft: the forwarding question before the save, Keep sends nothing, then it starts.
  const powerMapping = fakeForwarding(view("on_stopped", { offers: [turnOff] }));
  const pw = await panel({ status: stoppedTailscale(), forwarding: powerMapping, answers: ["Keep"] });
  try {
    await waitFor(() => pw.text().includes("Forwarding stays on while the server is stopped."));
    setInput(pw, '[aria-label="Port"]', "41600");
    power(pw);
    await waitFor(() => pw.calls.some(([call]) => call === "start"));
    assert.equal(pw.dialogs[0].message, "Move Tailscale forwarding to port 41600 too?");
    assert.equal(powerMapping.acts.length, 0);
  } finally {
    pw.close();
  }
  // The Tailscale switch with Public Network on: the Public Network question first; Cancel saves nothing.
  const suggest = await panel({ status: stoppedLocal({ host: "0.0.0.0" }), forwarding: fakeForwarding(view("off", { targetPort: null, addressSet: false })), answers: ["Cancel"] });
  try {
    await waitFor(() => suggest.text().includes("Tailscale connected, this Mac is studio-mac."));
    suggest.toggle("Tailscale").click();
    await waitFor(() => suggest.dialogs.length === 1);
    assert.equal(suggest.dialogs[0].message, "Turn off Public Network?");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(suggest.calls.some(([call]) => call === "save"), false);
  } finally {
    suggest.close();
  }
});

test("the add-a-user dialog at Start with an address and no users; another Tailscale name has no field (the next start uses this Mac's name); the detail with a refusal", async () => {
  const p = await panel({ status: stoppedTailscale({ authEnabled: false, authUsers: [] }), answers: ["Cancel"] });
  try {
    power(p);
    await waitFor(() => p.dialogs.length === 1);
    assert.equal(p.dialogs[0].message, "Add a user with a password first.");
    assert.equal(p.calls.some(([call]) => call === "start"), false);
  } finally {
    p.close();
  }
  const manual = { ...view("off", { targetPort: null }), address: { host: "other.tail1234.ts.net", servePort: 443, origin: "https://other.tail1234.ts.net" }, addressMatches: false };
  const q = await panel({ status: stoppedTailscale({ externalUrl: "https://other.tail1234.ts.net" }), forwarding: fakeForwarding(manual) });
  try {
    await waitFor(() => q.text().includes("Tailscale connected, this Mac is studio-mac."));
    assert.equal(q.button("Use this address"), undefined);
    assert.equal(q.doc.querySelector('[data-testid="httpsAddressSection"]'), null);
  } finally {
    q.close();
  }
  const r = await panel({ status: { ...stoppedTailscale({ externalUrl: "http://studio-mac.tail1234.ts.net" }), startBlock: { code: "remote_url_invalid", fix: "" } } });
  try {
    assert.match(r.doc.querySelector('[data-testid="routeLine"]')?.textContent || "", /The HTTPS address isn't valid\. Use the address that starts with https:\/\/\./);
  } finally {
    r.close();
  }
});

test("a failed check stays with its next step until the state changes", async () => {
  const check = { bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: ORIGIN } };
  const forwarding = fakeForwarding(view("on", { check, offers: [offer("turn_off")] }));
  forwarding.checkConnection = async () => ({ outcome: "no_answer", view: forwarding.current });
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding });
  try {
    const failed = "Connection check failed: no answer at this address. Check that Tailscale is running on this Mac.";
    await waitFor(() => p.note() === failed);
    await new Promise((resolve) => setTimeout(resolve, 3300));
    assert.equal(p.note(), failed, "an error stays");
    power(p);
    await waitFor(() => p.calls.some(([call]) => call === "stop"));
    await waitFor(() => p.note() === null);
  } finally {
    p.close();
  }
}, 10000);

test("running with the forwarding removed elsewhere: the QR faded, its caption points to the tab, whose one line has Turn on; no Open in browser", async () => {
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding: fakeForwarding(view("off", { targetPort: null, offers: [offer("turn_on")] })) });
  try {
    await waitFor(() => p.doc.querySelector('[data-testid="qrCaption"]')?.textContent === "Tailscale doesn't forward to this server. See Settings, Tailscale.");
    await waitFor(() => p.doc.querySelector('[aria-label="QR code"] img')?.getAttribute("data-muted") === "true");
    assert.deepEqual(p.lines(), ["Tailscale doesn't forward this address to the server. Turn on"]);
    assert.equal(p.button("Check connection"), undefined);
    assert.equal(p.button("Open in browser"), undefined);
    assert.equal(p.toggle("Tailscale").checked, true);
  } finally {
    p.close();
  }
});

test("the line's Turn on asks the Turn on dialog, then one write; Cancel sends nothing; a failure is the one line", async () => {
  const turnOn = offer("turn_on", { confirm: "D14", bound: { state: "null_config" } });
  const forwarding = fakeForwarding(view("null_config", { targetPort: null, offers: [turnOn] }), {
    act: async () => ({ kind: "refused", reason: "port_in_use", view: view("null_config", { targetPort: null, offers: [turnOn] }) }),
  });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Cancel", "Turn on", "Turn on"] });
  try {
    await waitFor(() => Boolean(p.button("Turn on")));
    p.button("Turn on")!.click();
    await waitFor(() => p.dialogs.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(forwarding.acts.length, 0);
    p.button("Turn on")!.click();
    await waitFor(() => p.note() !== null);
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn on Tailscale?", "Turn on Tailscale?", "Tailscale has no Serve settings for this account."]);
    assert.deepEqual(forwarding.acts, [turnOn]);
    assert.equal(p.note(), "Another app is using port 41532. Choose another port in General.");
    assert.deepEqual(p.names(), ["act"], "the link saves nothing");
  } finally {
    p.close();
  }
});


test("a status toggle saves only itself; the port draft is neither saved nor lost, with no dialog", async () => {
  const forwarding = fakeForwarding(view("on", { offers: [offer("turn_off", { bound: { state: "on", targetPort: 41532 } })] }));
  const p = await panel({ status: stoppedTailscale({ autoStart: false }), forwarding, answers: [] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    setInput(p, '[aria-label="Port"]', "41600");
    p.toggle("Auto start").click();
    await waitFor(() => p.calls.some(([call]) => call === "save"));
    const saves = p.calls.filter(([call]) => call === "save").map(([, payload]) => payload as Json);
    assert.equal(saves.length, 1);
    assert.deepEqual([saves[0].autoStart, Number(saves[0].port), saves[0].externalUrl], [true, 41532, ORIGIN]);
    assert.equal(p.dialogs.length, 0, "no D15");
    assert.equal(forwarding.acts.length, 0, "the mapping is unchanged");
    await waitFor(() => p.doc.querySelector<HTMLInputElement>('[aria-label="Port"]')?.value === "41600");
    assert.equal(p.toggle("Auto start").checked, true);
    // Password protection takes the users along, still not the port or the address.
    p.toggle("Password protection").click();
    await waitFor(() => p.calls.filter(([call]) => call === "save").length === 2);
    const second = p.calls.filter(([call]) => call === "save")[1][1] as Json;
    assert.deepEqual([second.authEnabled, Number(second.port), second.externalUrl, second.authUsers.length], [false, 41532, ORIGIN, 1]);
    assert.equal(p.dialogs.length, 0);
  } finally {
    p.close();
  }
});

test("an address naming another Mac keeps its QR; this Mac's own unforwarded address mutes it; no route line either way", async () => {
  const other = "https://other-mac.tail1234.ts.net";
  const manual = { ...view("off", { targetPort: null, offers: [] }), address: { host: "other-mac.tail1234.ts.net", servePort: 443, origin: other }, addressMatches: false };
  const p = await panel({ status: { ...stoppedTailscale({ externalUrl: other }), url: other, state: "running" }, forwarding: fakeForwarding(manual) });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    await waitFor(() => Boolean(p.doc.querySelector('[aria-label="QR code"] img')));
    assert.equal(p.doc.querySelector('[aria-label="QR code"] img')?.getAttribute("data-muted"), null);
    assert.notEqual(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Tailscale doesn't forward to this server. See Settings, Tailscale.");
    assert.equal(p.doc.querySelector('[data-testid="routeLine"]'), null);
  } finally {
    p.close();
  }
});

test("no \"Via Tailscale, encrypted\" route line in any state", async () => {
  const route = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector('[data-testid="routeLine"]')?.textContent || "";
  const running = { ...stoppedTailscale(), state: "running" };
  for (const [name, current, status, shown] of [
    ["running, on", view("on"), running, true],
    ["running, off", view("off", { targetPort: null }), running, false],
    ["running, other port", view("other_port", { targetPort: 41999 }), running, false],
    ["running, HTTPS Certificates off", { ...view("off", { targetPort: null }), httpsReady: false }, running, false],
    ["stopped, on", view("on_stopped"), stoppedTailscale(), false],
    ["copy path, stopped", { available: false, reason: "not_allowlisted", commands: copyCommands(443, 41532) }, stoppedTailscale(), true],
  ] as const) {
    const p = await panel({ status, forwarding: fakeForwarding(current as Json) });
    try {
      await waitFor(() => Boolean(p.doc.querySelector('[data-testid="tailscaleStatus"]')?.textContent?.match(/connected|checked|version/)));
      await new Promise((resolve) => setTimeout(resolve, 30));
      void shown;
      assert.equal(/Via Tailscale, encrypted/.test(route(p)), false, `${name}: ${route(p)}`);
    } finally {
      p.close();
    }
  }
}, 20000);

test("a check still running when the server stops and starts again is dropped: no line and no view from it", async () => {
  const check = { bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: ORIGIN } };
  const forwarding = fakeForwarding(view("on", { check, offers: [offer("turn_off")] }));
  const pending: Array<(value: Json) => void> = [];
  forwarding.checkConnection = () => new Promise((resolve) => { pending.push(resolve); });
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding });
  try {
    // The check at the start the panel sees is in flight.
    await waitFor(() => pending.length === 1);
    power(p);
    await waitFor(() => p.calls.some(([call]) => call === "stop"));
    await waitFor(() => !p.doc.querySelector<HTMLInputElement>('[aria-label="Start or stop server"] input')!.disabled);
    power(p);
    await waitFor(() => p.calls.some(([call]) => call === "start"));
    await waitFor(() => pending.length === 2);
    // The late answer: an error and a view that says other_port.
    pending[0]({ outcome: "no_answer", view: view("other_port", { targetPort: 41999 }) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(p.note(), null);
    assert.deepEqual(p.lines(), []);
    // The new start's own check still answers.
    pending[1]({ outcome: "another_server", view: forwarding.current });
    await waitFor(() => p.note() === "Connection check failed: another server answered at this address.");
  } finally {
    p.close();
  }
});

test("Tailscale off shows the status line only, unless a forwarding is left on (Turn off); HTTPS Certificates off: no line", async () => {
  const off = await panel({ status: stoppedLocal(), forwarding: fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [offer("turn_on")] })) });
  try {
    await waitFor(() => off.text().includes("Tailscale connected, this Mac is studio-mac."));
    assert.deepEqual(off.lines(), []);
    assert.equal(off.button("Turn on"), undefined);
  } finally {
    off.close();
  }
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532 } });
  const left = fakeForwarding(view("on_stopped", { addressSet: false, offers: [turnOff] }), { act: async () => ({ kind: "done", view: view("off", { targetPort: null, addressSet: false }) }) });
  const cleanup = await panel({ status: stoppedLocal(), forwarding: left });
  try {
    await waitFor(() => Boolean(cleanup.button("Turn off")));
    assert.deepEqual(cleanup.lines(), [`Tailscale still forwards ${ORIGIN} to port 41532. Turn off`]);
    // Server Status points to it.
    assert.equal(cleanup.doc.querySelector('[data-testid="statusForwarding"]')?.textContent, `Tailscale still forwards ${ORIGIN} to port 41532. See Settings, Tailscale.`);
    // The link is the click: no dialog, one write, nothing saved.
    cleanup.button("Turn off")!.click();
    await waitFor(() => cleanup.lines().length === 0);
    assert.deepEqual(left.acts, [turnOff]);
    assert.equal(cleanup.dialogs.length, 0);
    assert.deepEqual(cleanup.names(), ["act"]);
  } finally {
    cleanup.close();
  }
  const httpsOff = await panel({ status: stoppedTailscale(), forwarding: fakeForwarding({ ...view("off", { targetPort: null }), httpsReady: false }) });
  try {
    await waitFor(() => Boolean(httpsOff.doc.querySelector('[data-testid="httpsOff"]')));
    assert.deepEqual(httpsOff.lines(), []);
  } finally {
    httpsOff.close();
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


test("Tailscale mode off still shows a mapping to an older port with Change… and the change-port dialog; an off line stays hidden", async () => {
  const otherPort = view("other_port", { targetPort: 41532, port: 41600, offers: [offer("turn_off", { confirm: "D8", bound: { state: "other_port", targetPort: 41532, viewerPort: null } })] });
  const forwarding = fakeForwarding(otherPort);
  const p = await panel({ status: stoppedLocal({ port: 41600 }), forwarding, answers: ["Cancel"] });
  try {
    await waitFor(() => Boolean(p.button("Change…")));
    assert.deepEqual(p.lines(), [`Tailscale forwards ${ORIGIN} to port 41532, not to this server's port 41600. Change…`]);
    p.button("Change…")!.click();
    await waitFor(() => p.dialogs.length === 1);
    assert.equal(p.dialogs[0].message, "Change the forwarding to port 41532?");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(forwarding.acts.length, 0, "Cancel sends nothing");
  } finally {
    p.close();
  }
});

test("running with this server's mapping but HTTPS Certificates off: no encrypted route line; the switch stays on and removes it", async () => {
  const mapped = { ...view("on", { offers: [offer("turn_off", { bound: { state: "on", targetPort: 41532 } })] }), httpsReady: false };
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding: fakeForwarding(mapped) });
  try {
    await waitFor(() => Boolean(p.doc.querySelector('[data-testid="httpsOff"]')));
    assert.doesNotMatch(p.doc.querySelector('[data-testid="routeLine"]')?.textContent || "", /Via Tailscale/);
    assert.equal(p.toggle("Tailscale").checked, true);
    assert.deepEqual(p.lines(), []);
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

// ---- The Tailscale tab, the Server Status forwarding line, the filled-in
// address, Tailscale not connected, and Check connection whenever Tailscale mode is on ----

const statusSection = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector("section")!;
const buttonIn = (root: Element, label: string) => Array.from(root.querySelectorAll("button")).find((element) => element.textContent === label) as HTMLButtonElement | undefined;

test("while the server runs the switch isn't locked: off removes the forwarding, on creates it again; Server Status shows no forwarding line in these normal states", async () => {
  const turnOn = offer("turn_on");
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const forwarding = fakeForwarding(view("on", { offers: [turnOff] }), {
    act: async (chosen) => ({ kind: "done", view: chosen.action === "turn_on" ? view("on", { offers: [turnOff] }) : view("off", { targetPort: null, offers: [turnOn] }) }),
  });
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding, answers: ["Turn off", "Turn on"] });
  try {
    const statusLine = () => statusSection(p).querySelector('[data-testid="statusForwarding"]');
    await waitFor(() => p.text().includes("Tailscale connected"));
    assert.equal(statusLine(), null);
    assert.match(p.text(), /Settings are locked while the server is running/);
    assert.equal(p.toggle("Tailscale").disabled, false, "not locked while the server runs");
    p.toggle("Tailscale").click();
    await waitFor(() => p.names().includes("save"));
    assert.equal(p.dialogs[0].message, "Turn off Tailscale?");
    assert.deepEqual(p.names(), ["act", "save"]);
    await waitFor(() => !p.toggle("Tailscale").checked && !p.toggle("Tailscale").disabled);
    p.toggle("Tailscale").click();
    await waitFor(() => p.names().filter((name) => name === "act").length === 2);
    await waitFor(() => p.toggle("Tailscale").checked);
    assert.equal(p.dialogs[1].message, "Turn on Tailscale?");
    assert.deepEqual(forwarding.acts.map((entry: Json) => entry.action), ["turn_off", "turn_on"]);
    assert.deepEqual(p.names().filter((name) => name !== "check"), ["act", "save", "save", "act"], "no start or stop");
    assert.equal(statusLine(), null, "forwarding on and running: nothing to say");
  } finally {
    p.close();
  }
});

test("on the copy path the HTTPS address stays editable while the server runs and Save address saves it; on the verified path there is no field", async () => {
  const unreadable = { available: false, reason: "app_store", commands: copyCommands(443, 41532) };
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding: fakeForwarding(unreadable) });
  try {
    const input = () => p.doc.querySelector<HTMLInputElement>('[aria-label="HTTPS address"]')!;
    await waitFor(() => input().disabled === false);
    assert.equal(p.doc.querySelector<HTMLInputElement>('[aria-label="Port"]')!.disabled, true, "the rest of the form stays locked");
    // Running: nothing to act on, so no line; stopped, the copy path's warning.
    assert.equal(statusSection(p).querySelector('[data-testid="statusForwarding"]'), null);
    setInput(p, '[aria-label="HTTPS address"]', `${ORIGIN}:8443`);
    await waitFor(() => Boolean(p.button("Save address")));
    p.button("Save address")!.click();
    await waitFor(() => p.calls.some(([call, payload]) => call === "save" && (payload as Json).externalUrl === `${ORIGIN}:8443`));
  } finally {
    p.close();
  }
  const q = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding: fakeForwarding(view("on", { offers: [offer("turn_off")] })) });
  try {
    await waitFor(() => q.text().includes("Tailscale connected"));
    assert.equal(q.doc.querySelector('[aria-label="HTTPS address"]'), null);
    assert.equal(q.toggle("Tailscale").disabled, false);
  } finally {
    q.close();
  }
});

test("with this server's forwarding already on, turning Tailscale on asks nothing and saves this Mac's name on 443 as its one save, with no address field; turning it off removes the forwarding and clears it", async () => {
  const forwarding = fakeForwarding(view("on_stopped", { addressSet: false, offers: [offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } })] }), {
    act: async () => ({ kind: "done", view: view("off", { targetPort: null }) }),
  });
  const p = await panel({ status: stoppedLocal(), forwarding, answers: ["Turn off"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    assert.equal(p.doc.querySelector('[aria-label="HTTPS address"]'), null);
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([call]) => call === "start"));
    assert.deepEqual(p.names(), ["save", "start"], "one save, the switch's own, and no write");
    assert.equal(p.dialogs.length, 0);
    assert.equal((p.calls[0][1] as Json).externalUrl, ORIGIN);
    assert.equal(p.doc.querySelector('[aria-label="HTTPS address"]'), null);
    assert.doesNotMatch(p.text(), /The address was filled in from Tailscale/);
    await waitFor(() => p.toggle("Tailscale").checked && !p.toggle("Tailscale").disabled);
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([call, payload]) => call === "save" && (payload as Json).externalUrl === ""));
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn off Tailscale?"]);
    assert.equal(forwarding.acts[0].action, "turn_off");
  } finally {
    p.close();
  }
});

test("the 10 s status refresh shows a disconnect and a connect; while not connected the switch saves nothing", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [] }));
  let reads = 0;
  const read = forwarding.read;
  forwarding.read = async (override?: Json) => { if (!override) reads += 1; return read(override); };
  const p = await panel({ status: stoppedLocal(), forwarding });
  try {
    // The refresh runs only while the window is visible; JSDOM reports it hidden by default.
    Object.defineProperty(p.doc, "visibilityState", { value: "visible", configurable: true });
    const status = () => p.doc.querySelector('[data-testid="tailscaleStatus"]')?.textContent;
    await waitFor(() => status() === "Tailscale connected, this Mac is studio-mac.");
    // Connected, then the Mac disconnects: shown within about 10 s, by reading again.
    const before = reads;
    forwarding.current = { available: false, reason: "not_connected", commands: copyCommands(443, 41532) };
    await waitFor(() => status() === "Tailscale is installed but not connected. Open Tailscale and connect.", { timeoutMs: 12000 });
    assert.ok(reads > before, "the status was read again");
    p.toggle("Tailscale").click();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(p.calls.filter(([call]) => call === "save").length, 0);
    assert.equal(p.doc.querySelector('[data-testid="setupCommand"]'), null, "no command: the next step is to connect");
    // And it connects again.
    forwarding.current = view("off", { targetPort: null, addressSet: false, offers: [] });
    await waitFor(() => status() === "Tailscale connected, this Mac is studio-mac.", { timeoutMs: 12000 });
    assert.equal(forwarding.acts.length, 0);
  } finally {
    p.close();
  }
}, 35000);

test("stopped, nothing is checked; running without a check offer (forwarding off), nothing is sent and the tab's own line says why", async () => {
  const check = { bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: ORIGIN } };
  const forwarding = fakeForwarding(view("on_stopped", { check, offers: [offer("turn_off")] }));
  const p = await panel({ status: stoppedTailscale(), forwarding });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(p.names(), []);
    assert.equal(p.note(), null);
  } finally {
    p.close();
  }
  const off = fakeForwarding(view("off", { targetPort: null, offers: [offer("turn_on")] }));
  const q = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding: off });
  try {
    await waitFor(() => q.lines().length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(q.names(), []);
    assert.equal(q.note(), null);
    assert.deepEqual(q.lines(), ["Tailscale doesn't forward this address to the server. Turn on"]);
  } finally {
    q.close();
  }
});


const collapse = async (p: Awaited<ReturnType<typeof panel>>) => {
  p.doc.querySelector<HTMLButtonElement>("#settingsToggleButton")!.click();
  await waitFor(() => p.doc.querySelector("#settingsPanel")?.hasAttribute("hidden") === true);
};
const statusLineText = (p: Awaited<ReturnType<typeof panel>>) => statusSection(p).querySelector('[data-testid="statusForwarding"]')?.textContent || "";

test("Server Status says when forwarding can outlive the server: the copy path's warning, and a mapping still forwarded at another address", async () => {
  const unreadable = { available: false, reason: "app_store", commands: copyCommands(443, 41532) };
  const p = await panel({ status: stoppedTailscale(), forwarding: fakeForwarding(unreadable) });
  try {
    await collapse(p);
    await waitFor(() => statusLineText(p).includes("Stopping the server doesn't turn off Tailscale forwarding."));
    assert.equal(statusSection(p).querySelectorAll('[data-testid="statusForwarding"] button').length, 0);
  } finally {
    p.close();
  }
  // The address moved to :8443 with Keep in the forwarding question: the old mapping on 443 is still forwarded.
  const oldOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const moved = { ...view("off", { targetPort: null, offers: [offer("turn_on", { bound: { servePort: 8443 } })] }), address: { host: DNS, servePort: 8443, origin: `${ORIGIN}:8443` }, forwarding: { code: "off", style: "normal", servePort: 8443, targetPort: null, listener: null, offers: [offer("turn_on", { bound: { servePort: 8443 } })] }, alsoForwarded: [{ servePort: 443, origin: ORIGIN, offer: oldOff }] };
  const forwarding = fakeForwarding(moved);
  const q = await panel({ status: stoppedTailscale({ externalUrl: `${ORIGIN}:8443` }), forwarding, answers: ["Turn on"] });
  try {
    await collapse(q);
    await waitFor(() => statusLineText(q).includes(`Tailscale also forwards ${ORIGIN} to this server.`));
    // The missing forwarding at the new address is the tab's; the mapping still forwarded is
    // the one to act on, in Settings, Tailscale.
    assert.equal(statusLineText(q), `Tailscale also forwards ${ORIGIN} to this server. See Settings, Tailscale.`);
    assert.equal(statusSection(q).querySelectorAll('[data-testid="statusForwarding"] button').length, 0);
  } finally {
    q.close();
  }
  // Tailscale off: the old mapping alone, with its Turn off, which acts once.
  const off = fakeForwarding({ ...moved, alsoForwarded: [{ servePort: 443, origin: ORIGIN, offer: oldOff }] }, { act: async () => ({ kind: "done", view: { ...moved, alsoForwarded: [] } }) });
  const r = await panel({ status: stoppedLocal(), forwarding: off });
  try {
    await waitFor(() => statusLineText(r).startsWith(`Tailscale also forwards ${ORIGIN} to this server.`));
    buttonIn(r.doc.querySelector("#tailscaleSettingsPanel")!, "Turn off")!.click();
    await waitFor(() => off.acts.length === 1);
    assert.deepEqual(off.acts[0], oldOff);
  } finally {
    r.close();
  }
});

test("on the copy path and with a manual address there is no check, stopped or running (and no Open in browser button)", async () => {
  const other = "https://other-mac.tail1234.ts.net";
  const manual = { ...view("off", { targetPort: null, offers: [] }), address: { host: "other-mac.tail1234.ts.net", servePort: 443, origin: other }, addressMatches: false };
  for (const [name, current, extra] of [
    ["copy path", { available: false, reason: "app_store", commands: copyCommands(443, 41532) }, {}],
    ["manual address", manual, { externalUrl: other }],
    ["no service", null, {}],
  ] as const) {
    for (const state of ["stopped", "running"]) {
      const p = await panel({ status: { ...stoppedTailscale(extra), state, ...(state === "running" && extra.externalUrl ? { url: extra.externalUrl } : {}) }, forwarding: current ? fakeForwarding(current as Json) : null });
      try {
        await waitFor(() => p.text().includes("Tailscale"), { timeoutMs: 3000 });
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(p.button("Check connection"), undefined, `${name}, ${state}`);
        assert.equal(p.names().includes("check"), false, `${name}, ${state}: nothing checked`);
        assert.equal(p.button("Open in browser"), undefined);
      } finally {
        p.close();
      }
    }
  }
});

test("messages point only to controls that are there: a Terminal forwarding's line, and Funnel's line in Server Status", async () => {
  const fg = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding: fakeForwarding(view("foreground", { targetPort: null })) });
  try {
    await waitFor(() => fg.lines().length === 1);
    assert.deepEqual(fg.lines(), [`A Terminal window running tailscale serve forwards ${ORIGIN}. To stop it, press Control-C there.`]);
    assert.equal(fg.button("Turn on"), undefined);
    assert.equal(fg.names().includes("check"), false, "a Terminal forwarding isn't checked");
  } finally {
    fg.close();
  }
  const funnel = await panel({ status: stoppedTailscale(), forwarding: fakeForwarding(view("funnel", { targetPort: null })) });
  try {
    await collapse(funnel);
    await waitFor(() => statusLineText(funnel) === `${ORIGIN} has Funnel settings in Tailscale, which the plugin doesn't change. See Settings, Tailscale.`);
    assert.doesNotMatch(statusLineText(funnel), /below/);
  } finally {
    funnel.close();
  }
});


test("with a mapping, one 10 s refresh reads Tailscale and the listener together; a cached probe never hides a disconnect; a later action wins over a slow read", async () => {
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const forwarding = fakeForwarding(view("on_stopped", { offers: [turnOff] }), { act: async () => ({ kind: "done", view: view("off", { targetPort: null }) }) });
  // A probe answers at once from the view it was given; a Tailscale read takes a while (the
  // reviewer's interleaving: the probe's result is rendered before the read comes back).
  let delayMs = 300;
  let inFlight = 0;
  forwarding.refreshProbe = async (current: Json) => current.available
    ? { ...current, forwarding: { ...current.forwarding, code: "on_listener", style: "error", listener: "accepted" } }
    : current;
  forwarding.read = async (override?: Json) => {
    if (override) return forwarding.current;
    const value = forwarding.current;
    inFlight += 1;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    inFlight -= 1;
    return value;
  };
  const p = await panel({ status: stoppedTailscale(), forwarding });
  try {
    Object.defineProperty(p.doc, "visibilityState", { value: "visible", configurable: true });
    const status = () => p.doc.querySelector('[data-testid="tailscaleStatus"]')?.textContent;
    const line = () => p.doc.querySelector('[data-testid="forwardingLine"]')?.textContent || "";
    await waitFor(() => line().startsWith("Forwarding stays on while the server is stopped."));
    // The Mac disconnects: shown at the next refresh, whatever the probe says.
    forwarding.current = { available: false, reason: "not_connected", commands: copyCommands(443, 41532) };
    await waitFor(() => status() === "Tailscale is installed but not connected. Open Tailscale and connect.", { timeoutMs: 12000 });
    // Connected again, and something listens on the mapping's port: the same refresh shows both.
    forwarding.current = view("on_listener", { offers: [turnOff] });
    await waitFor(() => line().startsWith("Another app is listening on port 41532"), { timeoutMs: 12000 });
    assert.equal(status(), "Tailscale connected, this Mac is studio-mac.");
    // A read in flight, then Turn off: the action's result stands when the older read comes back.
    delayMs = 2000;
    await waitFor(() => inFlight > 0, { timeoutMs: 12000 });
    p.button("Turn off")!.click();
    await waitFor(() => line().startsWith("Tailscale doesn't forward this address"));
    await waitFor(() => inFlight === 0, { timeoutMs: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(line().startsWith("Tailscale doesn't forward this address"), line());
    assert.equal(forwarding.acts.length, 1);
  } finally {
    p.close();
  }
}, 50000);

test("after a write's account warning the 10 s refresh keeps running, so the tab follows a sign-out or the other account going away", async () => {
  const turnOn = offer("turn_on");
  // The readback found a second account (the tab's one line); the tab shows that until a read says otherwise.
  const forwarding = fakeForwarding(view("off", { targetPort: null, offers: [turnOn] }), {
    act: async () => ({ kind: "account_changed", view: { available: false, reason: "multiple_accounts", commands: copyCommands(443, 41532) } }),
  });
  let reads = 0;
  const read = forwarding.read;
  forwarding.read = async (override?: Json) => { if (!override) reads += 1; return read(override); };
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn on"] });
  try {
    Object.defineProperty(p.doc, "visibilityState", { value: "visible", configurable: true });
    const status = () => p.doc.querySelector('[data-testid="tailscaleStatus"]')?.textContent;
    await waitFor(() => Boolean(p.button("Turn on")));
    p.button("Turn on")!.click();
    await waitFor(() => forwarding.acts.length === 1);
    await waitFor(() => status() !== "Tailscale connected, this Mac is studio-mac.");
    const before = reads;
    // The Mac signs out: the next refresh says so.
    forwarding.current = { available: false, reason: "not_connected", commands: copyCommands(443, 41532) };
    await waitFor(() => status() === "Tailscale is installed but not connected. Open Tailscale and connect.", { timeoutMs: 12000 });
    assert.ok(reads > before);
    assert.equal(forwarding.acts.length, 1);
  } finally {
    p.close();
  }
}, 30000);

// ---- One warning line in Server Status only when the user must act; the
// host name read from Tailscale on the verified path ----

test("Server Status's one warning line, only when the user must act: forwarding left on with Tailscale off, another app on the port, Tailscale's name not usable; quiet after an ordinary stop; never a button", async () => {
  const cases: Array<[string, Json, Json, string | null]> = [
    ["running, on", view("on", { offers: [offer("turn_off")] }), { ...stoppedTailscale(), state: "running" }, null],
    ["stopped, off", view("off", { targetPort: null, offers: [offer("turn_on")] }), stoppedTailscale(), null],
    ["stopped, still on", view("on_stopped", { offers: [offer("turn_off")] }), stoppedTailscale(), null],
    ["another app", { ...view("on_listener", { offers: [offer("turn_off")] }), forwarding: { ...view("on_listener").forwarding, style: "error", offers: [offer("turn_off")] } }, stoppedTailscale(), `Another app is listening on port 41532, and Tailscale forwards ${ORIGIN} to it. See Settings, Tailscale.`],
    ["not connected", { available: false, reason: "not_connected", commands: copyCommands(443, 41532), verified: true }, stoppedTailscale(), "Tailscale isn't connected. Open Tailscale and connect."],
    ["certificates off", { ...view("off", { targetPort: null }), httpsReady: false }, stoppedTailscale(), "HTTPS Certificates are off in Tailscale. Turn them on in the admin console."],
    ["left on, Tailscale off, stopped", view("on_stopped", { offers: [offer("turn_off")], addressSet: false }), stoppedLocal(), `Tailscale still forwards ${ORIGIN} to port 41532. See Settings, Tailscale.`],
  ];
  for (const [name, current, status, expected] of cases) {
    const p = await panel({ status, forwarding: fakeForwarding(current) });
    try {
      await waitFor(() => Boolean(p.doc.querySelector('[data-testid="tailscaleStatus"]')?.textContent));
      await new Promise((resolve) => setTimeout(resolve, 50));
      const line = statusSection(p).querySelector('[data-testid="statusForwarding"]');
      assert.equal(line?.textContent ?? null, expected, name);
      assert.equal(statusSection(p).querySelectorAll('[data-testid="statusForwarding"] button').length, 0, name);
      assert.equal(statusSection(p).querySelector('[data-testid="routeLine"]'), null, name);
      assert.equal(buttonIn(statusSection(p), "Check connection"), undefined, name);
    } finally {
      p.close();
    }
  }
}, 30000);

test("started without the Tailscale address: Server Status and the tab say why with the next step; the Endpoint is the running viewer's", async () => {
  const forwarding = fakeForwarding({ available: false, reason: "not_connected", commands: copyCommands(443, 41532), verified: true });
  const p = await panel({ status: { ...stoppedTailscale(), state: "running", url: "http://localhost:41532", tailscaleName: { kind: "unusable", reason: "not_connected" } }, forwarding });
  try {
    const expected = "The server started without its Tailscale address. Tailscale isn't connected. Open Tailscale and connect, then restart the server.";
    await waitFor(() => statusLineText(p) === expected);
    assert.equal(p.doc.querySelector('[data-testid="tailscaleProblem"]')?.textContent, expected);
    assert.equal(p.doc.querySelector<HTMLTextAreaElement>("#accessUrl")!.value, "http://localhost:41532");
    assert.equal(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Opens only on this computer.");
    // The verified path: no HTTPS address field and no copy commands, also while not connected.
    assert.equal(p.doc.querySelector('[aria-label="HTTPS address"]'), null);
    assert.equal(p.doc.querySelector('[data-testid="copyCommands"]'), null);
  } finally {
    p.close();
  }
});

test("the HTTPS address field stays where the name can't be read (App Store, more than one account, an unlisted daemon, no service) and for a manual address that isn't a Tailscale name", async () => {
  const cases: Array<[string, Json | null, Json]> = [
    ["App Store", { available: false, reason: "app_store", commands: copyCommands(443, 41532) }, stoppedTailscale()],
    ["more than one account", { available: false, reason: "multiple_accounts", commands: copyCommands(443, 41532), verified: false }, stoppedTailscale()],
    // An unlisted daemon (the version header) is the copy path.
    ["unlisted daemon", { available: false, reason: "not_allowlisted", commands: copyCommands(443, 41532), verified: false }, stoppedTailscale()],
    ["no service", null, stoppedTailscale()],
    ["reverse proxy", view("off", { targetPort: null }), stoppedTailscale({ externalUrl: "https://viewer.home.example" })],
  ];
  for (const [name, current, status] of cases) {
    const p = await panel({ status, forwarding: current ? fakeForwarding(current) : null });
    try {
      await waitFor(() => Boolean(p.doc.querySelector('[aria-label="HTTPS address"]')), { timeoutMs: 3000 });
    } catch {
      assert.fail(`${name}: the field is there`);
    } finally {
      p.close();
    }
  }
}, 20000);


test("turning Tailscale on reads the name again and saves the name read now; with HTTPS Certificates off nothing is saved and the tab says why", async () => {
  const renamed = "studio-mac-2.tail1234.ts.net";
  const turnOn = offer("turn_on", { bound: { host: renamed } });
  const renamedView = (extra: Json = {}) => ({ ...view("off", { targetPort: null, addressSet: false, offers: [turnOn] }), identity: { profileId: "p", nodeId: "n", dnsName: renamed, origin: `https://${renamed}` }, address: { host: renamed, servePort: 443, origin: `https://${renamed}` }, ...extra });
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [] }), { act: async () => ({ kind: "done", view: renamedView({ forwarding: { ...view("on").forwarding } }) }) });
  const p = await panel({ status: stoppedLocal(), forwarding, answers: ["Turn on"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    // The Mac's name changes after the status read.
    forwarding.current = renamedView({ httpsReady: false });
    p.toggle("Tailscale").click();
    await waitFor(() => Boolean(p.doc.querySelector('[data-testid="httpsOff"]')));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(p.calls.filter(([call]) => call === "save").length, 0, "no certificate for the name: nothing is saved");
    forwarding.current = renamedView();
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([call]) => call === "start"));
    assert.equal((p.calls.find(([call]) => call === "save")![1] as Json).externalUrl, `https://${renamed}`);
    assert.equal(forwarding.acts[0].bound.host, renamed);
  } finally {
    p.close();
  }
});

test("while held for built-in HTTPS the switch also saves the name read now, and resolves nothing", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false }));
  const p = await panel({ status: { ...stoppedLocal({ httpsEnabled: true, httpsCertPath: "/c.pem", httpsKeyPath: "/k.pem" }), settingsRevision: "r1", legacyHttps: { value: true, held: true, notice: "removed" } }, forwarding, answers: ["Turn on"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    const renamed = "studio-mac-2.tail1234.ts.net";
    forwarding.current = { ...view("off", { targetPort: null, addressSet: false, offers: [offer("turn_on", { bound: { host: renamed } })] }), identity: { profileId: "p", nodeId: "n", dnsName: renamed, origin: `https://${renamed}` }, address: { host: renamed, servePort: 443, origin: `https://${renamed}` } };
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([call]) => call === "save"));
    assert.equal((p.calls.find(([call]) => call === "save")![1] as Json).externalUrl, "https://studio-mac-2.tail1234.ts.net");
    assert.equal(p.names().includes("resolve"), false);
  } finally {
    p.close();
  }
});

test("running without the Tailscale route (active origin empty): the local QR isn't muted, no forwarding caption, no Check, no Turn on", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, offers: [] }));
  const p = await panel({ status: { ...stoppedTailscale(), state: "running", url: "http://localhost:41532", activeOrigin: "", tailscaleName: { kind: "unusable", reason: "not_connected" } }, forwarding });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(p.doc.querySelector('[aria-label="QR code"] img')?.getAttribute("data-muted"), null);
    assert.equal(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Opens only on this computer.");
    assert.equal(p.button("Check connection"), undefined);
    assert.equal(p.button("Turn on"), undefined);
    assert.equal(p.names().includes("check"), false);
    assert.match(statusLineText(p) || "", /then restart the server\./);
  } finally {
    p.close();
  }
});

test("running with Funnel, Services or Serve settings the plugin can't read: one warning line in Server Status, no button; a Terminal forwarding stays quiet while running", async () => {
  const running = { ...stoppedTailscale(), state: "running" };
  const cases: Array<[string, string, RegExp | null]> = [
    ["funnel", "funnel", /^https:\/\/studio-mac\.tail1234\.ts\.net has Funnel settings in Tailscale, which the plugin doesn't change\. See Settings, Tailscale\.$/],
    ["services", "services", /^Tailscale Services are set up on this Mac, which the plugin doesn't change\. See Settings, Tailscale\.$/],
    ["unreadable", "unknown_keys", /^The plugin couldn't read Tailscale's Serve settings, so it doesn't change them\. See Settings, Tailscale\.$/],
    ["Terminal", "foreground", null],
  ];
  for (const [name, code, expected] of cases) {
    const p = await panel({ status: running, forwarding: fakeForwarding(view(code, { targetPort: null })) });
    try {
      await waitFor(() => Boolean(p.doc.querySelector('[data-testid="tailscaleStatus"]')?.textContent));
      await new Promise((resolve) => setTimeout(resolve, 50));
      const line = statusSection(p).querySelector('[data-testid="statusForwarding"]')?.textContent ?? null;
      if (expected) assert.match(line ?? "", expected, name);
      else assert.equal(line, null, name);
      assert.equal(statusSection(p).querySelectorAll('[data-testid="statusForwarding"] button').length, 0, name);
    } finally {
      p.close();
    }
  }
}, 30000);

test("an address drafted before access is verified: the save still asks the forwarding question and Turn off at the old address acts before the save", async () => {
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const order: string[] = [];
  const forwarding = fakeForwarding(view("on", { offers: [turnOff] }), { act: async () => { order.push("act"); return { kind: "done", view: view("off", { targetPort: null }) }; } });
  // Reads wait: until one answers, the panel can't tell the path and shows the field.
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const read = forwarding.read;
  forwarding.read = async (override?: Json) => {
    await gate;
    return read(override);
  };
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn off forwarding"] });
  try {
    await waitFor(() => Boolean(p.doc.querySelector('[aria-label="HTTPS address"]')));
    setInput(p, '[aria-label="HTTPS address"]', "https://studio-mac.tail1234.ts.net:8443");
    release();
    await waitFor(() => p.text().includes("Tailscale connected"));
    const save = p.manager.saveSettings;
    p.manager.saveSettings = async (payload: Json) => { order.push("save"); return save(payload); };
    submitForm(p);
    await waitFor(() => order.length === 2);
    assert.equal(p.dialogs[0].message, "Turn off Tailscale forwarding at the old address?");
    assert.deepEqual(order, ["act", "save"]);
    assert.deepEqual(forwarding.acts, [turnOff]);
  } finally {
    p.close();
  }
});

test("on the copy path a status toggle saves only itself; the address and port drafts are neither saved nor lost", async () => {
  const forwarding = fakeForwarding({ available: false, reason: "app_store", commands: copyCommands(443, 41532), verified: false });
  const p = await panel({ status: stoppedTailscale({ autoStart: false }), forwarding });
  try {
    await waitFor(() => Boolean(p.doc.querySelector('[aria-label="HTTPS address"]')));
    setInput(p, '[aria-label="Port"]', "41600");
    setInput(p, '[aria-label="HTTPS address"]', "https://studio-mac.tail1234.ts.net:8443");
    p.toggle("Auto start").click();
    await waitFor(() => p.calls.some(([call]) => call === "save"));
    const saves = p.calls.filter(([call]) => call === "save").map(([, payload]) => payload as Json);
    assert.equal(saves.length, 1);
    assert.deepEqual([saves[0].autoStart, Number(saves[0].port), saves[0].externalUrl], [true, 41532, ORIGIN]);
    assert.equal(p.dialogs.length, 0);
    await waitFor(() => p.doc.querySelector<HTMLInputElement>('[aria-label="Port"]')?.value === "41600");
    assert.equal(p.doc.querySelector<HTMLInputElement>('[aria-label="HTTPS address"]')?.value, "https://studio-mac.tail1234.ts.net:8443");
  } finally {
    p.close();
  }
});


test("running on address A with B saved since: the QR and Endpoint are A's, not muted by B's forwarding state, no Check, and a restart is asked for", async () => {
  const other = "https://studio-mac-2.tail1234.ts.net";
  // The view describes the saved address B: forwarding off there, with Turn on and a Check offer.
  const check = { bound: { profileId: "p", nodeId: "n", host: "studio-mac-2.tail1234.ts.net", servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: other } };
  const forB = { ...view("off", { targetPort: null, offers: [offer("turn_on")], check }), identity: { profileId: "p", nodeId: "n", dnsName: "studio-mac-2.tail1234.ts.net", origin: "https://studio-mac-2.tail1234.ts.net" }, address: { host: "studio-mac-2.tail1234.ts.net", servePort: 443, origin: other } };
  const p = await panel({ status: { ...stoppedTailscale({ externalUrl: other }), state: "running", url: ORIGIN, activeOrigin: ORIGIN }, forwarding: fakeForwarding(forB) });
  try {
    const restart = "The server is running with an earlier Tailscale setting. Restart the server to apply the saved one.";
    await waitFor(() => statusLineText(p) === restart);
    assert.equal(p.doc.querySelector('[data-testid="tailscaleProblem"]')?.textContent, restart);
    assert.equal(p.doc.querySelector<HTMLTextAreaElement>("#accessUrl")!.value, ORIGIN);
    assert.equal(p.doc.querySelector('[aria-label="QR code"] img')?.getAttribute("data-muted"), null);
    assert.equal(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Open on a device with Tailscale turned on.");
    assert.equal(p.button("Check connection"), undefined);
  } finally {
    p.close();
  }
  // The same view once the running viewer serves B: its state applies again.
  const q = await panel({ status: { ...stoppedTailscale({ externalUrl: other }), state: "running", url: other, activeOrigin: other }, forwarding: fakeForwarding(forB) });
  try {
    await waitFor(() => q.doc.querySelector('[aria-label="QR code"] img')?.getAttribute("data-muted") === "true");
    assert.equal(q.doc.querySelector('[data-testid="tailscaleProblem"]'), null);
  } finally {
    q.close();
  }
});


const RESTART = "The server is running with an earlier Tailscale setting. Restart the server to apply the saved one.";

test("a saved address with a trailing dot, running on its canonical origin: no restart notice, the check runs, no address field", async () => {
  const check = { bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: ORIGIN } };
  const p = await panel({ status: { ...stoppedTailscale({ externalUrl: `${ORIGIN}.` }), state: "running", url: ORIGIN, activeOrigin: ORIGIN }, forwarding: fakeForwarding(view("on", { check, offers: [offer("turn_off")] })) });
  try {
    await waitFor(() => p.names().includes("check"));
    assert.equal(p.doc.querySelector('[data-testid="tailscaleProblem"]'), null);
    assert.equal(statusLineText(p), "");
    assert.equal(p.doc.querySelector('[aria-label="HTTPS address"]'), null);
  } finally {
    p.close();
  }
});

test("running on A with the address cleared since, and running locally with A saved since: the restart notice in both places, the running route kept", async () => {
  const cleared = await panel({ status: { ...stoppedLocal(), state: "running", url: ORIGIN, activeOrigin: ORIGIN }, forwarding: fakeForwarding(view("on", { offers: [offer("turn_off")] })) });
  try {
    await waitFor(() => statusLineText(cleared) === RESTART);
    assert.equal(cleared.doc.querySelector('[data-testid="tailscaleProblem"]')?.textContent, RESTART);
    assert.equal(cleared.toggle("Tailscale").checked, false);
    assert.equal(cleared.doc.querySelector<HTMLTextAreaElement>("#accessUrl")!.value, ORIGIN);
  } finally {
    cleared.close();
  }
  // As the adapter reads it for a viewer without the route: no Turn on, as the server tests check.
  const added = await panel({ status: { ...stoppedTailscale(), state: "running", url: "http://localhost:41532", activeOrigin: "" }, forwarding: fakeForwarding(view("off", { targetPort: null, offers: [] })) });
  try {
    await waitFor(() => statusLineText(added) === RESTART);
    assert.equal(added.doc.querySelector('[data-testid="tailscaleProblem"]')?.textContent, RESTART);
    assert.equal(added.toggle("Tailscale").checked, true);
    assert.equal(added.doc.querySelector<HTMLTextAreaElement>("#accessUrl")!.value, "http://localhost:41532");
    assert.equal(added.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Opens only on this computer.");
    assert.equal(added.button("Check connection"), undefined);
  } finally {
    added.close();
  }
  // The more specific warning stays for a start that couldn't read the name.
  const failed = await panel({ status: { ...stoppedTailscale(), state: "running", url: "http://localhost:41532", activeOrigin: "", tailscaleName: { kind: "unusable", reason: "not_connected" } }, forwarding: fakeForwarding({ available: false, reason: "not_connected", commands: copyCommands(443, 41532), verified: true }) });
  try {
    await waitFor(() => statusLineText(failed).startsWith("The server started without its Tailscale address."));
  } finally {
    failed.close();
  }
});

test("a draft that the manager reads as the saved origin (trailing dot, case) isn't an address change: no the forwarding question", async () => {
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const forwarding = fakeForwarding(view("on", { offers: [turnOff] }));
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const read = forwarding.read;
  forwarding.read = async (override?: Json) => {
    await gate;
    return read(override);
  };
  const p = await panel({ status: stoppedTailscale(), forwarding });
  try {
    await waitFor(() => Boolean(p.doc.querySelector('[aria-label="HTTPS address"]')));
    setInput(p, '[aria-label="HTTPS address"]', "https://STUDIO-MAC.tail1234.ts.net.");
    release();
    await waitFor(() => p.text().includes("Tailscale connected"));
    submitForm(p);
    await waitFor(() => p.calls.some(([call]) => call === "save"));
    assert.equal(p.dialogs.length, 0);
    assert.equal(forwarding.acts.length, 0);
  } finally {
    p.close();
  }
});


test("turning Tailscale off while Tailscale can't be read on the verified path: no dialog and no write, Tailscale turns off, and one line says the forwarding may still be on", async () => {
  const forwarding = fakeForwarding({ available: false, reason: "not_connected", commands: copyCommands(443, 41532), verified: true });
  const p = await panel({ status: stoppedTailscale(), forwarding });
  try {
    await waitFor(() => p.text().includes("Tailscale is installed but not connected."));
    p.toggle("Tailscale").click();
    await waitFor(() => p.note() !== null);
    assert.equal(p.note(), "The plugin couldn't read Tailscale, so the forwarding may still be on.");
    assert.deepEqual(p.names(), ["save"]);
    assert.equal((p.calls[0][1] as Json).externalUrl, "");
    assert.equal(p.dialogs.length, 0, "no D3: this isn't the copy path");
    assert.equal(forwarding.acts.length, 0);
  } finally {
    p.close();
  }
});

test("one line for each other forwarding state, and a link only where the state needs one", async () => {
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const cases: Array<[string, Json, Json, string[], string[]]> = [
    ["another app on the port", view("on_listener", { offers: [turnOff] }), stoppedTailscale(), [`Another app is listening on port 41532, and Tailscale forwards ${ORIGIN} to it. Turn off`], ["Turn off"]],
    ["Funnel", view("funnel", { targetPort: null }), stoppedTailscale(), [`${ORIGIN} has Funnel settings in Tailscale, which the plugin doesn't change.`], []],
    ["Services", view("services", { targetPort: null }), stoppedLocal(), ["Tailscale Services are set up on this Mac, which the plugin doesn't change."], []],
    ["unreadable Serve", view("unknown_keys", { targetPort: null }), stoppedTailscale(), ["The plugin couldn't read Tailscale's Serve settings, so it doesn't change them."], []],
    ["another port", view("other_port", { targetPort: 3000, offers: [offer("turn_off", { confirm: "D8" })] }), stoppedTailscale(), [`Tailscale forwards ${ORIGIN} to port 3000, not to this server's port 41532. Change…`], ["Change…"]],
    ["also forwarded", { ...view("on", { offers: [turnOff] }), alsoForwarded: [{ servePort: 8443, origin: `${ORIGIN}:8443`, offer: offer("turn_off", { bound: { servePort: 8443 } }) }] }, { ...stoppedTailscale(), state: "running" }, [`Tailscale also forwards ${ORIGIN}:8443 to this server. Turn off`], ["Turn off"]],
    ["left on while stopped", view("on_stopped", { offers: [turnOff] }), stoppedTailscale(), ["Forwarding stays on while the server is stopped. To remove it, turn Tailscale off."], []],
  ];
  for (const [name, current, status, lines, links] of cases) {
    const p = await panel({ status, forwarding: fakeForwarding(current) });
    try {
      await waitFor(() => p.lines().length > 0);
      assert.deepEqual(p.lines(), lines, name);
      const tab = p.doc.querySelector("#tailscaleSettingsPanel")!;
      const shown = Array.from(tab.querySelectorAll('[data-testid="forwardingLine"] button')).map((element) => element.textContent);
      assert.deepEqual(shown, links, name);
      assert.equal(p.button("Check connection"), undefined, name);
    } finally {
      p.close();
    }
  }
}, 30000);
