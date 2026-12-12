// The panel's words: the Tailscale tab, the dialogs, the banners and the Endpoint captions. One
// place, so the panel, its tests and the guide say the same thing. Writing rules for this text are in the README ("Writing the panel's text").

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

export const dialogs = {
  d1: () => dialog("D1", "warning", "Add a user with a password first.", "Anyone who can open this address could see your library.", [["Open Access settings", "access"], ["Cancel", "cancel"]], "access"),
  d2: (turnOff: "same_network" | "tailscale") => dialog("D2", "question",
    turnOff === "same_network" ? "Turn off Public Network?" : "Turn off Tailscale?",
    "Tailscale and Public Network can't be on together.", [["Turn off and continue", "continue"], ["Cancel", "cancel"]], "continue"),
  d3: (windowName = "Terminal window") => dialog("D3", "info", "Also stop Tailscale forwarding?",
    `Press Control-C in the ${windowName} running tailscale serve.`, [["Done", "done"]], "done"),
  d4: () => dialog("D4", "warning", "Devices on this Wi-Fi connect without encryption.", "Passwords and photos can be read by others on the network. For encryption, use Tailscale.", [["Cancel", "cancel"], ["Turn on", "turn_on"]], "turn_on"),
  d6: () => dialog("D6", "warning", "Use this server without encryption?", "It will run on this network over unencrypted HTTP. Bookmarks to the old https:// address stop working.", [["Cancel", "cancel"], ["Use without encryption", "http"]], "http"),
  d11: (port: number) => dialog("D11", "warning", `Port ${port} is used by another app.`, "Choose another port in General.",
    [["Open General settings", "general"], ["Close", "close"]], "general"),
  // Set up Tailscale on a server held for built-in HTTPS that already has a Tailscale address.
  // Change address only opens the tab where the address can be edited; the new address is saved
  // there, then chosen here again.
  useSavedAddress: (origin: string, changeIn: string | null) => dialog("UseSavedAddress", "question", "Use the saved Tailscale address?",
    `Built-in HTTPS turns off and ${origin} is saved. The server stays stopped until you start it.${changeIn ? ` To use another address, save it in ${changeIn}, then choose Set up Tailscale again.` : ""}`,
    [["Cancel", "cancel"], ...(changeIn ? [["Change address", "change"] as [string, "change"]] : []), ["Use this address", "use"]], "use"),
};

/** After a built-in HTTPS resolution: it only resolves, and the server is started as usual. */
export const LEGACY_RESOLVED = "Built-in HTTPS is off. Start the server to connect.";

/** The banner for a server held because it still uses the removed built-in HTTPS. */
export const banners = {
  b1: {
    message: "This server used built-in HTTPS, which was removed. It won't start until you choose how devices connect.",
    detail: "Bookmarks, home-screen apps and sign-ins on your devices need to be set up again.",
  },
};

/**
 * The running server answers on another Tailscale address than the saved one, or on none, or the
 * saved one was cleared (saved since it started, by another window or the CLI): the restart applies
 * it.
 */
export const RESTART_FOR_ADDRESS = "The server is running with an earlier Tailscale setting. Restart the server to apply the saved one.";

export const REMOTE_ACCESS_GUIDE_URL = "https://github.com/tuki0918/eagle-media-preview-server/blob/main/docs/remote-access.md";

/**
 * The forwarding command the user runs, from the real ports (as externalUrl.cts serveCommandFor).
 * In the foreground: it runs while its window is open, and Control-C stops it.
 */
export function serveCommand(servePort: number | null, port: number) {
  return servePort === null ? null : `tailscale serve --https=${servePort} --set-path=/ http://127.0.0.1:${port}`;
}

const PORT_ERROR = "The port must be a number from 1 to 65535, without leading zeros.";

/** The port of an address as typed; undefined without one. As externalUrl.cts, which refuses the rest. */
function typedPort(externalUrl: unknown) {
  const authority = /^https:\/\/([^/?#]*)\/?$/i.exec(String(externalUrl || "").trim())?.[1] ?? "";
  return /^[^\[]*:([^:]*)$/.exec(authority)?.[1];
}

function validPort(port: string) {
  return /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535;
}

/** P of an address: 443 without a port, null for a port the server refuses (no command then). */
export function servePortOf(externalUrl: unknown) {
  const port = typedPort(externalUrl);
  if (port === undefined) return 443;
  return validPort(port) ? Number(port) : null;
}

/** The one reminder in the tab once an address is saved: the panel can't see the forwarding. */
export function forwardingReminder(windows = false) {
  return `Devices connect while tailscale serve runs in ${windows ? "a command window" : "a Terminal window"}.`;
}

export const CONNECTION_HELP = {
  port: (defaultPort: number) => `The port on this computer. Default: ${defaultPort}.`,
  httpsAddressCopy: "Paste the https://….ts.net address that tailscale serve printed.",
  pasteAddress: "Paste the https://….ts.net address it prints above, then click Save address.",
  pasteAddressStandalone: "Paste the https://….ts.net address it prints above, save, then start the server.",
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
  const port = typedPort(trimmed);
  if (port !== undefined && !validPort(port)) return PORT_ERROR;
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
  add(dialogs.d1()); add(dialogs.d2("same_network")); add(dialogs.d2("tailscale")); add(dialogs.d3()); add(dialogs.d3("command window")); add(dialogs.d4()); add(dialogs.d6());
  add(dialogs.d11(41532)); add(dialogs.useSavedAddress("https://a.ts.net", "Settings, Tailscale")); add(dialogs.useSavedAddress("https://a.ts.net", null));
  const help = copyPathHelp("tailscale serve", { firstRun: true });
  const standalone = copyPathHelp("tailscale serve", { firstRun: true, standalone: true });
  const later = copyPathHelp("tailscale serve");
  texts.push(RESTART_FOR_ADDRESS, forwardingReminder(), forwardingReminder(true), help.intro!, help.paste!, standalone.intro!, later.keepOpen!);
  texts.push(banners.b1.message, banners.b1.detail, LEGACY_RESOLVED, ...Object.values(CONNECTION_HELP).map((value) => typeof value === "function" ? value(41532) : value));
  return texts;
}
