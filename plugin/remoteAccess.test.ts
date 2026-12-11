import { test } from "vitest";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { allTexts, checkCaption, checkNotOfferedText, copyPathHelp, d10For, serveCommand, DIALOG_TITLE, dialogs, endpointState, forwardingLine, alsoForwardedLines, httpsAddressError, startBlockedMessage, statusLine, unavailableText, withCli } from "./remoteAccess";

// S6 Shell rows (design §9): the words of §7.1, §7.3–§7.6 as the panel shows them.

const require = createRequire(import.meta.url);
const { copyCommands } = require(resolve("dist/.generated/plugin-service/tailscaleForwarding.cjs"));

const DNS = "studio-mac.tail1234.ts.net";
const offer = (action: string, extra: Record<string, unknown> = {}) => ({ action, confirm: null, scope: "configured", bound: { profileId: "p", nodeId: "n", host: DNS, servePort: 443, state: "off", targetPort: null, viewerPort: 41532, etag: "e".repeat(64) }, ...extra });

function view(code: string, { targetPort = 41532 as number | null, offers = [] as unknown[], also = [] as unknown[] } = {}) {
  return {
    available: true,
    identity: { profileId: "p", nodeId: "n", dnsName: DNS },
    build: null,
    address: { host: DNS, servePort: 443, origin: `https://${DNS}` },
    addressMatches: true,
    httpsReady: true,
    addressSet: true,
    forwarding: { code, style: "normal", servePort: 443, targetPort, listener: null, offers },
    alsoForwarded: also,
    check: null,
    commands: copyCommands(443, 41532),
  } as any;
}

test("the §7.1 forwarding line in each state, with its style and buttons", () => {
  const rows: Array<[string, Parameters<typeof view>[1], string, string, string[]]> = [
    ["off", { targetPort: null, offers: [offer("turn_on")] }, "Forwarding: off", "normal", ["Turn on forwarding"]],
    ["on", { offers: [offer("turn_off")] }, "Forwarding: on, to port 41532", "normal", ["Turn off forwarding"]],
    ["on_stopped", { offers: [offer("turn_off")] }, "Forwarding is still on. Turn it off if you won't use the server for a while.", "normal", ["Turn off forwarding"]],
    ["on_listener", { offers: [offer("turn_off")] }, "Something is listening on port 41532, and Tailscale is set to forward to it.", "error", ["Turn off forwarding"]],
    ["other_port", { targetPort: 3000, offers: [offer("turn_off", { confirm: "D8" }), offer("move", { confirm: "D8" })] }, `Tailscale forwards https://${DNS} to port 3000 on this Mac. This server uses port 41600. This forwarding may belong to another app.`, "warning", ["Change…"]],
    ["null_config", { targetPort: null, offers: [offer("turn_on", { confirm: "D14" })] }, "Tailscale returned no Serve settings.", "normal", ["Turn on forwarding"]],
    ["funnel", { targetPort: null }, "Port 443 has Funnel settings in Tailscale. Use the commands below.", "normal", []],
    ["services", { targetPort: null }, "Tailscale Services are set up on this Mac. Use the commands below.", "normal", []],
    ["unknown_keys", { targetPort: null }, "The plugin couldn't confirm Tailscale's settings. Use the commands below.", "normal", []],
    ["foreground", { targetPort: null }, "Tailscale forwards port 443 from a Terminal window running tailscale serve (not set by the plugin). Press Control-C in that Terminal window.", "normal", []],
    ["other_settings", { targetPort: null }, "Port 443 has other Tailscale settings. The plugin doesn't change them. Check with tailscale serve status --json.", "normal", []],
  ];
  for (const [code, options, text, style, buttons] of rows) {
    const line = forwardingLine(view(code, options), code === "other_port" ? 41600 : 41532, `https://${DNS}`);
    assert.equal(line.text, text, code);
    assert.equal(line.style, style, code);
    assert.deepEqual(line.buttons.map((button) => button.label), buttons, code);
  }
  // D14 is asked for the null config's Turn on; Change… opens D8.
  assert.equal(forwardingLine(view("null_config", { offers: [offer("turn_on", { confirm: "D14" })] }), 41532).buttons[0].d14, true);
  assert.equal(forwardingLine(view("other_port", { targetPort: 3000, offers: [offer("turn_off", { confirm: "D8" })] }), 41532).buttons[0].kind, "change");
  // Tailscale can't be read: stopping the server doesn't turn it off, with the status command.
  const unreadable = forwardingLine({ available: false, reason: "unconfirmed", commands: copyCommands(443, 41532) } as any, 41532);
  assert.equal(unreadable.text, "Stopping the server doesn't turn off Tailscale forwarding. Check with tailscale serve status --json.");
  // Hammer S6b 5, Jelly 8: a mapping is named by the identity the classification used. At the
  // Endpoint's address only the port; another configured name (B) or no Endpoint shows A's origin.
  assert.equal(forwardingLine(view("on", { offers: [offer("turn_off")] }), 41532, null).text, `Forwarding: on, https://${DNS} to port 41532`);
  const manual = { ...view("on", { offers: [offer("turn_off")] }), address: { host: "other-mac.tail1234.ts.net", servePort: 443, origin: "https://other-mac.tail1234.ts.net" }, addressMatches: false };
  assert.equal(forwardingLine(manual, 41532, manual.address.origin).text, `Forwarding: on, https://${DNS} to port 41532`);
  assert.match(forwardingLine({ ...view("other_port", { targetPort: 3000 }), address: manual.address }, 41532, manual.address.origin).text, new RegExp(`^Tailscale forwards https://${DNS.replace(/\./g, "\\.")} to port 3000`));
  assert.equal(unreadable.commands, true);
  // Also forwarded, with its own Turn off.
  const also = alsoForwardedLines(view("on", { also: [{ servePort: 8443, origin: `https://${DNS}:8443`, offer: offer("turn_off") }] }), 41532);
  assert.deepEqual(also.map((entry) => [entry.text, entry.button?.label]), [[`Also forwarded: https://${DNS}:8443 to port 41532`, "Turn off forwarding"]]);
});

