import { test } from "vitest";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { allTexts, CONNECTION_HELP, copyPathHelp, serveCommand, servePortOf, DIALOG_TITLE, dialogs, endpointState, httpsAddressError, serveCommandHelp, startBlockedMessage } from "./remoteAccess";

// The panel's words for Tailscale: the address errors, the command, the dialogs and the Endpoint, as the panel shows them.

const require = createRequire(import.meta.url);
const { serveCommandFor } = require(resolve("dist/.generated/plugin-service/externalUrl.cjs"));

const DNS = "studio-mac.tail1234.ts.net";

test("the Endpoint and QR, row by row", () => {
  const origin = `https://${DNS}`;
  const rows: Array<[Parameters<typeof endpointState>[0], ReturnType<typeof endpointState>]> = [
    [{ state: "stopped", route: "local", url: "http://localhost:41532", externalOrigin: "", blocked: null }, { value: "", muted: false, routeLine: "", caption: "Available while running.", blocked: false }],
    [{ state: "stopped", route: "tailscale", url: origin, externalOrigin: origin, blocked: null }, { value: origin, muted: true, routeLine: "", caption: "Available while running.", blocked: false }],
    [{ state: "stopped", route: "tailscale", url: origin, externalOrigin: origin, blocked: "Add a user with a password to use Tailscale." }, { value: "", muted: false, routeLine: "Add a user with a password to use Tailscale.", caption: "", blocked: true }],
    [{ state: "running", route: "local", url: "http://localhost:41532", externalOrigin: "", blocked: null }, { value: "http://localhost:41532", muted: false, routeLine: "This computer only", caption: "Opens only on this computer.", blocked: false }],
    [{ state: "running", route: "tailscale", url: origin, externalOrigin: origin, blocked: null }, { value: origin, muted: false, routeLine: "", caption: "Open on a device with Tailscale turned on.", blocked: false }],
    [{ state: "running", route: "lan", url: "http://192.168.1.20:41532", externalOrigin: "", blocked: null }, { value: "http://192.168.1.20:41532", muted: false, routeLine: "Public network, not encrypted", caption: "Open on a device on this Wi-Fi.", blocked: false }],
  ];
  for (const [input, expected] of rows) assert.deepEqual(endpointState(input), expected, JSON.stringify(input));
  // An invalid address is fixed in the Tailscale tab.
  assert.deepEqual(startBlockedMessage("remote_url_invalid", "").action, { label: "Open Tailscale settings", kind: "tailscale" });
  // An invalid address shows the detail with the refusal.
  assert.equal(startBlockedMessage("remote_url_invalid", "http://studio-mac.tail1234.ts.net").message, "The HTTPS address isn't valid. Use the address that starts with https://.");
  assert.equal(startBlockedMessage("remote_requires_loopback_bind").action?.label, "Fix automatically");
  assert.equal(startBlockedMessage("remote_and_lan").message, "Tailscale and Public Network can't be on together.");
});

test("the command from the real ports: --set-path=/, foreground (no --bg), the keep-open text; the stop-forwarding dialog says Control-C", () => {
  // The panel's command is the CLI's, character for character.
  assert.equal(serveCommand(8443, 41600), serveCommandFor("https://studio-mac.tail1234.ts.net:8443", 41600));
  assert.equal(serveCommand(443, 41532), serveCommandFor(`https://${DNS}`, 41532));
  assert.equal(serveCommand(443, 41532), serveCommandFor("", 41532));
  assert.equal(serveCommandFor("https://bad address", 41532), null);
  assert.equal(servePortOf(`https://${DNS}:8443`), 8443);
  assert.equal(servePortOf(`https://${DNS}`), 443);
  const help = copyPathHelp(serveCommand(8443, 41600));
  assert.equal(help.command, "tailscale serve --https=8443 --set-path=/ http://127.0.0.1:41600");
  assert.doesNotMatch(help.command!, /--bg/);
  assert.equal(help.keepOpen, "Keep the Terminal window open while your devices connect. To stop, press Control-C.");
  // The standalone panel: run, paste and save, then start; the command doesn't need the server.
  const standalone = copyPathHelp(serveCommand(443, 41532), { firstRun: true });
  assert.deepEqual([standalone.intro, standalone.command, standalone.paste], ["Run this in Terminal and keep the window open:", "tailscale serve --https=443 --set-path=/ http://127.0.0.1:41532", "Paste the https://….ts.net address it prints above, save, then start the server."]);
  // macOS and Windows: the same command; only the window's name differs.
  const windows = copyPathHelp(serveCommand(443, 41532), { windows: true });
  assert.equal(windows.command, help.command!.replace("8443", "443").replace("41600", "41532"));
  assert.equal(windows.keepOpen, "Keep the command window open while your devices connect. To stop, press Control-C.");
  // The plugin's tab: one sentence above the command, the same before and after an address is saved;
  // the address is saved with Save settings.
  assert.equal(serveCommandHelp(), "Run this in Terminal and keep the window open; Control-C stops access.");
  assert.equal(serveCommandHelp(true), "Run this in a command window and keep the window open; Control-C stops access.");
  assert.equal(CONNECTION_HELP.pasteAddress, "Paste the https://….ts.net address it prints, then click Save settings.");
  assert.doesNotMatch(allTexts().join("\n"), /Save address|Show command|Devices connect while/);
  const first = standalone;
  // No off command and no background mode anywhere in the help.
  assert.doesNotMatch(JSON.stringify(help) + JSON.stringify(first) + JSON.stringify(windows), /\boff\b|--bg/);
  const d3 = dialogs.d3();
  assert.deepEqual([d3.id, d3.type, d3.message, d3.detail, d3.buttons], ["D3", "info", "Also stop Tailscale forwarding?", "Press Control-C in the Terminal window running tailscale serve.", ["Done"]]);
  assert.equal(dialogs.d3("command window").detail, "Press Control-C in the command window running tailscale serve.");
});

