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
    identity: { profileId: "p", nodeId: "n", dnsName: DNS },
    build: null,
    address: { host: DNS, servePort: 443, origin: ORIGIN },
    addressMatches: addressSet,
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
  const state = { status };
  const manager: Json = {
    init: async () => state.status,
    status: async () => state.status,
    saveSettings: async ({ revision: _revision, ...payload }: Json) => {
      calls.push(["save", payload]);
      state.status = { ...state.status, settings: { ...state.status.settings, ...payload } };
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

test("Server Status rows and Connection tabs as §7.1 and §7.2; no shortcut hints and no middle dots anywhere in the window", async () => {
  const p = await panel({ status: stoppedTailscale(), forwarding: fakeForwarding(view("off", { targetPort: null, offers: [offer("turn_on")] })) });
  try {
    for (const label of ["Auto start", "Password protection", "Tailscale", "Same network", "Built-in HTTPS (being removed)"]) assert.ok(p.toggle(label), label);
    assert.deepEqual(Array.from(p.doc.querySelectorAll('[aria-label="Settings sections"] [role="tab"]')).map((tab) => tab.textContent), ["Connection", "Access", "Libraries"]);
    await waitFor(() => p.text().includes("Connected as studio-mac"));
    assert.match(p.text(), /Not needed for Tailscale\./);
    assert.match(p.text(), /Forwarding: off/);
    assert.ok(p.button("Turn on forwarding"));
    // Stopped in Tailscale mode: the address grey, the route line, the caption (§7.6).
    const endpoint = p.doc.querySelector<HTMLInputElement>("#accessUrl")!;
    assert.equal(endpoint.value, ORIGIN);
    assert.match(endpoint.className, /text-\[#9a9ea6\]/);
    assert.match(p.doc.querySelector('[data-testid="routeLine"]')!.textContent || "", /Via Tailscale, encrypted/);
    assert.equal(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Available while running.");
    assert.ok(p.doc.querySelector('[aria-label="HTTPS address"]'));
    assert.ok(p.doc.querySelector('[aria-label="Network name"]'));
    assert.ok(p.button("Sign out all devices"));
    const all = p.doc.body.innerHTML;
    assert.doesNotMatch(p.text(), /⌘|Ctrl\+/);
    assert.doesNotMatch(all, /aria-label="[^"]*(⌘|Ctrl\+)/);
    assert.doesNotMatch(p.text().replace(/Ready · /g, ""), /·/);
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
    assert.equal(p.dialogs[0].message, "Let the plugin change Tailscale settings?");
    assert.equal(forwarding.acts.length, 0, "Cancel in D7 sends nothing");

    p.dialogs.length = 0;
    const answers = ["Turn on", "Cancel"];
    p.win.eagle = { ...(p.win.eagle as Json), dialog: { showMessageBox: async (options: Json) => { p.dialogs.push(JSON.parse(JSON.stringify(options))); return { response: options.buttons.indexOf(answers.shift()) }; } } };
    p.button("Turn on forwarding")!.click();
    await waitFor(() => p.dialogs.length === 2);
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Let the plugin change Tailscale settings?", "Tailscale returned no Serve settings for this account."]);
    assert.equal(forwarding.acts.length, 0, "Cancel in D14 sends nothing");

    p.dialogs.length = 0;
    answers.push("Turn on");
    p.button("Turn on forwarding")!.click();
    await waitFor(() => forwarding.acts.length === 1);
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Tailscale returned no Serve settings for this account."], "D7 is not asked again");
    assert.equal(forwarding.acts[0].action, "turn_on");
    await waitFor(() => p.text().includes(`Forwarding: on, ${ORIGIN} → port 41532`));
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

test("D9: Turn on finds port P used in Serve; Use port 8443 only when 8443 is free there, and it changes the address only", async () => {
  const forwarding = fakeForwarding(view("off", { targetPort: null, offers: [offer("turn_on")] }), {
    act: async () => ({ kind: "stale", reoffer: null, view: view("other_settings", { targetPort: null }) }),
    readOverride: async (override) => {
      assert.equal(override.externalUrl, `${ORIGIN}:8443`);
      return view("off", { targetPort: null });
    },
  });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn on", "Use port 8443"] });
  try {
    await waitFor(() => Boolean(p.button("Turn on forwarding")));
    p.button("Turn on forwarding")!.click();
    await waitFor(() => p.calls.some(([name]) => name === "save"));
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Let the plugin change Tailscale settings?", "Port 443 is already used in Tailscale Serve."]);
    assert.deepEqual(p.dialogs[1].buttons, ["Use port 8443", "Close"]);
    assert.equal(forwarding.acts.length, 1, "no second write: the user presses Turn on again");
    assert.equal(p.calls.find(([name]) => name === "save")![1] && (p.calls.find(([name]) => name === "save")![1] as Json).externalUrl, `${ORIGIN}:8443`);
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
    await waitFor(() => Boolean(p.doc.querySelector('[data-testid="setupCommand"]')));
    assert.equal(p.doc.querySelector('[data-testid="setupCommand"]')?.textContent, "tailscale serve --https=443 --set-path=/ http://127.0.0.1:41600");
    const block = p.doc.querySelector('[data-testid="copyCommands"]')!.textContent || "";
    assert.match(block, /Start the server first\. Then run this in Terminal and keep the window open while your devices connect\./);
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
    await waitFor(() => p.text().includes("Connected as studio-mac"));
    p.toggle("Tailscale").click();
    await waitFor(() => p.calls.some(([name]) => name === "start"));
    assert.equal(p.dialogs[0].message, "Turn off Same network?");
    assert.deepEqual(p.calls.find(([name]) => name === "save")![1], { ...(p.calls.find(([name]) => name === "save")![1] as Json), externalUrl: ORIGIN, host: "127.0.0.1" });
  } finally {
    p.close();
  }
});

test("D4 before Same network turns on, D2 when Tailscale is on; D5 before Sign out all", async () => {
  const p = await panel({ status: stoppedTailscale(), answers: ["Turn off and continue", "Turn on", "Sign out all"] });
  try {
    p.toggle("Same network").click();
    await waitFor(() => p.calls.some(([name]) => name === "save"));
    assert.deepEqual(p.dialogs.map((entry) => entry.message), ["Turn off Tailscale?", "Devices on this Wi-Fi connect without encryption."]);
    assert.deepEqual(p.dialogs[1].buttons, ["Cancel", "Turn on"]);
    const saved = p.calls.find(([name]) => name === "save")![1] as Json;
    assert.equal(saved.host, "0.0.0.0");
    assert.equal(saved.externalUrl, "");
    p.button("Sign out all devices")!.click();
    await waitFor(() => p.calls.some(([name]) => name === "signOut"));
    assert.equal(p.dialogs[2].message, "Sign out everyone?");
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
    await waitFor(() => p.text().includes("Forwarding is on while the server is stopped."));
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

test("D15 on saving a new address: Turn off at the old address acts before the save", async () => {
  const turnOff = offer("turn_off", { bound: { state: "on", targetPort: 41532, viewerPort: null } });
  const order: string[] = [];
  const forwarding = fakeForwarding(view("on", { offers: [turnOff] }), { act: async () => { order.push("act"); return { kind: "done", view: view("off", { targetPort: null }) }; } });
  const p = await panel({ status: stoppedTailscale(), forwarding, answers: ["Turn off forwarding"] });
  try {
    await waitFor(() => p.text().includes("Forwarding: on"));
    const input = p.doc.querySelector<HTMLInputElement>('[aria-label="HTTPS address"]')!;
    Object.getOwnPropertyDescriptor(p.dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, "https://studio-mac.tail1234.ts.net:8443");
    input.dispatchEvent(new p.dom.window.Event("input", { bubbles: true }));
    await waitFor(() => input.getAttribute("value") === "https://studio-mac.tail1234.ts.net:8443");
    const save = p.manager.saveSettings;
    p.manager.saveSettings = async (payload: Json) => { order.push("save"); return save(payload); };
    p.doc.querySelector("form")!.dispatchEvent(new p.dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await waitFor(() => order.length === 2);
    assert.equal(p.dialogs[0].message, "Turn off Tailscale forwarding at the old address?");
    assert.deepEqual(order, ["act", "save"]);
  } finally {
    p.close();
  }
});

test("running in Tailscale mode: Check connection where §8.2 allows it, with the result caption; otherwise Open in browser", async () => {
  const check = { bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, viewerPort: 41532, address: "100.64.0.1", origin: ORIGIN } };
  const forwarding = fakeForwarding(view("on", { check, offers: [offer("turn_off")] }));
  const p = await panel({ status: { ...stoppedTailscale(), state: "running" }, forwarding });
  try {
    await waitFor(() => Boolean(p.button("Check connection")));
    assert.equal(p.doc.querySelector('[data-testid="qrCaption"]')?.textContent, "Open on a device with Tailscale turned on.");
    p.button("Check connection")!.click();
    await waitFor(() => p.doc.querySelector('[data-testid="checkResult"]')?.textContent === "This Mac reached this server at this address.");
  } finally {
    p.close();
  }
  const copy = await panel({ status: { ...stoppedTailscale(), state: "running" } });
  try {
    assert.ok(copy.button("Open in browser"));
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
