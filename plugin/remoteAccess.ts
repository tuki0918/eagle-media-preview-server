import type { ActResult, CheckOutcome, CopyCommands, CopyReason, ForwardingLine, Offer, View } from "./service/tailscaleForwarding.cjs";

// The panel's words: the Tailscale row, the forwarding line, the dialogs, the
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
  /** The action OK takes where the dialog falls back to a yes/no `window.confirm`. */
  ok: A;
}

function dialog<A extends string>(id: string, type: DialogType, message: string, detail: string, choices: Array<[string, A]>, ok: NoInfer<A>): DialogSpec<A> {
  return { id, type, message, detail, buttons: choices.map(([label]) => label), actions: choices.map(([, action]) => action), ok };
}

const STATUS_COMMAND = "tailscale serve status --json";

/** "port P neither at the top level nor under Foreground": the only check that the copy path stopped. */
export function stoppedCheck(servePort: number) {
  return `check that ${STATUS_COMMAND} shows port ${servePort} neither at the top level nor under Foreground`;
}

export const dialogs = {
  d1: () => dialog("D1", "warning", "Add a user with a password first.", "Anyone who can open this address could see your library.", [["Open Access settings", "access"], ["Cancel", "cancel"]], "access"),
  d2: (turnOff: "same_network" | "tailscale") => dialog("D2", "question",
    turnOff === "same_network" ? "Turn off Public Network?" : "Turn off Tailscale?",
    "Tailscale and Public Network can't be on together.", [["Turn off and continue", "continue"], ["Cancel", "cancel"]], "continue"),
  d3: (servePort: number, windowName = "Terminal window") => dialog("D3", "info", "Also stop Tailscale forwarding?",
    `Press Control-C in the ${windowName} running tailscale serve, then ${stoppedCheck(servePort)}. Closing the window also stops it, but you can't see the result.`, [["Done", "done"]], "done"),
  d4: () => dialog("D4", "warning", "Devices on this Wi-Fi connect without encryption.", "Passwords and photos can be read by others on the network. For encryption, use Tailscale.", [["Cancel", "cancel"], ["Turn on", "turn_on"]], "turn_on"),
  d6: () => dialog("D6", "warning", "Use this server without encryption?", "It will run on this network over unencrypted HTTP. Bookmarks to the old https:// address stop working.", [["Cancel", "cancel"], ["Use without encryption", "http"]], "http"),
  // The switch on: the one consent for creating the forwarding.
  d7: (origin: string) => dialog("D7", "question", "Turn on Tailscale?",
    `Tailscale will forward ${origin} to this server. The forwarding stays on when the server stops, until you turn Tailscale off here.`,
    [["Cancel", "cancel"], ["Turn on", "turn_on"]], "turn_on"),
  d8: (origin: string, targetPort: number, port: number, canMove: boolean) => dialog("D8", "question", `Change the forwarding to port ${targetPort}?`,
    `Tailscale forwards ${origin} to port ${targetPort}. This server uses port ${port}. If another app uses port ${targetPort}, that app loses this address.`,
    [["Cancel", "cancel"], ["Turn off forwarding", "turn_off"], ...(canMove ? [[`Move to port ${port}`, "move"] as [string, "move"]] : [])], "turn_off"),
  d11: (port: number, forwardingOn: boolean) => dialog("D11", "warning", `Port ${port} is used by another app.`,
    forwardingOn
      ? "Tailscale forwards to this port, so your devices can reach that app. Turn off forwarding, or choose another port in General."
      : "Choose another port in General.",
    [...(forwardingOn ? [["Turn off forwarding", "turn_off"] as [string, "turn_off"]] : []), ["Open General settings", "general"], ["Close", "close"]], forwardingOn ? "turn_off" : "general"),
  // The switch off: the forwarding is removed before Tailscale is turned off.
  d12: (origin: string) => dialog("D12", "question", "Turn off Tailscale?",
    `Tailscale will stop forwarding ${origin} to this server.`, [["Cancel", "cancel"], ["Turn off", "turn_off"]], "turn_off"),
  d14: () => dialog("D14", "question", "Tailscale has no Serve settings for this account.",
    "Either none are set up, or Tailscale couldn't read the ones it stored. If it's the second, turning on replaces them, and they can't be brought back.",
    [["Cancel", "cancel"], ["Turn on", "turn_on"]], "turn_on"),
  d15Port: (origin: string, oldPort: number, newPort: number) => dialog("D15", "question", `Move Tailscale forwarding to port ${newPort} too?`,
    `${origin} forwards to port ${oldPort}, the port this server used until now.`, [["Keep", "keep"], ["Move forwarding", "move"]], "move"),
  d15Address: (oldOrigin: string) => dialog("D15", "question", "Turn off Tailscale forwarding at the old address?",
    `${oldOrigin} still forwards to this server.`, [["Keep", "keep"], ["Turn off forwarding", "turn_off"]], "turn_off"),
  // Set up Tailscale on a server held for built-in HTTPS that already has a Tailscale address.
  // Change address only opens the tab where the address can be edited; the new address is saved
  // there, then chosen here again. `rereadsName`: the address is this Mac's name (the verified
  // plugin), which the ordinary Start reads again.
  useSavedAddress: (origin: string, changeIn: string | null, rereadsName = false) => dialog("UseSavedAddress", "question", "Use the saved Tailscale address?",
    `Built-in HTTPS turns off and ${origin} is saved. The server stays stopped until you start it.${rereadsName ? " When you start the server, the plugin reads this Mac's Tailscale name again." : ""}${changeIn ? ` To use another address, save it in ${changeIn}, then choose Set up Tailscale again.` : ""}`,
    [["Cancel", "cancel"], ...(changeIn ? [["Change address", "change"] as [string, "change"]] : []), ["Use this address", "use"]], "use"),
};

