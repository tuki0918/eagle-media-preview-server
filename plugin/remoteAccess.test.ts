import { test } from "vitest";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { actFailureText, allTexts, checkFailureText, COPY_PATH_FORWARDING_LINE, copyPathHelp, serveCommand, DIALOG_TITLE, dialogs, endpointState, forwardingLines, httpsAddressError, startBlockedMessage, statusLine, unavailableText, withCli } from "./remoteAccess";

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

test("S6e: the tab's lines for the forwarding states the switch doesn't show, each with a link only where the state needs one", () => {
  const origin = `https://${DNS}`;
  type Row = [string, Parameters<typeof view>[1], boolean, string | null, string, string | null];
  const rows: Row[] = [
    // The normal states: the switch on with its forwarding, off with none.
    ["on", { offers: [offer("turn_off")] }, true, null, "", null],
    ["off", { targetPort: null, offers: [offer("turn_on")] }, false, null, "", null],
    ["null_config", { targetPort: null, offers: [offer("turn_on", { confirm: "D14" })] }, false, null, "", null],
    // Tailscale on without its forwarding (removed elsewhere): Turn on.
    ["off", { targetPort: null, offers: [offer("turn_on")] }, true, "Tailscale doesn't forward this address to the server.", "warning", "Turn on"],
    // A forwarding left on with Tailscale off: Turn off.
    ["on", { offers: [offer("turn_off")] }, false, `Tailscale still forwards ${origin} to this server.`, "warning", "Turn off"],
    ["on_stopped", { offers: [offer("turn_off")] }, false, `Tailscale still forwards ${origin} to port 41532.`, "warning", "Turn off"],
    // Left on while stopped with Tailscale on: the switch removes it, so no link.
    ["on_stopped", { offers: [offer("turn_off")] }, true, "Forwarding stays on while the server is stopped. To remove it, turn Tailscale off.", "warning", null],
    ["on_listener", { offers: [offer("turn_off")] }, true, `Another app is listening on port 41532, and Tailscale forwards ${origin} to it.`, "error", "Turn off"],
    ["other_port", { targetPort: 3000, offers: [offer("turn_off", { confirm: "D8" }), offer("move", { confirm: "D8" })] }, true, `Tailscale forwards ${origin} to port 3000, not to this server's port 41532.`, "warning", "Change…"],
    ["funnel", { targetPort: null }, true, `${origin} has Funnel settings in Tailscale, which the plugin doesn't change.`, "warning", null],
    ["services", { targetPort: null }, false, "Tailscale Services are set up on this Mac, which the plugin doesn't change.", "warning", null],
    ["unknown_keys", { targetPort: null }, true, "The plugin couldn't read Tailscale's Serve settings, so it doesn't change them.", "warning", null],
    ["foreground", { targetPort: null }, true, `A Terminal window running tailscale serve forwards ${origin}. To stop it, press Control-C there.`, "normal", null],
    ["other_settings", { targetPort: null }, true, "Port 443 has other Tailscale settings, which the plugin doesn't change.", "warning", null],
  ];
  for (const [code, options, tailscaleOn, text, style, link] of rows) {
    const lines = forwardingLines(view(code, options), { port: 41532, tailscaleOn });
    const name = `${code}, Tailscale ${tailscaleOn ? "on" : "off"}`;
    if (text === null) {
      assert.deepEqual(lines, [], name);
      continue;
    }
    assert.deepEqual(lines.map((line) => [line.code, line.text, line.style, line.link?.label ?? null]), [[code, text, style, link]], name);
  }
  // Change… opens D8; the missing forwarding's Turn on carries the offer's D14.
  assert.equal(forwardingLines(view("other_port", { targetPort: 3000, offers: [offer("turn_off", { confirm: "D8" })] }), { port: 41532, tailscaleOn: true })[0].link?.kind, "change");
  assert.equal(forwardingLines(view("null_config", { targetPort: null, offers: [offer("turn_on", { confirm: "D14" })] }), { port: 41532, tailscaleOn: true })[0].link?.offer.confirm, "D14");
  // A saved address naming another device: its missing forwarding isn't this server's to turn on.
  const manual = { ...view("off", { targetPort: null }), address: { host: "other-mac.tail1234.ts.net", servePort: 443, origin: "https://other-mac.tail1234.ts.net" }, addressMatches: false };
  assert.deepEqual(forwardingLines(manual, { port: 41532, tailscaleOn: true }), []);
  // HTTPS Certificates off: no Turn on (the tab shows the admin console step instead).
  assert.deepEqual(forwardingLines({ ...view("off", { targetPort: null, offers: [] }), httpsReady: false }, { port: 41532, tailscaleOn: true }), []);
  // Also forwarded, with its own Turn off, in either mode.
  for (const tailscaleOn of [true, false]) {
    const also = forwardingLines(view(tailscaleOn ? "on" : "off", { also: [{ servePort: 8443, origin: `${origin}:8443`, offer: offer("turn_off") }] }), { port: 41532, tailscaleOn });
    assert.deepEqual(also.map((line) => [line.code, line.text, line.link?.label]), [["also", `Tailscale also forwards ${origin}:8443 to this server.`, "Turn off"]]);
  }
  // Tailscale can't be read: no lines; the copy path's own line says forwarding outlives the server.
  assert.deepEqual(forwardingLines({ available: false, reason: "unconfirmed", commands: copyCommands(443, 41532) } as any, { port: 41532, tailscaleOn: true }), []);
  assert.equal(COPY_PATH_FORWARDING_LINE, "Stopping the server doesn't turn off Tailscale forwarding. Check with tailscale serve status --json.");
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
    [{ state: "stopped", route: "tailscale", url: origin, externalOrigin: origin, blocked: null }, { value: origin, muted: true, routeLine: "", caption: "Available while running.", blocked: false }],
    [{ state: "stopped", route: "tailscale", url: origin, externalOrigin: origin, blocked: "Add a user with a password to use Tailscale." }, { value: "", muted: false, routeLine: "Add a user with a password to use Tailscale.", caption: "", blocked: true }],
    [{ state: "running", route: "local", url: "http://localhost:41532", externalOrigin: "", blocked: null }, { value: "http://localhost:41532", muted: false, routeLine: "This computer only", caption: "Opens only on this computer.", blocked: false }],
    [{ state: "running", route: "tailscale", url: origin, externalOrigin: origin, blocked: null }, { value: origin, muted: false, routeLine: "", caption: "Open on a device with Tailscale turned on.", blocked: false }],
    [{ state: "running", route: "lan", url: "http://192.168.1.20:41532", externalOrigin: "", blocked: null }, { value: "http://192.168.1.20:41532", muted: false, routeLine: "Public network, not encrypted", caption: "Open on a device on this Wi-Fi.", blocked: false }],
    [{ state: "running", route: "https", url: "https://studio.local:41532", externalOrigin: "", blocked: null }, { value: "https://studio.local:41532", muted: false, routeLine: "Built-in HTTPS", caption: "Scan to open on your phone.", blocked: false }],
  ];
  for (const [input, expected] of rows) assert.deepEqual(endpointState(input), expected, JSON.stringify(input));
  // S6e: the automatic check shows only a failure.
  assert.equal(checkFailureText("ok"), null);
  assert.equal(checkFailureText("not_offered"), null);
  assert.equal(checkFailureText("no_answer"), "Connection check failed: no answer at this address. Check that Tailscale is running on this Mac.");
  assert.equal(checkFailureText("certificate"), "Connection check failed: the address's certificate isn't ready yet. Restart the server in a minute to check again.");
  assert.equal(checkFailureText("another_server"), "Connection check failed: another server answered at this address.");
  assert.equal(checkFailureText("address_mismatch"), "Connection check failed: the server answered for another address. Restart the server.");
  // S6c 1: an invalid address is fixed in the Tailscale tab.
  assert.deepEqual(startBlockedMessage("remote_url_invalid", "").action, { label: "Open Tailscale settings", kind: "tailscale" });
  // Hammer S6b 11: an invalid address shows the §7.3 detail with the refusal.
  assert.equal(startBlockedMessage("remote_url_invalid", "http://studio-mac.tail1234.ts.net").message, "The HTTPS address isn't valid. Use the address that starts with https://.");
  assert.equal(startBlockedMessage("remote_requires_loopback_bind").action?.label, "Fix automatically");
  assert.equal(startBlockedMessage("remote_and_lan").message, "Tailscale and Public Network can't be on together.");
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
  // First run (Hammer S6b 2, Jelly 1): start, run, then paste the printed address in General.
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
  expect(dialogs.d2("same_network"), "D2", "question", "Turn off Public Network?", ["Turn off and continue", "Cancel"]);
  expect(dialogs.d2("tailscale"), "D2", "question", "Turn off Tailscale?", ["Turn off and continue", "Cancel"]);
  expect(dialogs.d4(), "D4", "warning", "Devices on this Wi-Fi connect without encryption.", ["Cancel", "Turn on"]);
  expect(dialogs.d6(), "D6", "warning", "Use this server without encryption?", ["Cancel", "Use without encryption"]);
  // S6e: the switch's own dialogs.
  expect(dialogs.d7(origin), "D7", "question", "Turn on Tailscale?", ["Cancel", "Turn on"]);
  assert.equal(dialogs.d7(origin).detail, `Tailscale will forward ${origin} to this server. The forwarding stays on when the server stops, until you turn Tailscale off here.`);
  expect(dialogs.d12(origin), "D12", "question", "Turn off Tailscale?", ["Cancel", "Turn off"]);
  assert.equal(dialogs.d12(origin).detail, `Tailscale will stop forwarding ${origin} to this server.`);
  expect(dialogs.d8(origin, 3000, 41532, true), "D8", "question", "Change the forwarding to port 3000?", ["Cancel", "Turn off forwarding", "Move to port 41532"]);
  expect(dialogs.d8(origin, 3000, 41532, false), "D8", "question", "Change the forwarding to port 3000?", ["Cancel", "Turn off forwarding"]);
  expect(dialogs.d11(41532, true), "D11", "warning", "Port 41532 is used by another app.", ["Turn off forwarding", "Open General settings", "Close"]);
  expect(dialogs.d11(41532, false), "D11", "warning", "Port 41532 is used by another app.", ["Open General settings", "Close"]);
  expect(dialogs.d14(), "D14", "question", "Tailscale has no Serve settings for this account.", ["Cancel", "Turn on"]);
  expect(dialogs.d15Port(origin, 41532, 41600), "D15", "question", "Move Tailscale forwarding to port 41600 too?", ["Keep", "Move forwarding"]);
  expect(dialogs.d15Address(origin), "D15", "question", "Turn off Tailscale forwarding at the old address?", ["Keep", "Turn off forwarding"]);
  assert.equal(DIALOG_TITLE, "Media Preview Server");
});

