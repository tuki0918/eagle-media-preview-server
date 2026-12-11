import { test } from "vitest";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { build as esbuild } from "esbuild";
import { JSDOM } from "jsdom";

// S6 Shell rows (design §9): the plugin window with the Tailscale row, the forwarding line and the
// dialogs D1–D15, B1 and B2, driven through the built app with a fake manager and a fake forwarding
// service (the service itself is tested in server/tailscale*.test.ts).

const require = createRequire(import.meta.url);
const { copyCommands } = require(path.resolve("dist/.generated/plugin-service/tailscaleForwarding.cjs"));
const { describeExternalUrl } = require(path.resolve("dist/.generated/plugin-service/runtime.cjs"));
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
async function panel({ status, forwarding = null, answers = [] }: { status: Json; forwarding?: Json | null; answers?: string[] }) {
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
  const state: { status: Json } = { status: described(status) };
  const manager: Json = {
    describeAddress: describeExternalUrl,
    init: async () => state.status,
    status: async () => state.status,
    saveSettings: async ({ revision: _revision, ...payload }: Json) => {
      calls.push(["save", payload]);
      const { configuredOrigin: _o, configuredTailscaleName: _t, configuredServePort: _p, ...rest } = state.status;
      state.status = described({ ...rest, settings: { ...state.status.settings, ...payload } });
      return state.status;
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
    resolveLegacyHttps: async (input: Json) => { calls.push(["resolve", input]); state.status = { ...state.status, legacyHttps: { value: "off", held: false, notice: null } }; return state.status; },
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
  await waitFor(() => Boolean(toggle("Tailscale") && !toggle("Tailscale").disabled));
  return { dom, doc, win, dialogs, calls, state, manager, text, button, toggle, close: () => dom.window.close() };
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

test("Server Status rows and the Settings tabs (S6c 1, 2; S6d 1, 2, 3); no shortcut hints and no middle dots anywhere in the window", async () => {
  const p = await panel({ status: stoppedTailscale(), forwarding: fakeForwarding(view("off", { targetPort: null, offers: [offer("turn_on")] })) });
  try {
    for (const label of ["Auto start", "Password protection", "Tailscale", "Public Network"]) assert.ok(p.toggle(label), label);
    // The Tailscale switch is in Settings, Tailscale; Server Status keeps three switches.
    const statusPanel = p.doc.querySelector("section")!;
    assert.deepEqual(Array.from(statusPanel.querySelectorAll('input[type="checkbox"][aria-label]')).map((input) => input.getAttribute("aria-label")).filter((label) => label !== "Start or stop server"), ["Auto start", "Password protection", "Public Network"]);
    assert.ok(p.doc.querySelector("#tailscaleSettingsPanel")!.contains(p.toggle("Tailscale")));
    // Built-in HTTPS only while it is on, has saved paths or is held (Jelly S6b 5).
    assert.equal(p.toggle("Built-in HTTPS (being removed)"), null);
    assert.equal(p.doc.querySelector('[aria-label="TLS certificate path"]'), null);
    // Stopped: the caption alone says when the address works (Jelly S6b 11).
    assert.doesNotMatch(p.text(), /Start the server to open the viewer|Start the server to get a URL/);
    assert.deepEqual(Array.from(p.doc.querySelectorAll('[aria-label="Settings sections"] [role="tab"]')).map((tab) => tab.textContent), ["Connection", "Tailscale", "Access", "Libraries"]);
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    // S6d 2: the original wording.
    assert.doesNotMatch(p.text(), /Not needed for Tailscale|Same network|Network name|Advanced(?! Sort)/);
    assert.match(p.text(), /Allow access from other devices on the network\./);
    assert.match(p.text(), /Optional\. Used for the endpoint URL and QR code\./);
    assert.match(p.text(), /Forwarding: off/);
    assert.ok(p.button("Turn on forwarding"));
    // S6d 1: a normal state shows no route line, no Check connection and no forwarding line in
    // Server Status; Check connection and the forwarding buttons are in the Tailscale tab.
    assert.equal(statusPanel.querySelector('[data-testid="routeLine"]'), null);
    assert.equal(statusPanel.querySelector('[data-testid="statusForwarding"]'), null);
    assert.equal(Array.from(statusPanel.querySelectorAll("button")).find((element) => /Check connection|Turn on forwarding|Turn off forwarding/.test(element.textContent || "")), undefined);
    assert.ok(Array.from(p.doc.querySelector("#tailscaleSettingsPanel")!.querySelectorAll("button")).some((element) => element.textContent === "Check connection"));
    // Stopped in Tailscale mode: the address grey and the caption (§7.6); no "Via Tailscale, encrypted"
    // while this server's forwarding isn't on and running (Jelly S6b-2 N3).
    const endpoint = p.doc.querySelector<HTMLInputElement>("#accessUrl")!;
    assert.equal(endpoint.value, ORIGIN);
    assert.match(endpoint.className, /text-\[#9a9ea6\]/);
    assert.doesNotMatch(p.doc.querySelector('[data-testid="routeLine"]')?.textContent || "", /Via Tailscale/);
    assert.equal(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Available while running.");
    const tab = p.doc.querySelector("#tailscaleSettingsPanel")!;
    const connection = p.doc.querySelector("#connectionSettingsPanel")!;
    for (const selector of ['[aria-label="Show each device\'s own address in Activity"]', '[data-testid="tailscaleStatus"]', '[data-testid="forwardingLine"]']) {
      assert.ok(tab.querySelector(selector), selector);
      assert.equal(connection.querySelector(selector), null, selector);
    }
    // S6d 3: this Mac reads its name from Tailscale, so there is no HTTPS address field.
    assert.equal(p.doc.querySelector('[aria-label="HTTPS address"]'), null);
    assert.ok(Array.from(tab.querySelectorAll("button")).some((element) => element.textContent === "Guide"));
    assert.ok(connection.querySelector('[aria-label="Hostname"]'));
    assert.ok(Array.from(connection.querySelectorAll("button")).some((element) => element.textContent === "Sign out all devices"));
    const all = p.doc.body.innerHTML;
    assert.doesNotMatch(p.text(), /⌘|Ctrl\+/);
    assert.doesNotMatch(all, /aria-label="[^"]*(⌘|Ctrl\+)/);
    assert.doesNotMatch(p.text(), /·/);
  } finally {
    p.close();
  }
});

test("first Turn on forwarding: D7, then D14 for no Serve settings, then one act; D7 only the first time; every dialog has the plugin's title", async () => {
  const forwarding = fakeForwarding(view("null_config", { targetPort: null, offers: [offer("turn_on", { confirm: "D14", bound: { state: "null_config" } })] }), {
    act: async () => ({ kind: "done", view: view("on", { offers: [offer("turn_off")] }) }),
  });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Cancel"] });
  try {
    await waitFor(() => Boolean(p.button("Turn on forwarding")));
    p.button("Turn on forwarding")!.click();
    await waitFor(() => p.dialogs.length === 1);
    assert.equal(p.dialogs[0].message, "Turn on Tailscale forwarding?");
    assert.equal(forwarding.acts.length, 0, "Cancel in D7 sends nothing");

    p.dialogs.length = 0;
    const answers = ["Turn on", "Cancel"];
    p.win.eagle = { ...(p.win.eagle as Json), dialog: { showMessageBox: async (options: Json) => { p.dialogs.push(JSON.parse(JSON.stringify(options))); return { response: options.buttons.indexOf(answers.shift()) }; } } };
    p.button("Turn on forwarding")!.click();
    await waitFor(() => p.dialogs.length === 2);
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn on Tailscale forwarding?", "Tailscale returned no Serve settings for this account."]);
    assert.equal(forwarding.acts.length, 0, "Cancel in D14 sends nothing");

    p.dialogs.length = 0;
    answers.push("Turn on");
    p.button("Turn on forwarding")!.click();
    await waitFor(() => forwarding.acts.length === 1);
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Tailscale returned no Serve settings for this account."], "D7 is not asked again");
    assert.equal(forwarding.acts[0].action, "turn_on");
    await waitFor(() => p.text().includes("Forwarding: on, to port 41532"));
    assert.ok(p.button("Turn off forwarding"));
    assert.ok([...p.dialogs].every((entry) => entry.title === "Media Preview Server"));
  } finally {
    p.close();
  }
});

test("Change… opens D8 with Turn off and Move for the port shown; D10 when Tailscale changed meanwhile, Try again is a new read", async () => {
  const turnOff = offer("turn_off", { confirm: "D8", bound: { state: "other_port", targetPort: 3000, viewerPort: null } });
  const move = offer("move", { confirm: "D8", bound: { state: "other_port", targetPort: 3000 } });
  const forwarding = fakeForwarding(view("other_port", { targetPort: 3000, offers: [turnOff, move] }), {
    act: async () => ({ kind: "not_changed", view: view("other_port", { targetPort: 3000, offers: [turnOff, move] }) }),
  });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Move forwarding to port 41532", "Close"] });
  try {
    await waitFor(() => Boolean(p.button("Change…")));
    assert.match(p.text(), /Tailscale forwards https:\/\/studio-mac\.tail1234\.ts\.net to port 3000 on this Mac\. This server uses port 41532\./);
    p.button("Change…")!.click();
    await waitFor(() => p.dialogs.length === 2);
    assert.equal(p.dialogs[0].message, "Change the forwarding to port 3000?");
    assert.deepEqual(p.dialogs[0].buttons, ["Cancel", "Turn off forwarding", "Move forwarding to port 41532"]);
    assert.equal(forwarding.acts.length, 1);
    assert.deepEqual(forwarding.acts[0], move);
    assert.equal(p.dialogs[1].message, "Tailscale settings weren't changed.");
    assert.equal(p.dialogs[1].detail, "Tailscale settings changed while the plugin was checking. Nothing was changed.");
    assert.deepEqual(p.dialogs[1].buttons, ["Try again", "Close"]);
  } finally {
    p.close();
  }
});

test("D9: Turn on finds port P used in Serve; the address is fixed on 443 (S6d), so D9 only closes and nothing is saved", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, offers: [offer("turn_on")] }), {
    act: async () => ({ kind: "stale", reoffer: null, view: view("other_settings", { targetPort: null }) }),
  });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn on", "Close"] });
  try {
    await waitFor(() => Boolean(p.button("Turn on forwarding")));
    p.button("Turn on forwarding")!.click();
    await waitFor(() => p.dialogs.length === 2);
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn on Tailscale forwarding?", "Port 443 is already used in Tailscale Serve."]);
    assert.deepEqual(p.dialogs[1].buttons, ["Close"]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(forwarding.acts.length, 1, "no second write: the user presses Turn on again");
    assert.equal(p.calls.filter(([name]) => name === "save").length, 0);
  } finally {
    p.close();
  }
});

test("D12 on turning Tailscale mode off with forwarding on: Turn off acts first, then the mode is saved off", async () => {
  const forwarding = fakeForwarding(view("on", { offers: [offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } })] }), {
    act: async () => ({ kind: "done", view: view("off", { targetPort: null }) }),
  });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn off forwarding"] });
  try {
    await waitFor(() => p.text().includes("Forwarding: on"));
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([name]) => name === "save"));
    assert.equal(p.dialogs[0].message, "Turn off Tailscale forwarding too?");
    assert.equal(p.dialogs[0].detail, `If you keep it, ${ORIGIN} keeps pointing at port 41532 on this Mac. The forwarding line keeps showing it.`);
    assert.equal(forwarding.acts[0].action, "turn_off");
    assert.equal((p.calls.find(([name]) => name === "save")![1] as Json).externalUrl, "");
  } finally {
    p.close();
  }
});