test("the status line from detection (§6 step 1, §8.0)", () => {
  assert.equal(statusLine(view("off")), "Tailscale connected, this Mac is studio-mac.");
  assert.equal(statusLine({ available: false, reason: "not_installed", commands: copyCommands(443, 1) } as any), "Tailscale isn't installed.");
  assert.equal(statusLine({ available: false, reason: "not_connected", commands: copyCommands(443, 1) } as any), "Tailscale is installed but not connected. Open Tailscale and connect.");
  assert.equal(statusLine(null), "Tailscale can't be checked on this Mac.");
  for (const reason of ["not_allowlisted", "not_admin", "multiple_accounts", "unconfirmed", "not_macos"]) assert.match(unavailableText(reason as any), /Use the commands below/);
});

test("§7.6 Endpoint and QR, row by row, and the check results", () => {
  const origin = `https://${DNS}`;
  const rows: Array<[Parameters<typeof endpointState>[0], ReturnType<typeof endpointState>]> = [
    [{ state: "stopped", route: "local", url: "http://localhost:41532", externalOrigin: "", blocked: null }, { value: "", muted: false, routeLine: "", caption: "Available while running.", blocked: false }],
    [{ state: "stopped", route: "tailscale", url: origin, externalOrigin: origin, blocked: null }, { value: origin, muted: true, routeLine: "Via Tailscale, encrypted", caption: "Available while running.", blocked: false }],
    [{ state: "stopped", route: "tailscale", url: origin, externalOrigin: origin, blocked: "Add a user with a password to use Tailscale." }, { value: "", muted: false, routeLine: "Add a user with a password to use Tailscale.", caption: "", blocked: true }],
    [{ state: "running", route: "local", url: "http://localhost:41532", externalOrigin: "", blocked: null }, { value: "http://localhost:41532", muted: false, routeLine: "This computer only", caption: "Opens only on this computer.", blocked: false }],
    [{ state: "running", route: "tailscale", url: origin, externalOrigin: origin, blocked: null }, { value: origin, muted: false, routeLine: "Via Tailscale, encrypted", caption: "Open on a device with Tailscale turned on.", blocked: false }],
    [{ state: "running", route: "lan", url: "http://192.168.1.20:41532", externalOrigin: "", blocked: null }, { value: "http://192.168.1.20:41532", muted: false, routeLine: "Same network, not encrypted", caption: "Open on a device on this Wi-Fi.", blocked: false }],
    [{ state: "running", route: "https", url: "https://studio.local:41532", externalOrigin: "", blocked: null }, { value: "https://studio.local:41532", muted: false, routeLine: "Built-in HTTPS", caption: "Scan to open on your phone.", blocked: false }],
  ];
  for (const [input, expected] of rows) assert.deepEqual(endpointState(input), expected, JSON.stringify(input));
  assert.equal(checkCaption("ok"), "This Mac reached this server at this address.");
  assert.equal(checkCaption("no_answer"), "No answer at this address. Check that forwarding is on and Tailscale is running on this Mac.");
  assert.equal(checkCaption("certificate"), "The address's certificate isn't ready yet. Try again in a minute.");
  assert.equal(checkCaption("another_server"), "Another server answered at this address. Turn off the other forwarding, or use another port.");
  assert.equal(checkCaption("address_mismatch"), "This address isn't the one saved in Settings, Tailscale. Use this address there.");
  // S6c 1: an invalid address is fixed in the Tailscale tab.
  assert.deepEqual(startBlockedMessage("remote_url_invalid", "").action, { label: "Open Tailscale settings", kind: "tailscale" });
  // Hammer S6b 11: an invalid address shows the §7.3 detail with the refusal.
  assert.equal(startBlockedMessage("remote_url_invalid", "http://studio-mac.tail1234.ts.net").message, "The HTTPS address isn't valid. Use the address that starts with https://.");
  assert.equal(startBlockedMessage("remote_requires_loopback_bind").action?.label, "Fix automatically");
  assert.equal(startBlockedMessage("remote_and_lan").message, "Tailscale and Same network can't be on together.");
});