test("the dialogs say what they do, with the buttons in order", () => {
  const expect = (spec: { id: string; type: string; message: string; buttons: string[] }, id: string, type: string, message: string, buttons: string[]) => {
    assert.deepEqual([spec.id, spec.type, spec.message, spec.buttons], [id, type, message, buttons]);
  };
  expect(dialogs.d1(), "D1", "warning", "Add a user with a password first.", ["Open Access settings", "Cancel"]);
  expect(dialogs.d2("same_network"), "D2", "question", "Turn off Public Network?", ["Turn off and continue", "Cancel"]);
  expect(dialogs.d2("tailscale"), "D2", "question", "Turn off Tailscale?", ["Turn off and continue", "Cancel"]);
  expect(dialogs.d4(), "D4", "warning", "Devices on this Wi-Fi connect without encryption.", ["Cancel", "Turn on"]);
  expect(dialogs.d6(), "D6", "warning", "Use this server without encryption?", ["Cancel", "Use without encryption"]);
  expect(dialogs.d11(41532), "D11", "warning", "Port 41532 is used by another app.", ["Open General settings", "Close"]);
  expect(dialogs.useSavedAddress(`https://${DNS}`, "Settings, Tailscale"), "UseSavedAddress", "question", "Use the saved Tailscale address?", ["Cancel", "Change address", "Use this address"]);
  assert.equal(DIALOG_TITLE, "Media Preview Server");
});

test("HTTPS address errors", () => {
  assert.equal(httpsAddressError("", true), "Enter the HTTPS address from Tailscale.");
  assert.equal(httpsAddressError("", false), null);
  assert.equal(httpsAddressError("http://studio-mac.tail1234.ts.net", true), "Use the address that starts with https://.");
  assert.equal(httpsAddressError("https://studio-mac.tail1234.ts.net/viewer", true), "Enter only the address, ending in .ts.net, with nothing after it.");
  assert.equal(httpsAddressError("https://100.64.0.1", true), "Use the name address that ends in .ts.net, not the numbers.");
  assert.equal(httpsAddressError(`https://${DNS}`, true), null);
  assert.equal(httpsAddressError(`https://${DNS}:8443/`, true), null);
});

test("a port the server refuses (out of range, 0 or a leading zero) is a field error and gives no command; the default and a valid port give one", () => {
  const PORT_ERROR = "The port must be a number from 1 to 65535, without leading zeros.";
  for (const port of ["65536", "99999", "0", "0443"]) {
    assert.equal(httpsAddressError(`https://${DNS}:${port}`, true), PORT_ERROR, port);
    assert.equal(httpsAddressError(`https://${DNS}:${port}`, false), PORT_ERROR, port);
    assert.equal(servePortOf(`https://${DNS}:${port}`), null, port);
    assert.equal(serveCommand(servePortOf(`https://${DNS}:${port}`), 41532), null, port);
  }
  assert.equal(httpsAddressError(`https://${DNS}:65535`, true), null);
  assert.equal(serveCommand(servePortOf(`https://${DNS}:65535`), 41532), "tailscale serve --https=65535 --set-path=/ http://127.0.0.1:41532");
  assert.equal(serveCommand(servePortOf(`https://${DNS}`), 41532), "tailscale serve --https=443 --set-path=/ http://127.0.0.1:41532");
});

test("no keyboard hints and no middle-dot separators in any text the panel shows", () => {
  for (const text of allTexts()) {
    assert.doesNotMatch(text, /⌘|Ctrl\+|Cmd\+/, text);
    assert.doesNotMatch(text, /[·•・]/, text);
  }
});