test("copy path: the Tailscale row shows the setup command from the real ports, never an off command; mode off shows D3", async () => {
  // The App Store app: Tailscale can't be read, so the commands are shown (§8.0).
  const unreadable = { available: false, reason: "app_store", commands: copyCommands(443, 41600) };
  const p = await panel({ status: stoppedTailscale({ port: 41600 }), forwarding: fakeForwarding(unreadable), answers: ["Done"] });
  try {
    // After setup the command is behind Show command; the stop warning stays (Jelly S6b-2 N5).
    await waitFor(() => Boolean(p.button("Show command")));
    assert.match(p.text(), /Forwarding runs from a Terminal window\./);
    assert.match(p.text(), /Stopping the server doesn't turn off Tailscale forwarding\./);
    assert.equal(p.doc.querySelector('[data-testid="setupCommand"]'), null);
    p.button("Show command")!.click();
    await waitFor(() => Boolean(p.doc.querySelector('[data-testid="setupCommand"]')));
    // The App Store app: the app's own executable, quoted, in the command itself (Jelly S6b-2 N1).
    assert.equal(p.doc.querySelector('[data-testid="setupCommand"]')?.textContent, '"/Applications/Tailscale.app/Contents/MacOS/Tailscale" serve --https=443 --set-path=/ http://127.0.0.1:41600');
    const block = p.doc.querySelector('[data-testid="copyCommands"]')!.textContent || "";
    assert.match(block, /Keep the Terminal window open while your devices connect\. To stop, press Control-C\./);
    assert.doesNotMatch(p.text(), /in place of|Use the commands below with the App Store app/);
    assert.equal(p.text().split("Tailscale (App Store app) can't be changed from the plugin. Run the command below.").length, 2, "the status line once");
    // The unreadable-setup warning stays on the copy path (Hammer S6b 5).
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

test("turning Tailscale on: D1 without users opens Access; D2 with Same network on, then the suggested address is saved and the server starts", async () => {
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
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [] }));
  const p = await panel({ status: stoppedLocal({ host: "0.0.0.0" }), forwarding, answers: ["Turn off and continue"] });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([name]) => name === "start"));
    assert.equal(p.dialogs[0].message, "Turn off Public Network?");
    assert.deepEqual(p.calls.find(([name]) => name === "save")![1], { ...(p.calls.find(([name]) => name === "save")![1] as Json), externalUrl: ORIGIN, host: "127.0.0.1" });
  } finally {
    p.close();
  }
});

test("D4 before Same network turns on, D2 when Tailscale is on; D5 before Sign out all", async () => {
  const p = await panel({ status: stoppedTailscale(), answers: ["Turn off and continue", "Turn on", "Done", "Sign out all"] });
  try {
    p.toggle("Public Network").click();
    await waitFor(() => p.dialogs.length === 3);
    // Leaving Tailscale this way is the same flow as its toggle: D3 on the copy path (Hammer S6b 9).
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn off Tailscale?", "Devices on this Wi-Fi connect without encryption.", "Also stop Tailscale forwarding?"]);
    assert.deepEqual(p.dialogs[1].buttons, ["Cancel", "Turn on"]);
    const saved = p.calls.find(([name]) => name === "save")![1] as Json;
    assert.equal(saved.host, "0.0.0.0");
    assert.equal(saved.externalUrl, "");
    p.button("Sign out all devices")!.click();
    await waitFor(() => p.calls.some(([name]) => name === "signOut"));
    assert.equal(p.dialogs[3].message, "Sign out everyone?");
  } finally {
    p.close();
  }
});