test("copy command from the real ports: --set-path=/, no --bg, the keep-open text; D3 says Control-C and closing the window", () => {
  const commands = copyCommands(8443, 41600);
  // The panel's own command (no service loaded) is the service's, character for character.
  assert.equal(serveCommand(8443, 41600), commands.serve);
  assert.equal(serveCommand(443, 41532), copyCommands(443, 41532).serve);
  const help = copyPathHelp(commands.serve);
  assert.equal(help.command, "tailscale serve --https=8443 --set-path=/ http://127.0.0.1:41600");
  assert.doesNotMatch(help.command!, /--bg/);
  assert.equal(help.keepOpen, "Keep the Terminal window open while your devices connect. To stop, press Control-C.");
  // The App Store app (Jelly S6b-2 N1): the command itself uses the app's executable, quoted; no "in place of" line.
  assert.equal(withCli(commands.serve!, commands.appStoreCli), '"/Applications/Tailscale.app/Contents/MacOS/Tailscale" serve --https=8443 --set-path=/ http://127.0.0.1:41600');
  assert.equal(withCli(commands.serve!, null), commands.serve);
  assert.equal(unavailableText("app_store"), "Tailscale (App Store app) can't be changed from the plugin. Run the command below.");
  assert.doesNotMatch(JSON.stringify(help), /in place of/);
  // The standalone panel (Hammer S6b-2 1): run, paste and save, then start; the command doesn't need the server.
  const standalone = copyPathHelp(serveCommand(443, 41532), { firstRun: true, standalone: true });
  assert.deepEqual([standalone.intro, standalone.paste], ["Run this in Terminal and keep the window open:", "Paste the https://….ts.net address it prints above, save, then start the server."]);
  assert.equal(copyPathHelp(commands.serve, { windows: true }).keepOpen, "Keep the command window open while your devices connect. To stop, press Control-C.");
  // First run (Hammer S6b 2, Jelly 1): start, run, then paste the printed address in Connection.
  const first = copyPathHelp(serveCommand(443, 41532), { firstRun: true });
  assert.deepEqual([first.intro, first.command, first.paste], ["Start the server, then run this in Terminal and keep the window open:", "tailscale serve --https=443 --set-path=/ http://127.0.0.1:41532", "Paste the https://….ts.net address it prints above, then click Save address."]);
  // No off command on this path; the hand-made --bg off command is never part of the help.
  assert.doesNotMatch(JSON.stringify(help) + JSON.stringify(first), /\boff\b/);
  const d3 = dialogs.d3(8443);
  assert.deepEqual([d3.id, d3.type, d3.message, d3.buttons], ["D3", "info", "Also stop Tailscale forwarding?", ["Done"]]);
  assert.match(d3.detail, /Press Control-C in the Terminal window running tailscale serve, then check that tailscale serve status --json shows port 8443 neither at the top level nor under Foreground\./);
  assert.match(d3.detail, /Closing the window also stops it/);
});

