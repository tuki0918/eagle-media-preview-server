import { useState, type ReactNode } from "react";
import { ADMIN_DNS_URL, CONNECTION_HELP, COPY_PATH_FORWARDING_LINE, copyPathHelp, forwardingLines, httpsAddressError, HTTPS_OFF_LINE, REMOTE_ACCESS_GUIDE_URL, serveCommand, statusLine, withCli, type ForwardingButton, type TabLine } from "../remoteAccess";
import type { View } from "../service/tailscaleForwarding.cjs";
import { LockIcon } from "./Icons";
import { ToggleSwitch } from "./ServerStatusPanel";

const lineColors = { normal: "text-[#3a3f47]", warning: "text-[#8a5a00]", error: "text-[#b42318]" } as const;
const buttonClassName = "h-7 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[11.5px] font-medium text-[#171717] hover:bg-[#f4f4f6] disabled:cursor-not-allowed disabled:opacity-45";
const linkClassName = "border-0 bg-transparent p-0 text-[11px] font-medium text-[#1463e8] underline underline-offset-2 disabled:cursor-not-allowed disabled:opacity-45";
const sectionClassName = "grid min-w-0 gap-1.5 border-t border-[#efeff1] py-2.5";
const smallTextClassName = "text-[11px] leading-snug text-[#5f6670]";

// Forwarding the user must act on (S6d 1): another app on the port, another port.
const MUST_ACT = new Set(["on_listener", "other_port"]);
// This server's forwarding, on while Tailscale mode is off: left on (S6e). With the mode on it is
// the ordinary state, also while the server is stopped, and only the tab says so (review s6e-1 finding 4).
const LEFT_ON = new Set(["on", "on_stopped"]);
// Settings the plugin can't turn off or confirm off: a warning once the server is stopped.
const NOT_CONFIRMED_OFF = new Set(["funnel", "services", "unknown_keys", "foreground", "other_settings"]);
// Of those, the known conflicts with this server's address: a warning while it runs too (review s6d-1
// finding 6). A Terminal forwarding or other settings may be what serves it while it runs.
const CONFLICTS = new Set(["funnel", "services", "unknown_keys"]);

/**
 * Server Status's one warning line (S6d 1), or null in every normal state, also after an ordinary
 * stop: the tab's lines the user must act on (another app on the forwarded port, a forwarding to
 * another port, Funnel, Services or Serve settings the plugin can't read, other settings it can't
 * confirm off while stopped, a forwarding left on with Tailscale off, an also forwarded address),
 * and the copy path's warning while stopped. Their links are in Settings, Tailscale, and it says so.
 */
export function statusForwardingLine(view: View | null, { port, tailscaleOn, copyPath, running }: { port: number; tailscaleOn: boolean; copyPath: boolean; running: boolean }): { text: string; style: TabLine["style"] } | null {
  if (copyPath) return tailscaleOn && !running ? { text: COPY_PATH_FORWARDING_LINE, style: "warning" } : null;
  const shown = forwardingLines(view, { port, tailscaleOn }).filter(({ code }) => code === "also" || MUST_ACT.has(code) || CONFLICTS.has(code)
    || (!running && NOT_CONFIRMED_OFF.has(code)) || (!tailscaleOn && LEFT_ON.has(code)));
  if (!shown.length) return null;
  const sentence = (text: string) => /[.?!]$/.test(text) ? text : `${text}.`;
  return { text: `${shown.map((line) => sentence(line.text)).join(" ")} See Settings, Tailscale.`, style: shown.some((line) => line.style === "error") ? "error" : "warning" };
}

export interface AddressField {
  value: string;
  saved: string;
  disabled: boolean;
  running: boolean;
  /** This Mac's verified name when the saved address differs: "Use this address". */
  suggestion: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onUseSuggestion: (origin: string) => void;
}

/**
 * Settings → Tailscale (S6e): one header row with the switch and the Guide link, the status line,
 * one line for the last failure, the HTTPS address where it can't be read from Tailscale, the HTTPS
 * Certificates step, one line per forwarding state the switch doesn't show, and the copy path's
 * command. On the verified path the switch creates and removes the forwarding (decision 19.3);
 * nothing else here writes Tailscale settings except a line's own link.
 */