test("B2 in this release: its text, Set up Tailscale and Close; B1 with the hold: Use without encryption… asks D6", async () => {
  const b2 = await panel({ status: { ...stoppedLocal({ httpsEnabled: true }), legacyHttps: { value: "on", held: false, notice: "removal_warning" } } });
  try {
    assert.equal(b2.doc.querySelector('[data-testid="bannerB2"]')?.firstChild?.textContent, "Built-in HTTPS will be removed in the next version.");
    assert.equal(b2.button("Use without encryption…"), undefined);
    b2.button("Close")!.click();
    await waitFor(() => b2.calls.some(([name]) => name === "dismiss"));
    await waitFor(() => !b2.doc.querySelector('[data-testid="bannerB2"]'));
  } finally {
    b2.close();
  }
  const b1 = await panel({ status: { ...stoppedLocal({ httpsEnabled: true }), settingsRevision: "r1", legacyHttps: { value: "on", held: true, notice: "removed" } }, answers: ["Use without encryption"] });
  try {
    assert.match(b1.text(), /This server used built-in HTTPS, which was removed\. It won't start until you choose how devices connect\./);
    assert.match(b1.text(), /Bookmarks, home-screen apps and sign-ins on your devices need to be set up again\./);
    // While held, the certificate fields are read-only.
    assert.equal(b1.doc.querySelector<HTMLInputElement>('[aria-label="TLS certificate path"]')?.disabled, true);
    b1.button("Use without encryption…")!.click();
    await waitFor(() => b1.calls.some(([name]) => name === "resolve"));
    assert.equal(b1.dialogs[0].message, "Use this server without encryption?");
    assert.deepEqual(JSON.parse(JSON.stringify(b1.calls.find(([name]) => name === "resolve")![1])), { to: "http", revision: "r1" });
  } finally {
    b1.close();
  }
});

test("D11 when another app holds the port: with forwarding on to it, Turn off forwarding is offered", async () => {
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const forwarding = fakeForwarding(view("on_stopped", { offers: [turnOff] }), { act: async () => ({ kind: "done", view: view("off", { targetPort: null }) }) });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn off forwarding"] });
  try {
    p.manager.startResult = { ...p.state.status, state: "error", lastError: "listen EADDRINUSE: address already in use 127.0.0.1:41532" };
    await waitFor(() => p.text().includes("Forwarding is still on."));
    p.doc.querySelector<HTMLInputElement>('[aria-label="Start or stop server"] input')!.click();
    await waitFor(() => forwarding.acts.length === 1);
    assert.equal(p.dialogs[0].message, "Port 41532 on this Mac is used by another app.");
    assert.deepEqual(p.dialogs[0].buttons, ["Turn off forwarding", "Open Connection", "Close"]);
    assert.deepEqual(forwarding.acts[0], turnOff);
  } finally {
    p.close();
  }
});

test("D15 on saving a new port: Move acts on the read after the save only when it is the mapping confirmed before; Keep just saves", async () => {
  const before = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const move = offer("move", { confirm: "D8", bound: { state: "other_port", targetPort: 41532, viewerPort: 41600 } });
  const forwarding = fakeForwarding(view("on", { offers: [before] }), { act: async () => ({ kind: "done", view: view("on", { port: 41600, offers: [] }) }) });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Move forwarding"] });
  try {
    await waitFor(() => p.text().includes("Forwarding: on"));
    const portInput = p.doc.querySelector<HTMLInputElement>('[aria-label="Port"]')!;
    Object.getOwnPropertyDescriptor(p.dom.window.HTMLInputElement.prototype, "value")!.set!.call(portInput, "41600");
    portInput.dispatchEvent(new p.dom.window.Event("input", { bubbles: true }));
    await waitFor(() => portInput.getAttribute("value") === "41600");
    forwarding.read = async () => (forwarding.current = view("other_port", { targetPort: 41532, port: 41600, offers: [offer("turn_off", { confirm: "D8" }), move] }));
    p.doc.querySelector("form")!.dispatchEvent(new p.dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await waitFor(() => forwarding.acts.length === 1);
    assert.equal(p.dialogs[0].message, "Move Tailscale forwarding to port 41600 too?");
    assert.equal(p.dialogs[0].detail, `${ORIGIN} forwards to port 41532, which this server used until now.`);
    assert.deepEqual(forwarding.acts[0], move);
    assert.equal((p.calls.find(([name]) => name === "save")![1] as Json).port, "41600");
  } finally {
    p.close();
  }
});

test("D15 on saving a new address: on the verified path there is no address to save (S6d 3), so a save with the mapping on asks nothing and writes nothing", async () => {
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const forwarding = fakeForwarding(view("on", { offers: [turnOff] }));
  const p = await panel({ status: stoppedTailscale(), forwarding });
  try {
    await waitFor(() => p.text().includes("Forwarding: on"));
    assert.equal(p.doc.querySelector('[aria-label="HTTPS address"]'), null);
    p.doc.querySelector("form")!.dispatchEvent(new p.dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(p.dialogs.length, 0);
    assert.equal(forwarding.acts.length, 0);
  } finally {
    p.close();
  }
});

test("running in Tailscale mode: Check connection in the Tailscale tab where §8.2 allows it, with the result caption; the copy path has none (S6d 1)", async () => {
  const check = { bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: ORIGIN } };
  const forwarding = fakeForwarding(view("on", { check, offers: [offer("turn_off")] }));
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding });
  try {
    await waitFor(() => Boolean(p.button("Check connection")));
    assert.ok(p.doc.querySelector("#tailscaleSettingsPanel")!.contains(p.button("Check connection")!));
    assert.equal(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Open on a device with Tailscale turned on.");
    p.button("Check connection")!.click();
    await waitFor(() => p.doc.querySelector('[data-testid="checkResult"]')?.textContent === "This Mac reached this server at this address.");
  } finally {
    p.close();
  }
  const copy = await panel({ status: { ...stoppedTailscale(), state: "running" } });
  try {
    // The Endpoint itself opens the address; no button in Server Status.
    assert.equal(copy.button("Open in browser"), undefined);
    assert.equal(copy.button("Check connection"), undefined);
  } finally {
    copy.close();
  }
});

test("a blocked start shows the §7.5 message on the route line with its fix", async () => {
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

// ---- S6b review round 1 (code-review-s6b-1.md, ux-review-jelly-s6b.md) ----

function setInput(p: Awaited<ReturnType<typeof panel>>, selector: string, value: string) {
  const input = p.doc.querySelector<HTMLInputElement>(selector)!;
  Object.getOwnPropertyDescriptor(p.dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new p.dom.window.Event("input", { bubbles: true }));
  return input;
}

const submitForm = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector("form")!.dispatchEvent(new p.dom.window.Event("submit", { bubbles: true, cancelable: true }));
const power = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector<HTMLInputElement>('[aria-label="Start or stop server"] input')!.click();

test("Hammer 1: Try again acts only on the mapping the user chose; another account at the same port needs a new choice", async () => {
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const forwarding = fakeForwarding(view("on", { offers: [turnOff] }), { act: async () => ({ kind: "account_changed", view: view("on", { offers: [turnOff] }) }) });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Try again"] });
  try {
    await waitFor(() => Boolean(p.button("Turn off forwarding")));
    // The next read: an exact mapping at the same P, for a different profile and node.
    const other = offer("turn_off", { bound: { profileId: "q", nodeId: "m", state: "on", targetPort: 41532, viewerPort: null } });
    forwarding.read = async () => (forwarding.current = { ...view("on", { offers: [other] }), identity: { profileId: "q", nodeId: "m", dnsName: DNS, origin: ORIGIN } });
    p.button("Turn off forwarding")!.click();
    await waitFor(() => p.dialogs.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(forwarding.acts.length, 1, "no act for the other account without a new click");
    assert.equal(forwarding.acts[0].bound.profileId, "p");
  } finally {
    p.close();
  }
  // The same mapping on the new read: Try again is the same choice, so it acts once more.
  const again = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null, etag: "f".repeat(64) } });
  let first = true;
  const same = fakeForwarding(view("on", { offers: [turnOff] }), {
    act: async () => {
      if (first) { first = false; return { kind: "not_changed", view: view("on", { offers: [again] }) }; }
      return { kind: "done", view: view("off", { targetPort: null }) };
    },
  });
  const q = await panel({ status: stoppedTailscale(), forwarding: same, answers: ["Try again"] });
  try {
    same.read = async () => (same.current = view("on", { offers: [again] }));
    await waitFor(() => Boolean(q.button("Turn off forwarding")));
    q.button("Turn off forwarding")!.click();
    await waitFor(() => same.acts.length === 2);
    assert.deepEqual(same.acts[1], again);
  } finally {
    q.close();
  }
});

for (const [name, forwarding] of [["unavailable service", null], ["unverified service (App Store)", "app_store"]] as const) {
  test(`Hammer 2, Jelly 1: first-run copy path with the ${name}: the command from the real port before any address, start, then paste the address while running`, async () => {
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

test("Hammer 4: D15 Keep saves, reads Tailscale again and shows the new line; a Move whose target changed says so and sends nothing", async () => {
  const before = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const forwarding = fakeForwarding(view("on", { offers: [before] }));
  let reads = 0;
  const otherPort = view("other_port", { targetPort: 41532, port: 41600, offers: [offer("turn_off", { confirm: "D8" }), offer("move", { confirm: "D8", bound: { state: "other_port", targetPort: 41532, viewerPort: 41600 } })] });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Keep"] });
  try {
    await waitFor(() => p.text().includes("Forwarding: on"));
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
    await waitFor(() => q.text().includes("Forwarding: on"));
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

test("Hammer 6: B2 Set up Tailscale opens Settings, Tailscale without resolving; turning Tailscale on accepts this Mac's address and resolves it (S6d 3)", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false }));
  const p = await panel({ status: { ...stoppedLocal({ httpsEnabled: true, httpsCertPath: "/c.pem", httpsKeyPath: "/k.pem" }), settingsRevision: "r1", legacyHttps: { value: true, held: false, notice: "removal_warning" } }, forwarding });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    p.button("Set up Tailscale")!.click();
    await waitFor(() => p.doc.querySelector("#tailscaleSettingsTab")?.getAttribute("aria-selected") === "true");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(p.calls.some(([call]) => call === "resolve"), false, "no resolution before an address");
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([call]) => call === "resolve"));
    assert.deepEqual(JSON.parse(JSON.stringify(p.calls.find(([call]) => call === "resolve")![1])), { to: "tailscale", externalUrl: ORIGIN, revision: "r1" });
    assert.equal(p.calls.some(([call]) => call === "save"), false);
  } finally {
    p.close();
  }
});