test("dialogs D1–D15 say what §7.5 says, with the buttons in order", () => {
  const origin = `https://${DNS}`;
  const expect = (spec: { id: string; type: string; message: string; buttons: string[] }, id: string, type: string, message: string, buttons: string[]) => {
    assert.deepEqual([spec.id, spec.type, spec.message, spec.buttons], [id, type, message, buttons]);
  };
  expect(dialogs.d1(), "D1", "warning", "Add a user with a password first.", ["Open Access settings", "Cancel"]);
  expect(dialogs.d2("same_network"), "D2", "question", "Turn off Same network?", ["Turn off and continue", "Cancel"]);
  expect(dialogs.d2("tailscale"), "D2", "question", "Turn off Tailscale?", ["Turn off and continue", "Cancel"]);
  expect(dialogs.d4(), "D4", "warning", "Devices on this Wi-Fi connect without encryption.", ["Cancel", "Turn on"]);
  expect(dialogs.d5(), "D5", "warning", "Sign out everyone?", ["Cancel", "Sign out all"]);
  expect(dialogs.d6(), "D6", "warning", "Use this server without encryption?", ["Cancel", "Use without encryption"]);
  expect(dialogs.d7(origin), "D7", "question", "Turn on Tailscale forwarding?", ["Cancel", "Turn on"]);
  assert.equal(dialogs.d7(origin).detail, `Tailscale will send ${origin} to this server. It stays on, also when the server stops or Eagle quits, until you turn it off here.`);
  expect(dialogs.d8(origin, 3000, 41532, true), "D8", "question", "Change the forwarding to port 3000?", ["Cancel", "Turn off forwarding", "Move forwarding to port 41532"]);
  expect(dialogs.d8(origin, 3000, 41532, false), "D8", "question", "Change the forwarding to port 3000?", ["Cancel", "Turn off forwarding"]);
  expect(dialogs.d9(443, true), "D9", "info", "Port 443 is already used in Tailscale Serve.", ["Use port 8443", "Close"]);
  expect(dialogs.d9(443, false), "D9", "info", "Port 443 is already used in Tailscale Serve.", ["Close"]);
  expect(dialogs.d11(41532, true), "D11", "warning", "Port 41532 on this Mac is used by another app.", ["Turn off forwarding", "Open Connection", "Close"]);
  expect(dialogs.d11(41532, false), "D11", "warning", "Port 41532 on this Mac is used by another app.", ["Open Connection", "Close"]);
  expect(dialogs.d12(origin, 41532), "D12", "question", "Turn off Tailscale forwarding too?", ["Turn off forwarding", "Keep"]);
  expect(dialogs.d14(), "D14", "question", "Tailscale returned no Serve settings for this account.", ["Cancel", "Turn on"]);
  expect(dialogs.d15Port(origin, 41532, 41600), "D15", "question", "Move Tailscale forwarding to port 41600 too?", ["Keep", "Move forwarding"]);
  expect(dialogs.d15Address(origin), "D15", "question", "Turn off Tailscale forwarding at the old address?", ["Keep", "Turn off forwarding"]);
  assert.equal(DIALOG_TITLE, "Media Preview Server");
});

