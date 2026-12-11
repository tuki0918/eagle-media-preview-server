import type { ActResult, CheckOutcome, CopyCommands, CopyReason, ForwardingLine, Offer, View } from "./service/tailscaleForwarding.cjs";

// The words of design §6 and §7: the Tailscale row, the forwarding line, the dialogs D1–D15, the
// banners and the Endpoint captions. One place, so the panel, its tests and the guide say the same
// thing. Writing rules for this text are in the README ("Writing the panel's text").

export const DIALOG_TITLE = "Media Preview Server";

export type DialogType = "info" | "question" | "warning";

/** One Eagle message box: `actions[i]` names what `buttons[i]` does. */
export interface DialogSpec<A extends string = string> {
  id: string;
  type: DialogType;
  message: string;
  detail: string;
  buttons: string[];
  actions: A[];
}

function dialog<A extends string>(id: string, type: DialogType, message: string, detail: string, choices: Array<[string, A]>): DialogSpec<A> {
  return { id, type, message, detail, buttons: choices.map(([label]) => label), actions: choices.map(([, action]) => action) };
}

const STATUS_COMMAND = "tailscale serve status --json";

/** "port P neither at the top level nor under Foreground": the only check that the copy path stopped (§7.4). */
export function stoppedCheck(servePort: number) {
  return `check that ${STATUS_COMMAND} shows port ${servePort} neither at the top level nor under Foreground`;
}

export const dialogs = {
  d1: () => dialog("D1", "warning", "Add a user with a password first.", "Anyone who can open this address could see your library.", [["Open Access settings", "access"], ["Cancel", "cancel"]]),
  d2: (turnOff: "same_network" | "tailscale") => dialog("D2", "question",
    turnOff === "same_network" ? "Turn off Public Network?" : "Turn off Tailscale?",
    "Tailscale and Public Network can't be on together.", [["Turn off and continue", "continue"], ["Cancel", "cancel"]]),
  d3: (servePort: number, windowName = "Terminal window") => dialog("D3", "info", "Also stop Tailscale forwarding?",
    `Press Control-C in the ${windowName} running tailscale serve, then ${stoppedCheck(servePort)}. Closing the window also stops it, but you can't see the result.`, [["Done", "done"]]),
  d4: () => dialog("D4", "warning", "Devices on this Wi-Fi connect without encryption.", "Passwords and photos can be read by others on the network. For encryption, use Tailscale.", [["Cancel", "cancel"], ["Turn on", "turn_on"]]),
  d5: () => dialog("D5", "warning", "Sign out everyone?", "Every device signs in again within a few seconds. This includes the plugin and standalone servers that use this settings file.", [["Cancel", "cancel"], ["Sign out all", "sign_out"]]),
  d6: () => dialog("D6", "warning", "Use this server without encryption?", "It will run on this network over unencrypted HTTP. Bookmarks to the old https:// address stop working.", [["Cancel", "cancel"], ["Use without encryption", "http"]]),
  d7: (origin: string) => dialog("D7", "question", "Turn on Tailscale forwarding?",
    `Tailscale will send ${origin} to this server. It stays on, also when the server stops or Eagle quits, until you turn it off here.`,
    [["Cancel", "cancel"], ["Turn on", "turn_on"]]),
  d8: (origin: string, targetPort: number, port: number, canMove: boolean) => dialog("D8", "question", `Change the forwarding to port ${targetPort}?`,
    `Tailscale forwards ${origin} to port ${targetPort} on this Mac. The plugin can't tell whether you set this up for this server or for another app. If another app uses it, that app loses this address.`,
    [["Cancel", "cancel"], ["Turn off forwarding", "turn_off"], ...(canMove ? [[`Move forwarding to port ${port}`, "move"] as [string, "move"]] : [])]),
  // S6d: this Mac's address is on port 443, read from Tailscale; there is no other port to choose.
  d9: (servePort: number) => dialog("D9", "info", `Port ${servePort} is already used in Tailscale Serve.`,
    "Nothing was changed. Free the port in Tailscale, then try again.", [["Close", "close"]]),
  d11: (port: number, forwardingOn: boolean) => dialog("D11", "warning", `Port ${port} on this Mac is used by another app.`,
    forwardingOn
      ? "Choose another port in Connection. Tailscale forwards to this port, so devices allowed to reach this Mac can reach that app. Turn off forwarding?"
      : "Choose another port in Connection.",
    [...(forwardingOn ? [["Turn off forwarding", "turn_off"] as [string, "turn_off"]] : []), ["Open Connection", "connection"], ["Close", "close"]]),
  d12: (origin: string, port: number) => dialog("D12", "question", "Turn off Tailscale forwarding too?",
    `If you keep it, ${origin} keeps pointing at port ${port} on this Mac. The forwarding line keeps showing it.`, [["Turn off forwarding", "turn_off"], ["Keep", "keep"]]),
  d14: () => dialog("D14", "question", "Tailscale returned no Serve settings for this account.",
    "This happens when none are set up, and also when Tailscale couldn't read the settings it stored. The plugin can't tell which. If it's the second, turning on replaces those stored settings for this account, and they can't be brought back.",
    [["Cancel", "cancel"], ["Turn on", "turn_on"]]),
  d15Port: (origin: string, oldPort: number, newPort: number) => dialog("D15", "question", `Move Tailscale forwarding to port ${newPort} too?`,
    `${origin} forwards to port ${oldPort}, which this server used until now.`, [["Keep", "keep"], ["Move forwarding", "move"]]),
  d15Address: (oldOrigin: string) => dialog("D15", "question", "Turn off Tailscale forwarding at the old address?",
    `${oldOrigin} still forwards to this server.`, [["Keep", "keep"], ["Turn off forwarding", "turn_off"]]),
};