test("Hammer 8: HTTPS Certificates off: the fixed admin link, and no Turn on", async () => {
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

test("Hammer 9: every entry point goes through the same dialogs; Keep, Cancel and the save itself send nothing", async () => {
  // A Terminal command (foreground) and the toggle off: D3.
  const fg = await panel({ status: stoppedTailscale(), forwarding: fakeForwarding(view("foreground", { targetPort: null })), answers: ["Done"] });
  try {
    await waitFor(() => fg.text().includes("from a Terminal window"));
    fg.toggle("Tailscale").click();
    await waitFor(() => fg.dialogs.length === 1);
    assert.equal(fg.dialogs[0].message, "Also stop Tailscale forwarding?");
  } finally {
    fg.close();
  }
  // An exact mapping and Same network from Tailscale: D2, D4, then D12; Keep sends nothing.
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const exact = fakeForwarding(view("on_stopped", { offers: [turnOff] }));
  const lan = await panel({ status: stoppedTailscale(), forwarding: exact, answers: ["Turn off and continue", "Turn on", "Keep"] });
  try {
    await waitFor(() => lan.text().includes("Forwarding is still on."));
    lan.toggle("Public Network").click();
    await waitFor(() => lan.calls.some(([call]) => call === "save"));
    assert.deepEqual(lan.dialogs.map((entry) => entry.message), ["Turn off Tailscale?", "Devices on this Wi-Fi connect without encryption.", "Turn off Tailscale forwarding too?"]);
    assert.equal(exact.acts.length, 0);
    assert.equal((lan.calls.find(([call]) => call === "save")![1] as Json).externalUrl, "");
  } finally {
    lan.close();
  }
  // The power button with a port draft: D15 before the save, Keep sends nothing, then it starts.
  const powerMapping = fakeForwarding(view("on_stopped", { offers: [turnOff] }));
  const pw = await panel({ status: stoppedTailscale(), forwarding: powerMapping, answers: ["Keep"] });
  try {
    await waitFor(() => pw.text().includes("Forwarding is still on."));
    setInput(pw, '[aria-label="Port"]', "41600");
    power(pw);
    await waitFor(() => pw.calls.some(([call]) => call === "start"));
    assert.equal(pw.dialogs[0].message, "Move Tailscale forwarding to port 41600 too?");
    assert.equal(powerMapping.acts.length, 0);
  } finally {
    pw.close();
  }
  // The Tailscale switch with Public Network on: D2 first; Cancel saves nothing.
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

test("Hammer 11: D1 at Start with an address and no users; another Tailscale name has no field (the next start uses this Mac's name, S6d 3); the §7.3 detail with a refusal", async () => {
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

test("Hammer 11, Jelly 4: a failed check stays with its next step until the state changes; ok clears itself", async () => {
  const check = { bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: ORIGIN } };
  const forwarding = fakeForwarding(view("on", { check, offers: [offer("turn_off")] }));
  forwarding.checkConnection = async () => ({ outcome: "no_answer", view: forwarding.current });
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding });
  try {
    await waitFor(() => Boolean(p.button("Check connection")));
    p.button("Check connection")!.click();
    const result = () => p.doc.querySelector('[data-testid="checkResult"]')?.textContent;
    await waitFor(() => result() === "No answer at this address. Check that forwarding is on and Tailscale is running on this Mac.");
    await new Promise((resolve) => setTimeout(resolve, 3300));
    assert.equal(result(), "No answer at this address. Check that forwarding is on and Tailscale is running on this Mac.", "an error stays");
    power(p);
    await waitFor(() => p.calls.some(([call]) => call === "stop"));
    await waitFor(() => result() === undefined);
  } finally {
    p.close();
  }
}, 10000);

test("Jelly 2: running with forwarding off: the QR faded, its caption says to turn on forwarding, no Open in browser (Check connection: S6c 6)", async () => {
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding: fakeForwarding(view("off", { targetPort: null, offers: [] })) });
  try {
    await waitFor(() => p.doc.querySelector('[data-testid="qrCaption"]')?.textContent === "Turn on forwarding in Settings, Tailscale.");
    await waitFor(() => p.doc.querySelector('[aria-label="QR code"] img')?.getAttribute("data-muted") === "true");
    assert.ok(p.button("Check connection"));
    assert.equal(p.button("Open in browser"), undefined);
  } finally {
    p.close();
  }
});

test("Jelly 3: turning Tailscale on with the read saying off opens D7 at once; Cancel sends nothing, Turn on sends one write", async () => {
  for (const [answer, acts] of [["Cancel", 0], ["Turn on", 1]] as const) {
    const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [offer("turn_on")] }), { act: async () => ({ kind: "done", view: view("on", { offers: [] }) }) });
    const p = await panel({ status: stoppedLocal(), forwarding, answers: [answer] });
    try {
      await waitFor(() => p.text().includes("Tailscale connected"));
      p.toggle("Tailscale").click();
      await waitFor(() => p.dialogs.length === 1);
      assert.equal(p.dialogs[0].message, "Turn on Tailscale forwarding?");
      assert.ok(p.calls.some(([call]) => call === "start"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(forwarding.acts.length, acts);
    } finally {
      p.close();
    }
  }
});