test("D10 by the result of a click: one fixed line per result, and none for done or stale", () => {
  const v = view("off");
  const detail = (kind: string, extra: Record<string, unknown> = {}) => d10For({ kind, view: v, ...extra } as any, 41532);
  assert.equal(detail("done"), null);
  assert.equal(detail("stale", { reoffer: null }), null);
  const rows: Array<[string, Record<string, unknown>, string, RegExp]> = [
    ["not_changed", {}, "Tailscale settings weren't changed.", /^Tailscale settings changed while the plugin was checking\. Nothing was changed\.$/],
    ["failed", {}, "Tailscale settings weren't changed.", /refused the change/],
    ["no_answer", {}, "The plugin couldn't confirm Tailscale's settings.", /^Tailscale didn't answer\. The line shows what Tailscale reports now; the change may still be applied\.$/],
    ["unknown_applied", {}, "The plugin couldn't confirm Tailscale's settings.", /^The plugin doesn't know whether the change was applied\./],
    ["unexpected_after", {}, "The plugin couldn't confirm Tailscale's settings.", /didn't look as expected afterwards\. Check with tailscale serve status --json\./],
    ["account_changed", {}, "The plugin couldn't confirm Tailscale's settings.", /account changed during the change/],
    ["applied_unverified", {}, "The plugin couldn't confirm Tailscale's settings.", /accepted the change, but the plugin couldn't read its settings back/],
    ["refused", { reason: "port_in_use" }, "Tailscale settings weren't changed.", /Something is listening on port 41532/],
  ];
  for (const [kind, extra, message, line] of rows) {
    const spec = detail(kind, extra)!;
    assert.equal(spec.message, message, kind);
    assert.match(spec.detail, line, kind);
    assert.deepEqual(spec.buttons, ["Try again", "Close"], kind);
  }
});

test("§7.3 HTTPS address errors", () => {
  assert.equal(httpsAddressError("", true), "Enter the HTTPS address from Tailscale.");
  assert.equal(httpsAddressError("", false), null);
  assert.equal(httpsAddressError("http://studio-mac.tail1234.ts.net", true), "Use the address that starts with https://.");
  assert.equal(httpsAddressError("https://studio-mac.tail1234.ts.net/viewer", true), "Enter only the address, ending in .ts.net, with nothing after it.");
  assert.equal(httpsAddressError("https://100.64.0.1", true), "Use the name address that ends in .ts.net, not the numbers.");
  assert.equal(httpsAddressError(`https://${DNS}`, true), null);
  assert.equal(httpsAddressError(`https://${DNS}:8443/`, true), null);
});

test("no keyboard hints and no middle-dot separators in any text the panel shows", () => {
  for (const text of allTexts()) {
    assert.doesNotMatch(text, /⌘|Ctrl\+|Cmd\+/, text);
    assert.doesNotMatch(text, /[·•・]/, text);
  }
});

test("Hammer S6c 5: Check connection without an offer names only a next step that exists", () => {
  assert.equal(checkNotOfferedText(view("off", { offers: [offer("turn_on")] }) as any, 41532), "Forwarding isn't on for this server. Turn on forwarding, then check.");
  assert.equal(checkNotOfferedText(view("off") as any, 41532), "Forwarding isn't on for this server.");
  assert.equal(checkNotOfferedText(view("foreground", { targetPort: null }) as any, 41532), "This address is forwarded from a Terminal window, which the plugin can't check.");
  assert.equal(checkNotOfferedText(view("other_port", { targetPort: 3000 }) as any, 41532), "Tailscale forwards this address to port 3000, not to this server's port 41532.");
  assert.match(checkNotOfferedText(view("funnel") as any, 41532), /See Settings, Tailscale\.$/);
  for (const code of ["off", "foreground", "other_port", "funnel", "services", "unknown_keys", "other_settings", "on_listener"]) {
    assert.doesNotMatch(checkNotOfferedText(view(code) as any, 41532), /below/);
  }
});