/** D10, or the refusal shown instead of a write (§7.5). Null: nothing to say, the line shows it. */
export function d10For(result: ActResult, port: number): DialogSpec<"try_again" | "close"> | null {
  const notChanged = "Tailscale settings weren't changed.";
  const unsure = "The plugin couldn't confirm Tailscale's settings.";
  const buttons: Array<[string, "try_again" | "close"]> = [["Try again", "try_again"], ["Close", "close"]];
  const make = (message: string, detail: string) => dialog("D10", "warning", message, detail, buttons);
  switch (result.kind) {
    case "done":
    case "stale":
      return null;
    case "not_changed":
      return make(notChanged, "Tailscale settings changed while the plugin was checking. Nothing was changed.");
    case "failed":
      return make(notChanged, "Tailscale refused the change. Nothing was changed.");
    case "refused":
      if (result.reason === "https_off") return make(notChanged, HTTPS_OFF_TEXT);
      if (result.reason === "port_in_use") return make(notChanged, `Something is listening on port ${port} on this Mac. Choose another port in Connection, or stop that app.`);
      if (result.reason === "port_unknown") return make(notChanged, `The plugin couldn't check whether port ${port} on this Mac is free. Nothing was changed.`);
      return make(notChanged, unavailableText(result.reason));
    case "no_answer":
      return make(unsure, "Tailscale didn't answer. The line shows what Tailscale reports now; the change may still be applied.");
    case "unknown_applied":
      return make(unsure, "The plugin doesn't know whether the change was applied. The line shows what Tailscale reports now.");
    case "unexpected_after":
      return make(unsure, `Tailscale's settings didn't look as expected afterwards. Check with ${STATUS_COMMAND}.`);
    case "account_changed":
      return make(unsure, `Tailscale's account changed during the change. Check ${STATUS_COMMAND} in each account.`);
    case "applied_unverified":
      return make(unsure, `Tailscale accepted the change, but the plugin couldn't read its settings back. Check with ${STATUS_COMMAND}.`);
  }
}

/** B1 (S7, the hold) and B2 (release N), §7.5. */
export const banners = {
  b1: {
    message: "This server used built-in HTTPS, which was removed. It won't start until you choose how devices connect.",
    detail: "Bookmarks, home-screen apps and sign-ins on your devices need to be set up again.",
  },
  b2: { message: "Built-in HTTPS will be removed in the next version." },
};