/** A write found Tailscale's settings changed since the read its click was made on. */
/** After a built-in HTTPS resolution: it only resolves, and the server is started as usual. */
export const LEGACY_RESOLVED = "Built-in HTTPS is off. Start the server to connect.";

export const CHANGED_MEANWHILE = "Tailscale's settings changed meanwhile. Nothing was changed.";

/**
 * The one line after a write that didn't do what the click asked, or
 * null when it did. The switch stays as it was; the line says why.
 */
export function actFailureText(result: ActResult, port: number): string | null {
  const notChanged = "Nothing was changed.";
  switch (result.kind) {
    case "done":
      return null;
    case "stale":
    case "not_changed":
      return CHANGED_MEANWHILE;
    case "failed":
      return `Tailscale refused the change. ${notChanged}`;
    case "refused":
      if (result.reason === "https_off") return HTTPS_OFF_TEXT;
      if (result.reason === "port_in_use") return `Another app is using port ${port}. Choose another port in General.`;
      if (result.reason === "port_unknown") return `The plugin couldn't check whether port ${port} is free. ${notChanged}`;
      return unavailableText(result.reason);
    case "no_answer":
      return "Tailscale didn't answer, so the plugin can't tell whether the change was applied.";
    case "unknown_applied":
      return "The plugin can't tell whether Tailscale applied the change.";
    case "unexpected_after":
      return `Tailscale's settings didn't look as expected afterwards. Check with ${STATUS_COMMAND}.`;
    case "account_changed":
      return `Tailscale's account changed during the change. Check ${STATUS_COMMAND} in each account.`;
    case "applied_unverified":
      return `Tailscale accepted the change, but the plugin couldn't read it back. Check with ${STATUS_COMMAND}.`;
  }
}

/** Turning on found port P already used in Tailscale Serve (the address is on 443). */
export function portTakenText(servePort: number) {
  return `Port ${servePort} is already used in Tailscale Serve. Nothing was changed.`;
}

/** The banner for a server held because it still uses the removed built-in HTTPS. */
export const banners = {
  b1: {
    message: "This server used built-in HTTPS, which was removed. It won't start until you choose how devices connect.",
    detail: "Bookmarks, home-screen apps and sign-ins on your devices need to be set up again.",
  },
};

