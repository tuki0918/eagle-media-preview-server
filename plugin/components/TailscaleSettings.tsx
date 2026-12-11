import { useState, type ReactNode } from "react";
import { ADMIN_DNS_URL, alsoForwardedLines, CONNECTION_HELP, copyPathHelp, forwardingLine, httpsAddressError, HTTPS_OFF_LINE, REMOTE_ACCESS_GUIDE_URL, serveCommand, statusLine, withCli, type ForwardingButton, type LineText } from "../remoteAccess";
import type { View } from "../service/tailscaleForwarding.cjs";
import { LockIcon } from "./Icons";
import { ToggleSwitch } from "./ServerStatusPanel";

const NOTHING_FORWARDED = new Set(["off", "null_config"]);
const lineColors = { normal: "text-[#3a3f47]", warning: "text-[#8a5a00]", error: "text-[#b42318]" } as const;
const buttonClassName = "h-7 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[11.5px] font-medium text-[#171717] hover:bg-[#f4f4f6] disabled:cursor-not-allowed disabled:opacity-45";
const linkClassName = "border-0 bg-transparent p-0 text-[11px] font-medium text-[#1463e8] underline underline-offset-2";
const sectionClassName = "grid min-w-0 gap-1.5 border-t border-[#efeff1] py-2.5";
const smallTextClassName = "text-[11px] leading-snug text-[#5f6670]";

/**
 * The forwarding line both places show (Settings, Tailscale and Server Status), or null when it is
 * hidden. With nothing forwarded the line only offers Turn on: hidden while Tailscale mode is off
 * (Jelly S6b-2 N2) and while HTTPS Certificates are off (N4). Every mapping, including one to
 * another port with Change… (D8), shows in every mode (decision 9; Hammer S6b-3 2).
 */
export function shownForwardingLine(view: View | null, { port, endpointOrigin, tailscaleOn, copyPath }: { port: number; endpointOrigin: string | null; tailscaleOn: boolean; copyPath: boolean }): LineText | null {
  if (copyPath || !view?.available) return null;
  if (NOTHING_FORWARDED.has(view.forwarding.code) && (!tailscaleOn || !view.httpsReady)) return null;
  return forwardingLine(view, port, endpointOrigin);
}

/** "Also forwarded" lines as both places show them: with Tailscale mode off, only those with Turn off. */
export function shownAlsoForwarded(view: View | null, { port, tailscaleOn, copyPath }: { port: number; tailscaleOn: boolean; copyPath: boolean }) {
  const also = alsoForwardedLines(view, port);
  return copyPath ? [] : tailscaleOn ? also : also.filter((entry) => entry.button);
}

// Forwarding the user must act on (S6d 1): on while stopped, another app on the port, another port.
const MUST_ACT = new Set(["on_stopped", "on_listener", "other_port"]);
// Settings the plugin can't turn off or confirm off: a warning once the server is stopped.
const NOT_CONFIRMED_OFF = new Set(["funnel", "services", "unknown_keys", "foreground", "other_settings"]);
// Of those, the known conflicts with this server's address: a warning while it runs too (review s6d-1
// finding 6). A Terminal forwarding or other settings may be what serves it while it runs.
const CONFLICTS = new Set(["funnel", "services", "unknown_keys"]);

/**
 * Server Status's one warning line (S6d 1), or null in every normal state. It is shown only when the
 * user must act: forwarding on while the server is stopped, another app on the forwarded port, a
 * forwarding to another port, Funnel, Services or Serve settings the plugin can't read, other
 * settings the plugin can't confirm off while stopped (also the copy path's warning while stopped),
 * an Also forwarded mapping. Its buttons are in Settings, Tailscale, and it says so.
 */