test("Hammer deviation 9: D9 offers 8443 only when it is free there for the same account, device and name", async () => {
  const cases: Array<[string, Json]> = [
    ["occupied", view("other_settings", { targetPort: null })],
    ["another account", { ...view("off", { targetPort: null }), identity: { profileId: "q", nodeId: "m", dnsName: DNS, origin: ORIGIN } }],
    ["unavailable", { available: false, reason: "unconfirmed", commands: copyCommands(8443, 41532) }],
  ];
  for (const [name, at8443] of cases) {
    const forwarding = fakeForwarding(view("off", { targetPort: null, offers: [offer("turn_on")] }), {
      act: async () => ({ kind: "stale", reoffer: null, view: view("other_settings", { targetPort: null }) }),
      readOverride: async () => at8443,
    });
    const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn on", "Close"] });
    try {
      await waitFor(() => Boolean(p.button("Turn on forwarding")));
      p.button("Turn on forwarding")!.click();
      await waitFor(() => p.dialogs.length === 2);
      assert.deepEqual(p.dialogs[1].buttons, ["Close"], name);
      assert.equal(p.calls.some(([call]) => call === "save"), false, name);
    } finally {
      p.close();
    }
  }
});

// S6b code review round 2 (`code-review-s6b-2.md`) and Jelly round 2 (`ux-review-jelly-s6b-2.md`).

test("Hammer S6b-2 4: a status toggle saves only itself; the port draft is neither saved nor lost, with no dialog", async () => {
  const forwarding = fakeForwarding(view("on", { offers: [offer("turn_off", { bound: { state: "on", targetPort: 41532 } })] }));
  const p = await panel({ status: stoppedTailscale({ autoStart: false }), forwarding, answers: [] });
  try {
    await waitFor(() => p.text().includes("Forwarding: on"));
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

test("Hammer S6b-2 5: an address naming another Mac keeps its QR; this Mac's own unforwarded address mutes it; no route line either way (S6d 1)", async () => {
  const other = "https://other-mac.tail1234.ts.net";
  const manual = { ...view("off", { targetPort: null, offers: [] }), address: { host: "other-mac.tail1234.ts.net", servePort: 443, origin: other }, addressMatches: false };
  const p = await panel({ status: { ...stoppedTailscale({ externalUrl: other }), url: other, state: "running" }, forwarding: fakeForwarding(manual) });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    await waitFor(() => Boolean(p.doc.querySelector('[aria-label="QR code"] img')));
    assert.equal(p.doc.querySelector('[aria-label="QR code"] img')?.getAttribute("data-muted"), null);
    assert.notEqual(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Turn on forwarding in Settings, Tailscale.");
    assert.equal(p.doc.querySelector('[data-testid="routeLine"]'), null);
  } finally {
    p.close();
  }
});

test("Jelly S6b-2 N3, S6d 1: no \"Via Tailscale, encrypted\" route line in any state", async () => {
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

test("Hammer S6b-2 6: a Check still running when the server stops and starts again is dropped: no note and no view from it", async () => {
  const check = { bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: ORIGIN } };
  const forwarding = fakeForwarding(view("on", { check, offers: [offer("turn_off")] }));
  let finish: (value: Json) => void = () => {};
  forwarding.checkConnection = () => new Promise((resolve) => { finish = resolve; });
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding });
  try {
    await waitFor(() => Boolean(p.button("Check connection")));
    p.button("Check connection")!.click();
    power(p);
    await waitFor(() => p.calls.some(([call]) => call === "stop"));
    await waitFor(() => !p.doc.querySelector<HTMLInputElement>('[aria-label="Start or stop server"] input')!.disabled);
    power(p);
    await waitFor(() => p.calls.some(([call]) => call === "start"));
    await waitFor(() => Boolean(p.button("Check connection")));
    // The late answer: an error and a view that says other_port.
    finish({ outcome: "no_answer", view: view("other_port", { targetPort: 41999 }) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(p.doc.querySelector('[data-testid="checkResult"]'), null);
    assert.match(p.text(), /Forwarding: on/);
    assert.doesNotMatch(p.text(), /This forwarding may belong to another app/);
  } finally {
    p.close();
  }
});

test("Jelly S6b-2 N2, N4: mode off shows the status line only, unless forwarding is on (Turn off); HTTPS Certificates off hides Forwarding: off", async () => {
  const off = await panel({ status: stoppedLocal(), forwarding: fakeForwarding(view("off", { targetPort: null, offers: [offer("turn_on")] })) });
  try {
    await waitFor(() => off.text().includes("Tailscale connected, this Mac is studio-mac."));
    assert.doesNotMatch(off.text(), /Forwarding: off/);
    assert.equal(off.button("Turn on forwarding"), undefined);
  } finally {
    off.close();
  }
  const cleanup = await panel({ status: stoppedLocal(), forwarding: fakeForwarding(view("on_stopped", { offers: [offer("turn_off", { bound: { state: "on", targetPort: 41532 } })] })) });
  try {
    await waitFor(() => Boolean(cleanup.button("Turn off forwarding")));
    assert.match(cleanup.text(), /Forwarding is still on\./);
  } finally {
    cleanup.close();
  }
  const httpsOff = await panel({ status: stoppedTailscale(), forwarding: fakeForwarding({ ...view("off", { targetPort: null }), httpsReady: false }) });
  try {
    await waitFor(() => Boolean(httpsOff.doc.querySelector('[data-testid="httpsOff"]')));
    assert.doesNotMatch(httpsOff.text(), /Forwarding: off/);
  } finally {
    httpsOff.close();
  }
});

test("Hammer S6b-2 4: Same network saves only the host; a port draft stays a draft", async () => {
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

// S6b code review round 3 (`code-review-s6b-3.md`).

test("Hammer S6b-3 2: Tailscale mode off still shows a mapping to an older port with Change… and D8; an off line stays hidden", async () => {
  const otherPort = view("other_port", { targetPort: 41532, port: 41600, offers: [offer("turn_off", { confirm: "D8", bound: { state: "other_port", targetPort: 41532, viewerPort: null } })] });
  const forwarding = fakeForwarding(otherPort);
  const p = await panel({ status: stoppedLocal({ port: 41600 }), forwarding, answers: ["Cancel"] });
  try {
    await waitFor(() => Boolean(p.button("Change…")));
    assert.match(p.text(), /Tailscale forwards https:\/\/studio-mac\.tail1234\.ts\.net to port 41532 on this Mac\. This server uses port 41600\./);
    p.button("Change…")!.click();
    await waitFor(() => p.dialogs.length === 1);
    assert.equal(p.dialogs[0].message, "Change the forwarding to port 41532?");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(forwarding.acts.length, 0, "Cancel sends nothing");
  } finally {
    p.close();
  }
});

test("Hammer S6b-3 3: running with this server's mapping but HTTPS Certificates off: no encrypted route line, Turn off kept", async () => {
  const mapped = { ...view("on", { offers: [offer("turn_off", { bound: { state: "on", targetPort: 41532 } })] }), httpsReady: false };
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding: fakeForwarding(mapped) });
  try {
    await waitFor(() => Boolean(p.doc.querySelector('[data-testid="httpsOff"]')) && Boolean(p.button("Turn off forwarding")));
    assert.doesNotMatch(p.doc.querySelector('[data-testid="routeLine"]')?.textContent || "", /Via Tailscale/);
    assert.match(p.text(), /Forwarding: on/);
  } finally {
    p.close();
  }
});

test("Jelly S6b-3 2: the disabled Network name field shows no placeholder; enabled with Same network on, it shows the example", async () => {
  const off = await panel({ status: stoppedLocal() });
  try {
    const field = off.doc.querySelector<HTMLInputElement>('[aria-label="Hostname"]')!;
    assert.equal(field.disabled, true);
    assert.equal(field.getAttribute("placeholder"), null);
  } finally {
    off.close();
  }
  const on = await panel({ status: stoppedLocal({ host: "0.0.0.0" }) });
  try {
    const field = on.doc.querySelector<HTMLInputElement>('[aria-label="Hostname"]')!;
    assert.equal(field.disabled, false);
    assert.equal(field.getAttribute("placeholder"), "hostname.local");
  } finally {
    on.close();
  }
});

// ---- S6c (spec-impl-s6c.md): the Tailscale tab, the Server Status forwarding line, the filled-in
// address, Tailscale not connected, and Check connection whenever Tailscale mode is on ----

const statusSection = (p: Awaited<ReturnType<typeof panel>>) => p.doc.querySelector("section")!;
const buttonIn = (root: Element, label: string) => Array.from(root.querySelectorAll("button")).find((element) => element.textContent === label) as HTMLButtonElement | undefined;

test("S6c 2, S6d 1: forwarding on and off are in Settings, Tailscale while the server runs; Server Status shows no forwarding line in these normal states", async () => {
  const turnOn = offer("turn_on");
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const forwarding = fakeForwarding(view("off", { targetPort: null, offers: [turnOn] }), {
    act: async (chosen) => ({ kind: "done", view: chosen.action === "turn_on" ? view("on", { offers: [turnOff] }) : view("off", { targetPort: null, offers: [turnOn] }) }),
  });
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding, answers: ["Turn on"] });
  try {
    const tab = () => p.doc.querySelector("#tailscaleSettingsPanel")!;
    const statusLine = () => statusSection(p).querySelector('[data-testid="statusForwarding"]');
    await waitFor(() => Boolean(buttonIn(tab(), "Turn on forwarding")));
    assert.equal(statusLine(), null);
    assert.equal(buttonIn(statusSection(p), "Turn on forwarding"), undefined);
    assert.match(p.text(), /Settings are locked while the server is running/);
    const on = buttonIn(tab(), "Turn on forwarding")!;
    assert.equal(on.disabled, false, "not locked while the server runs");
    on.click();
    await waitFor(() => forwarding.acts.length === 1);
    assert.equal(p.dialogs[0].message, "Turn on Tailscale forwarding?");
    await waitFor(() => Boolean(buttonIn(tab(), "Turn off forwarding")));
    assert.equal(statusLine(), null, "forwarding on and running: nothing to say");
    buttonIn(tab(), "Turn off forwarding")!.click();
    await waitFor(() => forwarding.acts.length === 2);
    assert.equal(forwarding.acts[1].action, "turn_off");
    assert.deepEqual(p.calls.filter(([call]) => ["start", "stop", "save"].includes(call)), [], "no start, stop or save");
  } finally {
    p.close();
  }
});

test("S6c 3: on the copy path the HTTPS address stays editable while the server runs and Save address saves it; on the verified path there is no field (S6d 3)", async () => {
  const unreadable = { available: false, reason: "app_store", commands: copyCommands(443, 41532) };
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding: fakeForwarding(unreadable) });
  try {
    const input = () => p.doc.querySelector<HTMLInputElement>('[aria-label="HTTPS address"]')!;
    await waitFor(() => input().disabled === false);
    assert.equal(p.doc.querySelector<HTMLInputElement>('[aria-label="Port"]')!.disabled, true, "the rest of the form stays locked");
    // Running: nothing to act on, so no line (S6d 1); stopped, the copy path's warning (Hammer S6c 1).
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
    await waitFor(() => q.text().includes("Forwarding: on"));
    assert.equal(q.doc.querySelector('[aria-label="HTTPS address"]'), null);
    assert.equal(buttonIn(q.doc.querySelector("#tailscaleSettingsPanel")!, "Turn off forwarding")?.disabled, false);
  } finally {
    q.close();
  }
});