/** The status line under the Tailscale row when the panel can't read Tailscale (§6 step 1, §8.0). */
export function unavailableText(reason: CopyReason) {
  switch (reason) {
    case "not_installed": return "Tailscale isn't installed.";
    case "not_connected": return NOT_CONNECTED_LINE;
    case "app_store": return "Tailscale (App Store app) can't be changed from the plugin. Run the command below.";
    case "not_allowlisted": return "This Tailscale version hasn't been checked with the plugin yet. Use the commands below.";
    case "not_admin": return "Only an administrator account can change Tailscale settings. Use the commands below.";
    case "multiple_accounts": return "This Mac has more than one Tailscale account. Use the commands below.";
    case "account_changed": return "Tailscale's account changed. Check again.";
    case "not_macos": return "Tailscale can't be checked on this computer. Use the commands below.";
    case "unconfirmed":
    default: return "The plugin couldn't confirm Tailscale's settings. Use the commands below.";
  }
}

/** BackendState isn't Running: the app is installed, and the next step is in the app (S6c 5). */
export const NOT_CONNECTED_LINE = "Tailscale is installed but not connected. Open Tailscale and connect.";

/** The one line after Tailscale mode filled in the empty address from this Mac's name (S6c 4). */
/**
 * S6d: why Tailscale's name can't be used, with the next step. `started`: the running server started
 * without its Tailscale address, so the step ends with a restart.
 */
export function tailscaleProblemLine(reason: string, started: boolean) {
  const step = {
    not_connected: "Tailscale isn't connected. Open Tailscale and connect",
    https_off: "HTTPS Certificates are off in Tailscale. Turn them on in the admin console",
  }[reason] ?? "The plugin couldn't read Tailscale. Open Tailscale and check that it's running";
  return started ? `The server started without its Tailscale address. ${step}, then restart the server.` : `${step}.`;
}

/**
 * The running server answers on another Tailscale address than the saved one, or on none, or the
 * saved one was cleared (saved since it started, by another window or the CLI): the restart applies
 * it (review s6d-2 finding 2, s6d-3 finding 2).
 */
export const RESTART_FOR_ADDRESS = "The server is running with an earlier Tailscale setting. Restart the server to apply the saved one.";

/** Check connection while the server is stopped: nothing is sent (S6c 6). */
export const CHECK_STOPPED = "The server is stopped. Start it, then check.";

/** "Tailscale connected, this Mac is studio-mac.": the first label of this Mac's Tailscale name. */
export function statusLine(view: View | null) {
  if (!view) return "Tailscale can't be checked on this Mac.";
  if (!view.available) return unavailableText(view.reason);
  return `Tailscale connected, this Mac is ${view.identity.dnsName.split(".")[0]}.`;
}

/** §6 step 4': HTTPS Certificates are off for the tailnet; the fixed link, never Tailscale's own text. */
export const HTTPS_OFF_TEXT = "Turn on HTTPS Certificates in the Tailscale admin console first. Nothing was changed.";
export const HTTPS_OFF_LINE = "Turn on HTTPS Certificates in the Tailscale admin console.";
export const ADMIN_DNS_URL = "https://login.tailscale.com/admin/dns";
export const REMOTE_ACCESS_GUIDE_URL = "https://github.com/tuki0918/eagle-media-preview-server/blob/main/docs/remote-access.md";

/** The origin a line is about: this Mac's verified name, the identity the classification used. */
export function lineOrigin(view: Extract<View, { available: true }>, servePort: number) {
  return `https://${view.identity.dnsName}${servePort === 443 ? "" : `:${servePort}`}`;
}

/** The copy-path command built here, for when the panel can't load the forwarding service (§7.4). */
export function serveCommand(servePort: number, port: number) {
  return `tailscale serve --https=${servePort} --set-path=/ http://127.0.0.1:${port}`;
}

/** The App Store app has no tailscale on the PATH: the same command with the app's own executable, quoted. */
export function withCli(command: string, cli: string | null) {
  return cli ? command.replace(/^tailscale /, `"${cli}" `) : command;
}

export type ForwardingButton = { label: string; kind: "turn_on" | "turn_off" | "change"; offer: Offer; d14?: boolean };

export interface LineText {
  text: string;
  style: "normal" | "warning" | "error";
  buttons: ForwardingButton[];
  /** Show the copy commands with the line (§7.1: Funnel, Services, unknown keys, other settings). */
  commands: boolean;
}