export function statusForwardingLine(view: View | null, { port, endpointOrigin, tailscaleOn, copyPath, running }: { port: number; endpointOrigin: string | null; tailscaleOn: boolean; copyPath: boolean; running: boolean }): { text: string; style: LineText["style"] } | null {
  const where = (text: string) => /Settings, Tailscale/.test(text) ? text : `${text} See Settings, Tailscale.`;
  if (copyPath) return tailscaleOn && !running ? { text: forwardingLine(null, port).text, style: "warning" } : null;
  const code = view?.available ? view.forwarding.code : null;
  const shown = shownForwardingLine(view, { port, endpointOrigin, tailscaleOn, copyPath });
  const main = shown && code && (MUST_ACT.has(code) || CONFLICTS.has(code) || (!running && NOT_CONFIRMED_OFF.has(code))) ? shown : null;
  const also = shownAlsoForwarded(view, { port, tailscaleOn, copyPath });
  if (!main && !also.length) return null;
  const sentence = (text: string) => /[.?!]$/.test(text) ? text : `${text}.`;
  const mainText = main ? main.text.replace("Use the commands below.", "Use the commands in Settings, Tailscale.") : null;
  const text = [mainText, ...also.map((entry) => entry.text)].filter((part): part is string => Boolean(part)).map(sentence).join(" ");
  return { text: where(text), style: main?.style === "error" ? "error" : "warning" };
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
 * Settings → Tailscale (S6c 1): the mode switch and status line, the HTTPS address, the HTTPS
 * Certificates step, the forwarding line with its buttons, the copy-path command, Device addresses
 * and one Guide link. The forwarding buttons and the copy path's address stay usable while the
 * server runs; nothing here writes Tailscale settings except a forwarding button's own click.
 */
export function TailscaleTab({ view, port, servePort, endpointOrigin, busy, copyPath, showCommands, firstRun, tailscaleOn, windows = false, mode, showAddress, problem = null, check = null, checkNote = null, address, deviceAddresses, onButton, onCopyCommand, onOpenLink }: {
  view: View | null;
  port: number;
  servePort: number;
  /** The address the Endpoint shows: a mapping there is named by its port only. */
  endpointOrigin: string | null;
  /** Disables the forwarding buttons (a command or a click in flight), not the settings lock. */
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
  /** Check connection (§8.2), here since S6d 1. */
  check?: { disabled: boolean; onClick: () => void } | null;
  checkNote?: { text: string; isError: boolean } | null;
  address: AddressField;
  deviceAddresses: { checked: boolean; disabled: boolean; onChange: (checked: boolean) => void };
  onButton: (button: ForwardingButton) => void;
  onCopyCommand: (command: string) => void;
  onOpenLink: (url: string) => void;
}) {
  const status = statusLine(view);
  const notConnected = Boolean(view && !view.available && view.reason === "not_connected");
  const line = shownForwardingLine(view, { port, endpointOrigin, tailscaleOn, copyPath });
  const shownAlso = shownAlsoForwarded(view, { port, tailscaleOn, copyPath });
  // From the service when it loaded; otherwise built here from the same ports (§7.4).
  const appStoreCli = view && !view.available && view.reason === "app_store" ? view.commands.appStoreCli : null;
  const serve = view ? view.commands.serve : serveCommand(servePort, port);
  const command = serve ? withCli(serve, appStoreCli) : null;
  const commandsShown = showCommands || Boolean(line?.commands);
  // The first run on the copy path: the command, then the field, then what to do with it (as the
  // standalone panel, Jelly S6b-3 1).
  const fieldInBlock = copyPath && commandsShown && firstRun;
  const field = showAddress ? <AddressInput address={address} copyPath={copyPath} tailscaleOn={tailscaleOn} help={!fieldInBlock && !notConnected} /> : null;
  return (
    <div className="grid min-w-0" data-testid="tailscaleTab">
      <div className="grid grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-x-3 py-2.5">
        <span className="grid h-7 w-7 place-items-center rounded-lg bg-[#f4f4f6] text-[#565c66] [&_svg]:h-3.5 [&_svg]:w-3.5" aria-hidden="true"><LockIcon /></span>
        <span className="min-w-0">
          <strong className="block text-[12.5px] font-semibold text-[#171717]">Tailscale</strong>
          <small className="mt-0.5 block text-[11px] leading-tight text-[#7a808a]">Encrypted access from your devices.</small>
        </span>
        <ToggleSwitch checked={mode.checked} disabled={mode.disabled} label="Tailscale" onChange={mode.onChange} />
        <span className={`col-span-2 col-start-2 mt-1.5 text-[11.5px] ${notConnected ? "text-[#8a5a00]" : "text-[#5f6670]"}`} role={notConnected ? "status" : undefined} data-testid="tailscaleStatus">{status}</span>
      </div>
      {problem ? <span className={`${sectionClassName} text-[11.5px] text-[#8a5a00]`} role="status" data-testid="tailscaleProblem">{problem}</span> : null}
      {fieldInBlock ? null : field}
      {view?.available && !view.httpsReady ? (
        <div className={`${sectionClassName} flex flex-wrap items-center`} data-testid="httpsOff">
          <span className="text-[11.5px] text-[#8a5a00]">{HTTPS_OFF_LINE}</span>
          <button className={`${buttonClassName} justify-self-start`} type="button" onClick={() => onOpenLink(ADMIN_DNS_URL)}>Open admin console</button>
        </div>
      ) : null}
      {line || shownAlso.length ? (
        <div className={sectionClassName} data-testid="forwardingLine" data-style={line?.style}>
          {line ? <span className={`break-words text-[11.5px] ${lineColors[line.style]}`}>{line.text}</span> : null}
          {line?.buttons.length ? (
            <div className="flex flex-wrap gap-2">
              {line.buttons.map((button) => <button key={button.label} className={buttonClassName} type="button" disabled={busy} onClick={() => onButton(button)}>{button.label}</button>)}
            </div>
          ) : null}
          {shownAlso.map((entry) => (
            <div key={entry.text} className="flex flex-wrap items-center gap-2" data-testid="alsoForwarded">
              <span className="break-words text-[11.5px] text-[#3a3f47]">{entry.text}</span>
              {entry.button ? <button className={buttonClassName} type="button" disabled={busy} onClick={() => onButton(entry.button!)}>{entry.button.label}</button> : null}
            </div>
          ))}
        </div>
      ) : null}
      {check || checkNote ? (
        <div className={`${sectionClassName} flex flex-wrap items-center`}>
          {check ? <button className={`${buttonClassName} justify-self-start`} type="button" disabled={check.disabled} onClick={check.onClick}>Check connection</button> : null}
          {checkNote ? <span className={`text-[11.5px] leading-snug ${checkNote.isError ? "text-[#b42318]" : "text-[#16803a]"}`} role="status" data-testid="checkResult">{checkNote.text}</span> : null}
        </div>
      ) : null}
      {copyPath && tailscaleOn ? (
        // The panel can't see Tailscale, so it can't show whether a forwarding outlives the server.
        <span className={`${sectionClassName} break-words text-[11.5px] text-[#3a3f47]`} data-testid="forwardingLine" data-style="normal">{forwardingLine(null, port).text}</span>
      ) : null}
      {commandsShown ? (
        <div className={sectionClassName}>
          <CopyCommandsBlock command={command} firstRun={firstRun} collapsed={copyPath && tailscaleOn} windows={windows} guide={false} afterCommand={fieldInBlock ? field : null} onCopy={onCopyCommand} />
        </div>
      ) : null}
      <div className={sectionClassName}>
        <span className="text-[12px] font-medium text-[#171717]">Device addresses</span>
        <label className="inline-flex items-center gap-2 text-[12px] text-[#171717] has-[:disabled]:opacity-60">
          <input type="checkbox" aria-label="Show each device's own address in Activity" disabled={deviceAddresses.disabled} checked={deviceAddresses.checked} onChange={(event) => deviceAddresses.onChange(event.currentTarget.checked)} />
          Show each device's own address in Activity
        </label>
        <small className="text-[10.5px] leading-snug text-[#7a808a]">{CONNECTION_HELP.deviceAddresses}</small>
      </div>
      <div className="border-t border-[#efeff1] pt-2.5">
        <button className={linkClassName} type="button" onClick={() => onOpenLink(REMOTE_ACCESS_GUIDE_URL)}>Guide</button>
      </div>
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