test("S6e: one line by the result of a write, none when it was done", () => {
  const v = view("off");
  const line = (kind: string, extra: Record<string, unknown> = {}) => actFailureText({ kind, view: v, ...extra } as any, 41532);
  assert.equal(line("done"), null);
  const rows: Array<[string, Record<string, unknown>, string]> = [
    ["stale", { reoffer: null }, "Tailscale's settings changed meanwhile. Nothing was changed."],
    ["not_changed", {}, "Tailscale's settings changed meanwhile. Nothing was changed."],
    ["failed", {}, "Tailscale refused the change. Nothing was changed."],
    ["no_answer", {}, "Tailscale didn't answer, so the plugin can't tell whether the change was applied."],
    ["unknown_applied", {}, "The plugin can't tell whether Tailscale applied the change."],
    ["unexpected_after", {}, "Tailscale's settings didn't look as expected afterwards. Check with tailscale serve status --json."],
    ["account_changed", {}, "Tailscale's account changed during the change. Check tailscale serve status --json in each account."],
    ["applied_unverified", {}, "Tailscale accepted the change, but the plugin couldn't read it back. Check with tailscale serve status --json."],
    ["refused", { reason: "port_in_use" }, "Another app is using port 41532. Choose another port in General."],
    ["refused", { reason: "https_off" }, "Turn on HTTPS Certificates in the Tailscale admin console first. Nothing was changed."],
  ];
  for (const [kind, extra, text] of rows) assert.equal(line(kind, extra), text, kind);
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