test("S6d 3: turning Tailscale on saves this Mac's name on 443 as the switch's one save, with no address field; leaving Tailscale mode clears it", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [] }));
  const p = await panel({ status: stoppedLocal(), forwarding });
  try {
    await waitFor(() => p.text().includes("Tailscale connected"));
    assert.equal(p.doc.querySelector('[aria-label="HTTPS address"]'), null);
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([call]) => call === "save"));
    const saves = p.calls.filter(([call]) => call === "save");
    assert.equal(saves.length, 1, "one save, the switch's own");
    assert.equal((saves[0][1] as Json).externalUrl, ORIGIN);
    assert.equal(p.doc.querySelector('[aria-label="HTTPS address"]'), null);
    assert.doesNotMatch(p.text(), /The address was filled in from Tailscale/);
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([call, payload]) => call === "save" && (payload as Json).externalUrl === ""));
  } finally {
    p.close();
  }
});

test("S6c 5, Hammer S6c 3: the 10 s status refresh shows a disconnect and a connect; while not connected the switch saves nothing", async () => {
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

test("S6c 6: Check connection whenever Tailscale mode is on; stopped, it answers without sending or reading anything; running with forwarding off, it says to turn it on", async () => {
  const check = { bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: ORIGIN } };
  const forwarding = fakeForwarding(view("on_stopped", { check, offers: [offer("turn_off")] }));
  const p = await panel({ status: stoppedTailscale(), forwarding });
  try {
    await waitFor(() => Boolean(p.button("Check connection")));
    let reads = 0;
    let checks = 0;
    const read = forwarding.read;
    forwarding.read = async (override?: Json) => { reads += 1; return read(override); };
    forwarding.checkConnection = async () => { checks += 1; return { outcome: "ok", view: forwarding.current }; };
    p.button("Check connection")!.click();
    await waitFor(() => p.doc.querySelector('[data-testid="checkResult"]')?.textContent === "The server is stopped. Start it, then check.");
    assert.deepEqual([reads, checks, forwarding.acts.length], [0, 0, 0]);
  } finally {
    p.close();
  }
  const off = fakeForwarding(view("off", { targetPort: null, offers: [offer("turn_on")] }));
  const q = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding: off });
  try {
    await waitFor(() => Boolean(q.button("Check connection")));
    q.button("Check connection")!.click();
    await waitFor(() => q.doc.querySelector('[data-testid="checkResult"]')?.textContent === "Forwarding isn't on for this server. Turn on forwarding, then check.");
    assert.equal(off.acts.length, 0);
  } finally {
    q.close();
  }
});

// ---- S6c code review round 1 (code-review-s6c-1.md) ----

const collapse = async (p: Awaited<ReturnType<typeof panel>>) => {
  p.doc.querySelector<HTMLButtonElement>("#settingsToggleButton")!.click();
  await waitFor(() => p.doc.querySelector("#settingsPanel")?.hasAttribute("hidden") === true);
};
const statusLineText = (p: Awaited<ReturnType<typeof panel>>) => statusSection(p).querySelector('[data-testid="statusForwarding"]')?.textContent || "";