/** The status line under the Tailscale row when the panel can't read Tailscale. */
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

/** BackendState isn't Running: the app is installed, and the next step is in the app. */
export const NOT_CONNECTED_LINE = "Tailscale is installed but not connected. Open Tailscale and connect.";

/** The one line after Tailscale mode filled in the empty address from this Mac's name. */
/**
 * Why Tailscale's name can't be used, with the next step. `started`: the running server started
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
 * it.
 */
export const RESTART_FOR_ADDRESS = "The server is running with an earlier Tailscale setting. Restart the server to apply the saved one.";

/** "Tailscale connected, this Mac is studio-mac.": the first label of this Mac's Tailscale name. */
export function statusLine(view: View | null) {
  if (!view) return "Tailscale can't be checked on this Mac.";
  if (!view.available) return unavailableText(view.reason);
  return `Tailscale connected, this Mac is ${view.identity.dnsName.split(".")[0]}.`;
}

/** HTTPS Certificates are off for the tailnet; the fixed link, never Tailscale's own text. */
export const HTTPS_OFF_TEXT = "Turn on HTTPS Certificates in the Tailscale admin console first. Nothing was changed.";
export const HTTPS_OFF_LINE = "Turn on HTTPS Certificates in the Tailscale admin console.";
export const ADMIN_DNS_URL = "https://login.tailscale.com/admin/dns";
export const REMOTE_ACCESS_GUIDE_URL = "https://github.com/tuki0918/eagle-media-preview-server/blob/main/docs/remote-access.md";

/** The origin a line is about: this Mac's verified name, the identity the classification used. */
export function lineOrigin(view: Extract<View, { available: true }>, servePort: number) {
  return `https://${view.identity.dnsName}${servePort === 443 ? "" : `:${servePort}`}`;
}

/** The copy-path command built here, for when the panel can't load the forwarding service. */
export function serveCommand(servePort: number, port: number) {
  return `tailscale serve --https=${servePort} --set-path=/ http://127.0.0.1:${port}`;
}

/** The App Store app has no tailscale on the PATH: the same command with the app's own executable, quoted. */
export function withCli(command: string, cli: string | null) {
  return cli ? command.replace(/^tailscale /, `"${cli}" `) : command;
}

export type ForwardingButton = { label: string; kind: "turn_on" | "turn_off" | "change"; offer: Offer };

/** "Also forwarded" or the main mapping's code. */
export type TabLineCode = ForwardingLine["code"] | "also";

/** One line in the Tailscale tab for a forwarding state the switch doesn't show. */
export interface TabLine {
  code: TabLineCode;
  text: string;
  style: "normal" | "warning" | "error";
  /** A small link, only where the state needs an action the switch doesn't take. */
  link: ForwardingButton | null;
}

/** The copy path can't read Tailscale, so it can't see whether a forwarding outlives the server. */
export const COPY_PATH_FORWARDING_LINE = `Stopping the server doesn't turn off Tailscale forwarding. Check with ${STATUS_COMMAND}.`;

/**
 * The tab's lines for one view on the verified path: nothing in the normal
 * states (the switch on with its forwarding, or off with none), one line for every other state.
 */