export function TailscaleTab({ view, port, servePort, busy, copyPath, showCommands, firstRun, tailscaleOn, windows = false, mode, showAddress, problem = null, note = null, address, onLink, onCopyCommand, onOpenLink }: {
  view: View | null;
  port: number;
  servePort: number;
  /** Disables the links (a command or a click in flight), not the settings lock. */
  busy: boolean;
  /** The copy path: no switch on this computer (§6 "copy"). */
  copyPath: boolean;
  /** The Setup command (copy path, Tailscale on or being set up; §6 step 3). */
  showCommands: boolean;
  /** No address saved yet: start, run, then paste the address it prints. */
  firstRun: boolean;
  tailscaleOn: boolean;
  windows?: boolean;
  mode: { checked: boolean; disabled: boolean; onChange: (checked: boolean) => void };
  /** The HTTPS address field: only where the name can't be read from Tailscale, or a manual address (S6d 3). */
  showAddress: boolean;
  /** Why Tailscale's name isn't used, with the next step (S6d 3). */
  problem?: string | null;
  /** Why the last switch or link click didn't do what it asked, or the connection check's failure (S6e). */
  note?: string | null;
  address: AddressField;
  onLink: (button: ForwardingButton) => void;
  onCopyCommand: (command: string) => void;
  onOpenLink: (url: string) => void;
}) {
  const status = statusLine(view);
  const notConnected = Boolean(view && !view.available && view.reason === "not_connected");
  const lines = copyPath ? [] : forwardingLines(view, { port, tailscaleOn });
  // From the service when it loaded; otherwise built here from the same ports (§7.4).
  const appStoreCli = view && !view.available && view.reason === "app_store" ? view.commands.appStoreCli : null;
  const serve = view ? view.commands.serve : serveCommand(servePort, port);
  const command = serve ? withCli(serve, appStoreCli) : null;
  // The first run on the copy path: the command, then the field, then what to do with it (as the
  // standalone panel, Jelly S6b-3 1).
  const fieldInBlock = copyPath && showCommands && firstRun;
  const field = showAddress ? <AddressInput address={address} copyPath={copyPath} tailscaleOn={tailscaleOn} help={!fieldInBlock && !notConnected} /> : null;
  return (
    <div className="grid min-w-0" data-testid="tailscaleTab">
      <div className="grid grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-x-3 py-2.5">
        <span className="grid h-7 w-7 place-items-center rounded-lg bg-[#f4f4f6] text-[#565c66] [&_svg]:h-3.5 [&_svg]:w-3.5" aria-hidden="true"><LockIcon /></span>
        {/* One line: a subtitle that doesn't fit is dropped, not wrapped (decision 19.1). It is the
            second item of a one-line wrapping box after an empty one, so it wraps out of view. It
            gives way first; only then the title ends in an ellipsis, so Guide stays (S6f). */}
        <span className="flex min-w-0 items-center gap-2 whitespace-nowrap">
          <strong className="min-w-0 truncate text-[12.5px] font-semibold leading-4 text-[#171717]">HTTPS over Tailscale</strong>
          <span className="flex h-4 min-w-0 shrink-[1000] flex-wrap overflow-hidden" data-testid="tailscaleSubtitle">
            <span className="h-4 w-0" aria-hidden="true" />
            <small className="text-[11px] leading-4 text-[#7a808a]">Access from your other devices.</small>
          </span>
          <button className={`${linkClassName} shrink-0 leading-4`} type="button" onClick={() => onOpenLink(REMOTE_ACCESS_GUIDE_URL)}>Guide</button>
        </span>
        <ToggleSwitch checked={mode.checked} disabled={mode.disabled} label="Tailscale" onChange={mode.onChange} />
        <span className={`col-span-2 col-start-2 mt-1.5 text-[11.5px] ${notConnected ? "text-[#8a5a00]" : "text-[#5f6670]"}`} role={notConnected ? "status" : undefined} data-testid="tailscaleStatus">{status}</span>
        {note ? <span className="col-span-2 col-start-2 mt-1 break-words text-[11.5px] leading-snug text-[#b42318]" role="status" data-testid="tailscaleNote">{note}</span> : null}
      </div>
      {problem ? <span className={`${sectionClassName} text-[11.5px] text-[#8a5a00]`} role="status" data-testid="tailscaleProblem">{problem}</span> : null}
      {fieldInBlock ? null : field}
      {view?.available && !view.httpsReady ? (
        <div className={`${sectionClassName} flex flex-wrap items-center`} data-testid="httpsOff">
          <span className="text-[11.5px] text-[#8a5a00]">{HTTPS_OFF_LINE}</span>
          <button className={`${buttonClassName} justify-self-start`} type="button" onClick={() => onOpenLink(ADMIN_DNS_URL)}>Open admin console</button>
        </div>
      ) : null}
      {lines.length ? (
        <div className={sectionClassName}>
          {lines.map((line) => (
            <span key={`${line.code}|${line.text}`} className={`break-words text-[11.5px] leading-snug ${lineColors[line.style]}`} data-testid="forwardingLine" data-code={line.code} data-style={line.style}>
              {line.text}
              {line.link ? <>{" "}<button className={linkClassName} type="button" disabled={busy} onClick={() => onLink(line.link!)}>{line.link.label}</button></> : null}
            </span>
          ))}
        </div>
      ) : null}
      {copyPath && tailscaleOn ? (
        // The panel can't see Tailscale, so it can't show whether a forwarding outlives the server.
        <span className={`${sectionClassName} break-words text-[11.5px] text-[#3a3f47]`} data-testid="forwardingLine" data-style="normal">{COPY_PATH_FORWARDING_LINE}</span>
      ) : null}
      {showCommands ? (
        <div className={sectionClassName}>
          <CopyCommandsBlock command={command} firstRun={firstRun} collapsed={copyPath && tailscaleOn} windows={windows} guide={false} afterCommand={fieldInBlock ? field : null} onCopy={onCopyCommand} />
        </div>
      ) : null}
    </div>
  );
}