test("Hammer S6c 1: Server Status says when forwarding can outlive the server: the copy path's warning, and a mapping still forwarded at another address", async () => {
  const unreadable = { available: false, reason: "app_store", commands: copyCommands(443, 41532) };
  const p = await panel({ status: stoppedTailscale(), forwarding: fakeForwarding(unreadable) });
  try {
    await collapse(p);
    await waitFor(() => statusLineText(p).includes("Stopping the server doesn't turn off Tailscale forwarding."));
    assert.equal(statusSection(p).querySelectorAll('[data-testid="statusForwarding"] button').length, 0);
  } finally {
    p.close();
  }
  // The address moved to :8443 with Keep in D15: the old mapping on 443 is still forwarded.
  const oldOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const moved = { ...view("off", { targetPort: null, offers: [offer("turn_on", { bound: { servePort: 8443 } })] }), address: { host: DNS, servePort: 8443, origin: `${ORIGIN}:8443` }, forwarding: { code: "off", style: "normal", servePort: 8443, targetPort: null, listener: null, offers: [offer("turn_on", { bound: { servePort: 8443 } })] }, alsoForwarded: [{ servePort: 443, origin: ORIGIN, offer: oldOff }] };
  const forwarding = fakeForwarding(moved);
  const q = await panel({ status: stoppedTailscale({ externalUrl: `${ORIGIN}:8443` }), forwarding, answers: ["Turn on"] });
  try {
    await collapse(q);
    await waitFor(() => statusLineText(q).includes(`Also forwarded: ${ORIGIN} to port 41532.`));
    // S6d 1: "Forwarding: off" is a normal state; the mapping still forwarded is the one to act on,
    // in Settings, Tailscale.
    assert.equal(statusLineText(q), `Also forwarded: ${ORIGIN} to port 41532. See Settings, Tailscale.`);
    assert.equal(statusSection(q).querySelectorAll('[data-testid="statusForwarding"] button').length, 0);
  } finally {
    q.close();
  }
  // Tailscale mode off: the old mapping alone, with its Turn off, which acts once.
  const off = fakeForwarding({ ...moved, alsoForwarded: [{ servePort: 443, origin: ORIGIN, offer: oldOff }] }, { act: async () => ({ kind: "done", view: { ...moved, alsoForwarded: [] } }) });
  const r = await panel({ status: stoppedLocal(), forwarding: off });
  try {
    await waitFor(() => statusLineText(r).startsWith(`Also forwarded: ${ORIGIN} to port 41532.`));
    buttonIn(r.doc.querySelector("#tailscaleSettingsPanel")!, "Turn off forwarding")!.click();
    await waitFor(() => off.acts.length === 1);
    assert.deepEqual(off.acts[0], oldOff);
  } finally {
    r.close();
  }
});

test("Hammer S6c 2: stopped in Tailscale mode, Check connection is there on the copy path and with a manual address, and answers locally; running, those paths have no check (S6d 1: no Open in browser button either)", async () => {
  const other = "https://other-mac.tail1234.ts.net";
  const manual = { ...view("off", { targetPort: null, offers: [] }), address: { host: "other-mac.tail1234.ts.net", servePort: 443, origin: other }, addressMatches: false };
  for (const [name, current, extra] of [
    ["copy path", { available: false, reason: "app_store", commands: copyCommands(443, 41532) }, {}],
    ["manual address", manual, { externalUrl: other }],
    ["no service", null, {}],
  ] as const) {
    const forwarding = current ? fakeForwarding(current as Json) : null;
    let calls = 0;
    if (forwarding) {
      const read = forwarding.read;
      forwarding.read = async (override?: Json) => { calls += 1; return read(override); };
      forwarding.checkConnection = async () => { calls += 1000; return { outcome: "ok", view: forwarding.current }; };
    }
    const p = await panel({ status: stoppedTailscale(extra), forwarding });
    try {
      await waitFor(() => Boolean(p.button("Check connection")), { timeoutMs: 3000 });
      const before = calls;
      p.button("Check connection")!.click();
      await waitFor(() => p.doc.querySelector('[data-testid="checkResult"]')?.textContent === "The server is stopped. Start it, then check.");
      assert.equal(calls, before, `${name}: nothing sent or read`);
      assert.equal(p.button("Open in browser"), undefined);
    } finally {
      p.close();
    }
    const q = await panel({ status: { ...stoppedTailscale(extra), state: "running", ...(extra.externalUrl ? { url: extra.externalUrl } : {}) }, forwarding: current ? fakeForwarding(current as Json) : null });
    try {
      await waitFor(() => q.text().includes("Tailscale"), { timeoutMs: 3000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(q.button("Check connection"), undefined, `${name}: no check while running`);
      assert.equal(q.button("Open in browser"), undefined);
    } finally {
      q.close();
    }
  }
});

test("Hammer S6c 5: messages point only to controls that are there: a Terminal forwarding's check result, and Funnel's commands in Settings, Tailscale", async () => {
  const fg = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding: fakeForwarding(view("foreground", { targetPort: null })) });
  try {
    await waitFor(() => Boolean(fg.button("Check connection")));
    fg.button("Check connection")!.click();
    await waitFor(() => fg.doc.querySelector('[data-testid="checkResult"]')?.textContent === "This address is forwarded from a Terminal window, which the plugin can't check.");
    assert.equal(fg.button("Turn on forwarding"), undefined);
  } finally {
    fg.close();
  }
  const funnel = await panel({ status: stoppedTailscale(), forwarding: fakeForwarding(view("funnel", { targetPort: null })) });
  try {
    await collapse(funnel);
    await waitFor(() => statusLineText(funnel) === "Port 443 has Funnel settings in Tailscale. Use the commands in Settings, Tailscale.");
    assert.doesNotMatch(statusLineText(funnel), /below/);
  } finally {
    funnel.close();
  }
});

// ---- S6c code review round 2 (code-review-s6c-2.md) ----