/**
 * The §7.1 forwarding line for one view, in every state. `endpointOrigin`: the address the Endpoint
 * shows; a mapping at that address is shown by its port only, any other by its own origin.
 */
export function forwardingLine(view: View | null, port: number, endpointOrigin: string | null = null): LineText {
  if (!view || !view.available) {
    return { text: `Stopping the server doesn't turn off Tailscale forwarding. Check with ${STATUS_COMMAND}.`, style: "normal", buttons: [], commands: true };
  }
  const line: ForwardingLine = view.forwarding;
  const origin = lineOrigin(view, line.servePort);
  const where = origin === endpointOrigin ? "" : `${origin} `;
  const P = line.servePort;
  const n = line.targetPort;
  const offer = (action: Offer["action"]) => line.offers.find((entry) => entry.action === action);
  const button = (label: string, kind: ForwardingButton["kind"], found: Offer | undefined, d14 = false): ForwardingButton[] => found ? [{ label, kind, offer: found, ...(d14 ? { d14 } : {}) }] : [];
  const turnOff = button("Turn off forwarding", "turn_off", offer("turn_off"));
  switch (line.code) {
    case "off":
      return { text: "Forwarding: off", style: "normal", buttons: button("Turn on forwarding", "turn_on", offer("turn_on")), commands: false };
    case "on":
      return { text: `Forwarding: on, ${where}to port ${n}`, style: "normal", buttons: turnOff, commands: false };
    case "on_stopped":
      return { text: "Forwarding is still on. Turn it off if you won't use the server for a while.", style: "normal", buttons: turnOff, commands: false };
    case "on_listener":
      return { text: `Something is listening on port ${n}, and Tailscale is set to forward to it.`, style: "error", buttons: turnOff, commands: false };
    case "other_port":
      return {
        text: `Tailscale forwards ${origin} to port ${n} on this Mac. This server uses port ${port}. This forwarding may belong to another app.`,
        style: "warning",
        buttons: line.offers.length ? [{ label: "Change…", kind: "change", offer: line.offers[0] }] : [],
        commands: false,
      };
    case "null_config":
      return { text: "Tailscale returned no Serve settings.", style: "normal", buttons: button("Turn on forwarding", "turn_on", offer("turn_on"), true), commands: false };
    case "funnel":
      return { text: `Port ${P} has Funnel settings in Tailscale. Use the commands below.`, style: "normal", buttons: [], commands: true };
    case "services":
      return { text: "Tailscale Services are set up on this Mac. Use the commands below.", style: "normal", buttons: [], commands: true };
    case "unknown_keys":
      return { text: "The plugin couldn't confirm Tailscale's settings. Use the commands below.", style: "normal", buttons: [], commands: true };
    case "foreground":
      return { text: `Tailscale forwards port ${P} from a Terminal window running tailscale serve (not set by the plugin). Press Control-C in that Terminal window.`, style: "normal", buttons: [], commands: false };
    case "other_settings":
    default:
      return { text: `Port ${P} has other Tailscale settings. The plugin doesn't change them. Check with ${STATUS_COMMAND}.`, style: "normal", buttons: [], commands: true };
  }
}

/** "Also forwarded" lines (§7.1). */
export function alsoForwardedLines(view: View | null, port: number) {
  if (!view?.available) return [];
  return view.alsoForwarded.map((entry) => ({
    text: `Also forwarded: ${entry.origin} to port ${port}`,
    button: entry.offer ? { label: "Turn off forwarding", kind: "turn_off" as const, offer: entry.offer } : null,
  }));
}

export const CONNECTION_HELP = {
  port: (defaultPort: number) => `The port on this computer. Default: ${defaultPort}.`,
  httpsAddressCopy: "Paste the https://….ts.net address that tailscale serve printed.",
  pasteAddress: "Paste the https://….ts.net address it prints above, then click Save address.",
  pasteAddressStandalone: "Paste the https://….ts.net address it prints above, save, then start the server.",
  forwarding: "Tailscale forwards your address to this server's port. It stays on when the server stops, until you turn it off.",
  hostname: "For devices on this Wi-Fi without Tailscale, such as studio-mac.local. Not used for Tailscale.",
  deviceAddresses: "Only for Tailscale. When off, Tailscale devices appear as this computer and can't be blocked one by one.",
  signOutAll: "Every device signs in again.",
};