export function forwardingLines(view: View | null, { port, tailscaleOn }: { port: number; tailscaleOn: boolean }): TabLine[] {
  if (!view?.available) return [];
  const line: ForwardingLine = view.forwarding;
  const origin = lineOrigin(view, line.servePort);
  const n = line.targetPort;
  const offer = (action: Offer["action"]) => line.offers.find((entry) => entry.action === action);
  const link = (label: string, kind: ForwardingButton["kind"], found: Offer | undefined): ForwardingButton | null => found ? { label, kind, offer: found } : null;
  const turnOff = link("Turn off", "turn_off", offer("turn_off"));
  // The saved address is this Mac's name: its missing forwarding is this server's.
  const mine = tailscaleOn && view.addressSet && view.addressMatches;
  const main = ((): TabLine | null => {
    const make = (text: string, style: TabLine["style"] = "warning", found: ForwardingButton | null = null): TabLine => ({ code: line.code, text, style, link: found });
    switch (line.code) {
      case "off":
      case "null_config":
        return mine && view.httpsReady ? make("Tailscale doesn't forward this address to the server.", "warning", link("Turn on", "turn_on", offer("turn_on"))) : null;
      case "on":
        return tailscaleOn ? null : make(`Tailscale still forwards ${origin} to this server.`, "warning", turnOff);
      case "on_stopped":
        return tailscaleOn ? make("Forwarding stays on while the server is stopped. To remove it, turn Tailscale off.") : make(`Tailscale still forwards ${origin} to port ${n}.`, "warning", turnOff);
      case "on_listener":
        return make(`Another app is listening on port ${n}, and Tailscale forwards ${origin} to it.`, "error", turnOff);
      case "other_port":
        return make(`Tailscale forwards ${origin} to port ${n}, not to this server's port ${port}.`, "warning", line.offers.length ? { label: "Change…", kind: "change", offer: line.offers[0] } : null);
      case "funnel":
        return make(`${origin} has Funnel settings in Tailscale, which the plugin doesn't change.`);
      case "services":
        return make("Tailscale Services are set up on this Mac, which the plugin doesn't change.");
      case "unknown_keys":
        return make("The plugin couldn't read Tailscale's Serve settings, so it doesn't change them.");
      case "foreground":
        return make(`A Terminal window running tailscale serve forwards ${origin}. To stop it, press Control-C there.`, "normal");
      case "other_settings":
      default:
        return make(`Port ${line.servePort} has other Tailscale settings, which the plugin doesn't change.`);
    }
  })();
  const also = view.alsoForwarded.map((entry): TabLine => ({
    code: "also",
    text: `Tailscale also forwards ${entry.origin} to this server.`,
    style: "warning",
    link: entry.offer ? { label: "Turn off", kind: "turn_off", offer: entry.offer } : null,
  }));
  return [...(main ? [main] : []), ...also];
}

export const CONNECTION_HELP = {
  port: (defaultPort: number) => `The port on this computer. Default: ${defaultPort}.`,
  httpsAddressCopy: "Paste the https://….ts.net address that tailscale serve printed.",
  pasteAddress: "Paste the https://….ts.net address it prints above, then click Save address.",
  pasteAddressStandalone: "Paste the https://….ts.net address it prints above, save, then start the server.",
  forwarding: "Tailscale forwards your address to this server's port. It stays on when the server stops, until you turn it off.",
  hostname: "For devices on this Wi-Fi without Tailscale, such as studio-mac.local. Not used for Tailscale.",
};

/**
 * The copy path, from the real ports. Before an address is saved (`firstRun`) the order is:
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

/** the HTTPS address field's errors. */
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

export type Route = "tailscale" | "lan" | "local";

/** the Endpoint field, route line and QR caption. */
export function endpointState({ state, route, url, externalOrigin, blocked }: { state: "running" | "stopped" | "error"; route: Route; url: string; externalOrigin: string; blocked: string | null }) {
  // No Tailscale route line in Server Status; the Tailscale tab says what isn't working.
  const routeLine = { tailscale: "", lan: "Public network, not encrypted", local: "This computer only" }[route];
  if (blocked) return { value: "", muted: false, routeLine: blocked, caption: "", blocked: true };
  if (state !== "running") {
    if (route === "tailscale") return { value: externalOrigin, muted: true, routeLine, caption: "Available while running.", blocked: false };
    return { value: "", muted: false, routeLine: "", caption: "Available while running.", blocked: false };
  }
  const caption = { tailscale: "Open on a device with Tailscale turned on.", lan: "Open on a device on this Wi-Fi.", local: "Opens only on this computer." }[route];
  return { value: url, muted: false, routeLine, caption, blocked: false };
}

/**
 * The automatic connection check's line: only a failure shows, with its next
 * step. Null when the check passed or there was nothing to check.
 */