test("Hammer S6c-2 1: with a mapping, one 10 s refresh reads Tailscale and the listener together; a cached probe never hides a disconnect; a later action wins over a slow read", async () => {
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
    await waitFor(() => line().startsWith("Forwarding is still on."));
    // The Mac disconnects: shown at the next refresh, whatever the probe says.
    forwarding.current = { available: false, reason: "not_connected", commands: copyCommands(443, 41532) };
    await waitFor(() => status() === "Tailscale is installed but not connected. Open Tailscale and connect.", { timeoutMs: 12000 });
    // Connected again, and something listens on the mapping's port: the same refresh shows both.
    forwarding.current = view("on_listener", { offers: [turnOff] });
    await waitFor(() => line().startsWith("Something is listening on port 41532"), { timeoutMs: 12000 });
    assert.equal(status(), "Tailscale connected, this Mac is studio-mac.");
    // A read in flight, then Turn off: the action's result stands when the older read comes back.
    delayMs = 2000;
    await waitFor(() => inFlight > 0, { timeoutMs: 12000 });
    p.button("Turn off forwarding")!.click();
    await waitFor(() => line().startsWith("Forwarding: off"));
    await waitFor(() => inFlight === 0, { timeoutMs: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(line().startsWith("Forwarding: off"), line());
    assert.equal(forwarding.acts.length, 1);
  } finally {
    p.close();
  }
}, 50000);

test("Hammer S6c-2 5: after a write's account warning the 10 s refresh keeps running, so the tab follows a sign-out or the other account going away", async () => {
  const turnOn = offer("turn_on");
  // The readback found a second account (the D10 dialog); the tab shows that until a read says otherwise.
  const forwarding = fakeForwarding(view("off", { targetPort: null, offers: [turnOn] }), {
    act: async () => ({ kind: "account_changed", view: { available: false, reason: "multiple_accounts", commands: copyCommands(443, 41532) } }),
  });
  let reads = 0;
  const read = forwarding.read;
  forwarding.read = async (override?: Json) => { if (!override) reads += 1; return read(override); };
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn on", "OK"] });
  try {
    Object.defineProperty(p.doc, "visibilityState", { value: "visible", configurable: true });
    const status = () => p.doc.querySelector('[data-testid="tailscaleStatus"]')?.textContent;
    await waitFor(() => Boolean(p.button("Turn on forwarding")));
    p.button("Turn on forwarding")!.click();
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

// ---- S6d (owner decision 18): one warning line in Server Status only when the user must act; the
// host name read from Tailscale on the verified path ----

test("S6d 1: Server Status's one warning line, only when the user must act: forwarding on while stopped, another app on the port, Tailscale's name not usable; never a button", async () => {
  const cases: Array<[string, Json, Json, string | null]> = [
    ["running, on", view("on", { offers: [offer("turn_off")] }), { ...stoppedTailscale(), state: "running" }, null],
    ["stopped, off", view("off", { targetPort: null, offers: [offer("turn_on")] }), stoppedTailscale(), null],
    ["stopped, still on", view("on_stopped", { offers: [offer("turn_off")] }), stoppedTailscale(), "Forwarding is still on. Turn it off if you won't use the server for a while. See Settings, Tailscale."],
    ["another app", { ...view("on_listener", { offers: [offer("turn_off")] }), forwarding: { ...view("on_listener").forwarding, style: "error", offers: [offer("turn_off")] } }, stoppedTailscale(), "Something is listening on port 41532, and Tailscale is set to forward to it. See Settings, Tailscale."],
    ["not connected", { available: false, reason: "not_connected", commands: copyCommands(443, 41532), verified: true }, stoppedTailscale(), "Tailscale isn't connected. Open Tailscale and connect."],
    ["certificates off", { ...view("off", { targetPort: null }), httpsReady: false }, stoppedTailscale(), "HTTPS Certificates are off in Tailscale. Turn them on in the admin console."],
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

test("S6d 3: started without the Tailscale address: Server Status and the tab say why with the next step; the Endpoint is the running viewer's", async () => {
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

test("S6d 3: the HTTPS address field stays where the name can't be read (App Store, more than one account, an unlisted daemon, no service) and for a manual address that isn't a Tailscale name", async () => {
  const cases: Array<[string, Json | null, Json]> = [
    ["App Store", { available: false, reason: "app_store", commands: copyCommands(443, 41532) }, stoppedTailscale()],
    ["more than one account", { available: false, reason: "multiple_accounts", commands: copyCommands(443, 41532), verified: false }, stoppedTailscale()],
    // Review s6d-1 finding 3: an unlisted daemon (the version header) is the copy path.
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

// ---- S6d fix round 1 (code-review-s6d-1.md) ----

test("S6d fix 1 (finding 4): turning Tailscale on reads the name again and saves the name read now; with HTTPS Certificates off nothing is saved and the tab says why", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false, offers: [] }));
  const p = await panel({ status: stoppedLocal(), forwarding });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    // The Mac's name changes after the status read.
    const renamed = "studio-mac-2.tail1234.ts.net";
    forwarding.current = { ...view("off", { targetPort: null, addressSet: false, offers: [] }), identity: { profileId: "p", nodeId: "n", dnsName: renamed, origin: `https://${renamed}` }, httpsReady: false };
    p.toggle("Tailscale").click();
    await waitFor(() => Boolean(p.doc.querySelector('[data-testid="httpsOff"]')));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(p.calls.filter(([call]) => call === "save").length, 0, "no certificate for the name: nothing is saved");
    forwarding.current = { ...forwarding.current, httpsReady: true };
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([call]) => call === "save"));
    assert.equal((p.calls.find(([call]) => call === "save")![1] as Json).externalUrl, `https://${renamed}`);
  } finally {
    p.close();
  }
});

test("S6d fix 1 (finding 4): B2's switch also saves the name read now", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, addressSet: false }));
  const p = await panel({ status: { ...stoppedLocal({ httpsEnabled: true, httpsCertPath: "/c.pem", httpsKeyPath: "/k.pem" }), settingsRevision: "r1", legacyHttps: { value: true, held: false, notice: "removal_warning" } }, forwarding });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    forwarding.current = { ...view("off", { targetPort: null, addressSet: false }), identity: { profileId: "p", nodeId: "n", dnsName: "studio-mac-2.tail1234.ts.net", origin: "https://studio-mac-2.tail1234.ts.net" } };
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([call]) => call === "resolve"));
    assert.equal((p.calls.find(([call]) => call === "resolve")![1] as Json).externalUrl, "https://studio-mac-2.tail1234.ts.net");
  } finally {
    p.close();
  }
});

test("S6d fix 1 (finding 5): running without the Tailscale route (active origin empty): the local QR isn't muted, no forwarding caption, no Check, no Turn on", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, offers: [] }));
  const p = await panel({ status: { ...stoppedTailscale(), state: "running", url: "http://localhost:41532", activeOrigin: "", tailscaleName: { kind: "unusable", reason: "not_connected" } }, forwarding });
  try {
    await waitFor(() => p.text().includes("Tailscale connected, this Mac is studio-mac."));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(p.doc.querySelector('[aria-label="QR code"] img')?.getAttribute("data-muted"), null);
    assert.equal(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Opens only on this computer.");
    assert.equal(p.button("Check connection"), undefined);
    assert.equal(p.button("Turn on forwarding"), undefined);
    assert.match(statusLineText(p) || "", /then restart the server\./);
  } finally {
    p.close();
  }
});

test("S6d fix 1 (finding 6): running with Funnel, Services or Serve settings the plugin can't read: one warning line in Server Status, no button; a Terminal forwarding stays quiet while running", async () => {
  const running = { ...stoppedTailscale(), state: "running" };
  const cases: Array<[string, string, RegExp | null]> = [
    ["funnel", "funnel", /^Port 443 has Funnel settings in Tailscale\. Use the commands in Settings, Tailscale\.$/],
    ["services", "services", /^Tailscale Services are set up on this Mac\. Use the commands in Settings, Tailscale\.$/],
    ["unreadable", "unknown_keys", /^The plugin couldn't confirm Tailscale's settings\. Use the commands in Settings, Tailscale\.$/],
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

test("S6d fix 1 (review coverage): an address drafted before access is verified: the save still asks D15 and Turn off at the old address acts before the save", async () => {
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
    await waitFor(() => p.text().includes("Forwarding: on"));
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

test("S6d fix 1 (review coverage): on the copy path a status toggle saves only itself; the address and port drafts are neither saved nor lost", async () => {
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

// ---- S6d fix round 2 (code-review-s6d-2.md) ----

test("S6d fix 2 (finding 2): running on address A with B saved since: the QR and Endpoint are A's, not muted by B's forwarding state, no Check, and a restart is asked for", async () => {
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

// ---- S6d fix round 3 (code-review-s6d-3.md) ----

const RESTART = "The server is running with an earlier Tailscale setting. Restart the server to apply the saved one.";

test("S6d fix 3 (finding 1): a saved address with a trailing dot, running on its canonical origin: no restart notice, Check offered, no address field", async () => {
  const check = { bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: ORIGIN } };
  const p = await panel({ status: { ...stoppedTailscale({ externalUrl: `${ORIGIN}.` }), state: "running", url: ORIGIN, activeOrigin: ORIGIN }, forwarding: fakeForwarding(view("on", { check, offers: [offer("turn_off")] })) });
  try {
    await waitFor(() => Boolean(p.button("Check connection")));
    assert.equal(p.doc.querySelector('[data-testid="tailscaleProblem"]'), null);
    assert.equal(statusLineText(p), "");
    assert.equal(p.doc.querySelector('[aria-label="HTTPS address"]'), null);
  } finally {
    p.close();
  }
});

test("S6d fix 3 (finding 2): running on A with the address cleared since, and running locally with A saved since: the restart notice in both places, the running route kept", async () => {
  const cleared = await panel({ status: { ...stoppedLocal(), state: "running", url: ORIGIN, activeOrigin: ORIGIN }, forwarding: fakeForwarding(view("on", { offers: [offer("turn_off")] })) });
  try {
    await waitFor(() => statusLineText(cleared) === RESTART);
    assert.equal(cleared.doc.querySelector('[data-testid="tailscaleProblem"]')?.textContent, RESTART);
    assert.equal(cleared.toggle("Tailscale").checked, false);
    assert.equal(cleared.doc.querySelector<HTMLTextAreaElement>("#accessUrl")!.value, ORIGIN);
  } finally {
    cleared.close();
  }
  // As the adapter reads it for a viewer without the route: no Turn on (server test "S6d fix 1 (finding 5)").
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

test("S6d fix 3 (sweep): a draft that the manager reads as the saved origin (trailing dot, case) isn't an address change: no D15", async () => {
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
    await waitFor(() => p.text().includes("Forwarding: on"));
    submitForm(p);
    await waitFor(() => p.calls.some(([call]) => call === "save"));
    assert.equal(p.dialogs.length, 0);
    assert.equal(forwarding.acts.length, 0);
  } finally {
    p.close();
  }
});