/**
 * §7.4: the copy path, from the real ports. Before an address is saved (`firstRun`) the order is:
 * start, run the command, paste the address it prints. The standalone panel saves settings only
 * while the server is stopped, so there the order is: run the command, paste and save, then start
 * (the command doesn't need the server running). The rest of the details are in the guide.
 */
export function copyPathHelp(command: string | null, { windows = false, firstRun = false, standalone = false }: { windows?: boolean; firstRun?: boolean; standalone?: boolean } = {}) {
  const where = windows ? "a command window" : "Terminal";
  const windowName = windows ? "command window" : "Terminal window";
  const intro = standalone ? `Run this in ${where} and keep the window open:` : `Start the server, then run this in ${where} and keep the window open:`;
  return {
    intro: firstRun ? intro : null,
    command,
    keepOpen: firstRun ? null : `Keep the ${windowName} open while your devices connect. To stop, press Control-C.`,
    paste: firstRun ? (standalone ? CONNECTION_HELP.pasteAddressStandalone : CONNECTION_HELP.pasteAddress) : null,
  };
}

/** §7.3: the HTTPS address field's errors. */
export function httpsAddressError(value: string, tailscaleOn: boolean): string | null {
  const trimmed = value.trim();
  if (!trimmed) return tailscaleOn ? "Enter the HTTPS address from Tailscale." : null;
  if (/^http:\/\//i.test(trimmed)) return "Use the address that starts with https://.";
  const rest = trimmed.replace(/^https:\/\//i, "");
  if (/[/?#]/.test(rest.replace(/\/$/, ""))) return "Enter only the address, ending in .ts.net, with nothing after it.";
  const host = rest.replace(/\/$/, "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return "Use the name address that ends in .ts.net, not the numbers.";
  return null;
}

export type Route = "tailscale" | "lan" | "local" | "https";

/** §7.6: the Endpoint field, route line and QR caption. */
export function endpointState({ state, route, url, externalOrigin, blocked }: { state: "running" | "stopped" | "error"; route: Route; url: string; externalOrigin: string; blocked: string | null }) {
  // S6d: no Tailscale route line in Server Status; the Tailscale tab says what isn't working.
  const routeLine = { tailscale: "", lan: "Public network, not encrypted", local: "This computer only", https: "Built-in HTTPS" }[route];
  if (blocked) return { value: "", muted: false, routeLine: blocked, caption: "", blocked: true };
  if (state !== "running") {
    if (route === "tailscale") return { value: externalOrigin, muted: true, routeLine, caption: "Available while running.", blocked: false };
    return { value: "", muted: false, routeLine: "", caption: "Available while running.", blocked: false };
  }
  const caption = { tailscale: "Open on a device with Tailscale turned on.", lan: "Open on a device on this Wi-Fi.", local: "Opens only on this computer.", https: "Scan to open on your phone." }[route];
  return { value: url, muted: false, routeLine, caption, blocked: false };
}

/**
 * Check connection when Tailscale offers no check for the running server (S6c 6): why, and only a
 * next step whose control is there (Hammer S6c 5). Nothing is sent; the panel has only read again.
 */
export function checkNotOfferedText(view: View | null, port: number) {
  if (!view || !view.available) return statusLine(view);
  if (!view.httpsReady) return HTTPS_OFF_LINE;
  if (!view.addressSet || !view.addressMatches) return "The HTTPS address doesn't name this Mac. Use this address in Settings, Tailscale.";
  const line = view.forwarding;
  const has = (action: Offer["action"]) => line.offers.some((offer) => offer.action === action);
  switch (line.code) {
    case "off":
    case "null_config":
      return has("turn_on") ? "Forwarding isn't on for this server. Turn on forwarding, then check." : "Forwarding isn't on for this server.";
    case "other_port":
      return line.offers.length ? `Tailscale forwards this address to port ${line.targetPort}, not to this server's port ${port}. Use Change…, then check.` : `Tailscale forwards this address to port ${line.targetPort}, not to this server's port ${port}.`;
    case "foreground":
      return "This address is forwarded from a Terminal window, which the plugin can't check.";
    case "on_listener":
      return `Something else is listening on port ${line.targetPort}. Turn off forwarding, or stop that app.`;
    case "funnel":
    case "services":
    case "unknown_keys":
    case "other_settings":
      return "Tailscale has other settings for this address, so the plugin can't check it. See Settings, Tailscale.";
    default:
      return checkCaption("not_offered");
  }
}

/** §7.6: the result of Check connection. */
export function checkCaption(outcome: CheckOutcome) {
  switch (outcome) {
    case "ok": return "This Mac reached this server at this address.";
    case "no_answer": return "No answer at this address. Check that forwarding is on and Tailscale is running on this Mac.";
    case "certificate": return "The address's certificate isn't ready yet. Try again in a minute.";
    case "another_server": return "Another server answered at this address. Turn off the other forwarding, or use another port.";
    case "address_mismatch": return "This address isn't the one saved in Settings, Tailscale. Use this address there.";
    case "not_offered":
    default: return "Tailscale's settings changed. The line shows what Tailscale reports now.";
  }
}

/** §7.5 start-blocked messages, with the button that fixes each. */
export type StartFix = "access" | "connection" | "tailscale" | "loopback" | "same_network_off";

export function startBlockedMessage(code: string, externalUrl = ""): { message: string; action: { label: string; kind: StartFix } | null } {
  switch (code) {
    case "remote_requires_password": return { message: "Add a user with a password to use Tailscale.", action: { label: "Open Access settings", kind: "access" } };
    case "remote_url_invalid": return { message: ["The HTTPS address isn't valid.", httpsAddressError(externalUrl, true)].filter(Boolean).join(" "), action: { label: "Open Tailscale settings", kind: "tailscale" } };
    case "remote_requires_loopback_bind": return { message: "Tailscale needs this server to listen only on this computer.", action: { label: "Fix automatically", kind: "loopback" } };
    case "remote_with_builtin_https": return { message: "Turn off built-in HTTPS to use Tailscale.", action: { label: "Open Connection", kind: "connection" } };
    case "remote_and_lan": return { message: "Tailscale and Public Network can't be on together.", action: { label: "Turn off Public Network", kind: "same_network_off" } };
    default: return { message: banners.b1.message, action: null };
  }
}

/** Every text a test checks for keyboard hints and separators. */
export function allTexts(): string[] {
  const texts: string[] = [];
  const add = (spec: DialogSpec) => texts.push(spec.message, spec.detail, ...spec.buttons);
  add(dialogs.d1()); add(dialogs.d2("same_network")); add(dialogs.d2("tailscale")); add(dialogs.d3(443)); add(dialogs.d4()); add(dialogs.d5()); add(dialogs.d6());
  add(dialogs.d7("https://a.ts.net")); add(dialogs.d8("https://a.ts.net", 3000, 41532, true)); add(dialogs.d9(443)); add(dialogs.d11(41532, true));
  add(dialogs.d12("https://a.ts.net", 41532)); add(dialogs.d14()); add(dialogs.d15Port("https://a.ts.net", 41532, 41600)); add(dialogs.d15Address("https://a.ts.net"));
  const help = copyPathHelp("tailscale serve", { firstRun: true });
  const standalone = copyPathHelp("tailscale serve", { firstRun: true, standalone: true });
  const later = copyPathHelp("tailscale serve");
  texts.push(NOT_CONNECTED_LINE, tailscaleProblemLine("not_connected", true), tailscaleProblemLine("https_off", false), tailscaleProblemLine("unconfirmed", true), RESTART_FOR_ADDRESS, CHECK_STOPPED, HTTPS_OFF_TEXT, HTTPS_OFF_LINE, help.intro!, help.paste!, standalone.intro!, later.keepOpen!);
  texts.push(banners.b1.message, banners.b1.detail, banners.b2.message, ...Object.values(CONNECTION_HELP).map((value) => typeof value === "function" ? value(41532) : value));
  return texts;
}