export function checkFailureText(outcome: CheckOutcome): string | null {
  const failed = "Connection check failed:";
  switch (outcome) {
    case "ok":
    case "not_offered":
      return null;
    case "no_answer": return `${failed} no answer at this address. Check that Tailscale is running on this Mac.`;
    case "certificate": return `${failed} the address's certificate isn't ready yet. Restart the server in a minute to check again.`;
    case "another_server": return `${failed} another server answered at this address.`;
    case "address_mismatch":
    default: return `${failed} the server answered for another address. Restart the server.`;
  }
}

/** start-blocked messages, with the button that fixes each. */
export type StartFix = "access" | "general" | "tailscale" | "loopback" | "same_network_off" | "legacy_https";

export function startBlockedMessage(code: string, externalUrl = ""): { message: string; action: { label: string; kind: StartFix } | null } {
  switch (code) {
    case "remote_requires_password": return { message: "Add a user with a password to use Tailscale.", action: { label: "Open Access settings", kind: "access" } };
    case "remote_url_invalid": return { message: ["The HTTPS address isn't valid.", httpsAddressError(externalUrl, true)].filter(Boolean).join(" "), action: { label: "Open Tailscale settings", kind: "tailscale" } };
    case "remote_requires_loopback_bind": return { message: "Tailscale needs this server to listen only on this computer.", action: { label: "Fix automatically", kind: "loopback" } };
    case "remote_and_lan": return { message: "Tailscale and Public Network can't be on together.", action: { label: "Turn off Public Network", kind: "same_network_off" } };
    // Held for built-in HTTPS: brings the banner's choices back after it was closed.
    case "legacy_https_unresolved":
    case "legacy_https_invalid": return { message: banners.b1.message, action: { label: "Show options", kind: "legacy_https" } };
    default: return { message: banners.b1.message, action: null };
  }
}

/** Every text a test checks for keyboard hints and separators. */
export function allTexts(): string[] {
  const texts: string[] = [];
  const add = (spec: DialogSpec) => texts.push(spec.message, spec.detail, ...spec.buttons);
  add(dialogs.d1()); add(dialogs.d2("same_network")); add(dialogs.d2("tailscale")); add(dialogs.d3(443)); add(dialogs.d4()); add(dialogs.d6());
  add(dialogs.d7("https://a.ts.net")); add(dialogs.d8("https://a.ts.net", 3000, 41532, true)); add(dialogs.d11(41532, true));
  add(dialogs.d12("https://a.ts.net")); add(dialogs.d14()); add(dialogs.d15Port("https://a.ts.net", 41532, 41600)); add(dialogs.d15Address("https://a.ts.net")); add(dialogs.useSavedAddress("https://a.ts.net", "Settings, Tailscale")); add(dialogs.useSavedAddress("https://a.ts.net", null, true));
  const help = copyPathHelp("tailscale serve", { firstRun: true });
  const standalone = copyPathHelp("tailscale serve", { firstRun: true, standalone: true });
  const later = copyPathHelp("tailscale serve");
  texts.push(NOT_CONNECTED_LINE, tailscaleProblemLine("not_connected", true), tailscaleProblemLine("https_off", false), tailscaleProblemLine("unconfirmed", true), RESTART_FOR_ADDRESS, HTTPS_OFF_TEXT, COPY_PATH_FORWARDING_LINE, portTakenText(443), HTTPS_OFF_LINE, help.intro!, help.paste!, standalone.intro!, later.keepOpen!);
  for (const outcome of ["no_answer", "certificate", "another_server", "address_mismatch"] as const) texts.push(checkFailureText(outcome)!);
  for (const kind of ["stale", "failed", "no_answer", "unknown_applied", "unexpected_after", "account_changed", "applied_unverified"] as const) texts.push(actFailureText({ kind } as ActResult, 41532)!);
  for (const reason of ["https_off", "port_in_use", "port_unknown"] as const) texts.push(actFailureText({ kind: "refused", reason } as ActResult, 41532)!);
  texts.push(banners.b1.message, banners.b1.detail, LEGACY_RESOLVED, ...Object.values(CONNECTION_HELP).map((value) => typeof value === "function" ? value(41532) : value));
  return texts;
}