/** Settings → Tailscale → HTTPS address (§7.2, §7.3). */
function AddressInput({ address, copyPath, tailscaleOn, help }: { address: AddressField; copyPath: boolean; tailscaleOn: boolean; help: boolean }) {
  const { value, saved, disabled, running, suggestion, onChange, onSave, onUseSuggestion } = address;
  const error = httpsAddressError(value, tailscaleOn);
  // The copy path saves the printed address here, also while the server runs and the form is locked.
  const saveHere = copyPath && value.trim() !== saved;
  return (
    <div className={help ? sectionClassName : "grid min-w-0 gap-1.5"} data-testid="httpsAddressSection">
      <label className="text-[12px] font-semibold text-[#171717]" htmlFor="externalUrlInput">HTTPS address</label>
      <div className="flex min-w-0 gap-2">
        <input
          id="externalUrlInput"
          className="h-8 min-w-0 flex-1 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[12px] text-[#171717] outline-0 disabled:cursor-not-allowed disabled:bg-[#f4f5f7] disabled:text-[#8a8f99]"
          type="text"
          aria-label="HTTPS address"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          placeholder="https://studio-mac.tail1234.ts.net"
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
        {saveHere ? <button className={buttonClassName} type="button" disabled={disabled} onClick={onSave}>Save address</button> : null}
      </div>
      {error ? <span className="text-[11px] text-[#b42318]" role="status">{error}</span> : null}
      {suggestion ? (
        <span className="flex flex-wrap items-center gap-2 text-[11px] text-[#5f6670]">
          {suggestion}
          <button className={buttonClassName} type="button" disabled={disabled && !running} onClick={() => onUseSuggestion(suggestion)}>Use this address</button>
        </span>
      ) : null}
      {help ? <span className="text-[11px] leading-snug text-[#7a808a]">{copyPath ? CONNECTION_HELP.httpsAddressCopy : CONNECTION_HELP.forwarding}</span> : null}
    </div>
  );
}

/** §7.4: the setup command from the real ports, with the short help; the rest is in the guide. */
export function CopyCommandsBlock({ command, firstRun, collapsed = false, standalone = false, windows = false, guide = true, afterCommand = null, onCopy, onOpenGuide }: {
  command: string | null;
  firstRun: boolean;
  /** After setup the command is behind Show command (Jelly S6b-2 N5). */
  collapsed?: boolean;
  /** The standalone panel saves only while stopped: run, paste and save, then start. */
  standalone?: boolean;
  windows?: boolean;
  /** The block's own Guide link; the plugin's Tailscale tab has one for the whole tab. */
  guide?: boolean;
  /** Placed between the command and the lines after it (the address field: run, paste, save). */
  afterCommand?: ReactNode;
  onCopy: (command: string) => void;
  onOpenGuide?: () => void;
}) {
  const [shown, setShown] = useState(false);
  const help = copyPathHelp(command, { windows, firstRun, standalone });
  const text = smallTextClassName;
  if (collapsed && !firstRun && !shown) {
    return (
      <div className="flex flex-wrap items-center gap-2" data-testid="copyCommands">
        <span className={text}>{windows ? "Forwarding runs from a command window." : "Forwarding runs from a Terminal window."}</span>
        <button className={linkClassName} type="button" aria-expanded="false" onClick={() => setShown(true)}>Show command</button>
      </div>
    );
  }
  const hide = collapsed && !firstRun;
  return (
    <div className="grid min-w-0 gap-1.5" data-testid="copyCommands">
      {help.intro ? <span className={text}>{help.intro}</span> : null}
      {help.command ? (
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
          <code className="block min-w-0 break-all rounded-lg bg-[#f4f4f6] px-2 py-1.5 text-[11px] text-[#171717]" data-testid="setupCommand">{help.command}</code>
          <button className={buttonClassName} type="button" onClick={() => onCopy(help.command!)}>Copy</button>
        </div>
      ) : null}
      {afterCommand}
      {help.keepOpen ? <span className={text}>{help.keepOpen}</span> : null}
      {help.paste ? <span className={text}>{help.paste}</span> : null}
      {hide || (guide && onOpenGuide) ? (
        <span className="flex flex-wrap gap-3">
          {hide ? <button className={linkClassName} type="button" aria-expanded="true" onClick={() => setShown(false)}>Hide command</button> : null}
          {guide && onOpenGuide ? <button className={linkClassName} type="button" onClick={onOpenGuide}>Guide</button> : null}
        </span>
      ) : null}
    </div>
  );
}
