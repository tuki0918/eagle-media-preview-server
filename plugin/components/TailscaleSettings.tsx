import { useState, type ReactNode } from "react";
import { CONNECTION_HELP, copyPathHelp, forwardingReminder, httpsAddressError, REMOTE_ACCESS_GUIDE_URL, serveCommand } from "../remoteAccess";
import { LockIcon } from "./Icons";
import { ToggleSwitch } from "./ServerStatusPanel";

const buttonClassName = "h-7 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[11.5px] font-medium text-[#171717] hover:bg-[#f4f4f6] disabled:cursor-not-allowed disabled:opacity-45";
const linkClassName = "border-0 bg-transparent p-0 text-[11px] font-medium text-[#1463e8] underline underline-offset-2 disabled:cursor-not-allowed disabled:opacity-45";
const sectionClassName = "grid min-w-0 gap-1.5 border-t border-[#efeff1] py-2.5";
const smallTextClassName = "text-[11px] leading-snug text-[#5f6670]";

export interface AddressField {
  value: string;
  saved: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
}

/**
 * Settings → Tailscale: one header row with the switch and the Guide link, then the HTTPS address
 * and the command the user runs. The plugin never reads or changes Tailscale: with Tailscale on and
 * no address yet, the command comes first, then the field for the address it prints; once saved,
 * the field and one reminder with Show command. Turned off, a saved address stays in the field and
 * is used again when Tailscale is turned on.
 */
export function TailscaleTab({ port, servePort, firstRun, tailscaleOn, windows = false, mode, problem = null, address, onCopyCommand, onOpenLink }: {
  port: number;
  servePort: number | null;
  /** No address saved yet: start, run, then paste the address it prints. */
  firstRun: boolean;
  tailscaleOn: boolean;
  windows?: boolean;
  mode: { checked: boolean; disabled: boolean; onChange: (checked: boolean) => void };
  /** The running server doesn't serve the saved setting yet. */
  problem?: string | null;
  address: AddressField;
  onCopyCommand: (command: string) => void;
  onOpenLink: (url: string) => void;
}) {
  const command = serveCommand(servePort, port);
  const fieldInBlock = tailscaleOn && firstRun;
  const showField = tailscaleOn || !firstRun;
  const field = showField ? <AddressInput address={address} tailscaleOn={tailscaleOn} help={!fieldInBlock} /> : null;
  return (
    <div className="grid min-w-0" data-testid="tailscaleTab">
      <div className="grid grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-x-3 py-2.5">
        <span className="grid h-7 w-7 place-items-center rounded-lg bg-[#f4f4f6] text-[#565c66] [&_svg]:h-3.5 [&_svg]:w-3.5" aria-hidden="true"><LockIcon /></span>
        {/* One line: a subtitle that doesn't fit is dropped, not wrapped. It is the
            second item of a one-line wrapping box after an empty one, so it wraps out of view. It
            gives way first; only then the title ends in an ellipsis, so Guide stays. */}
        <span className="flex min-w-0 items-center gap-2 whitespace-nowrap">
          <strong className="min-w-0 truncate text-[12.5px] font-semibold leading-4 text-[#171717]">HTTPS over Tailscale</strong>
          <span className="flex h-4 min-w-0 shrink-[1000] flex-wrap overflow-hidden" data-testid="tailscaleSubtitle">
            <span className="h-4 w-0" aria-hidden="true" />
            <small className="text-[11px] leading-4 text-[#7a808a]">Access from your other devices.</small>
          </span>
          <button className={`${linkClassName} shrink-0 leading-4`} type="button" onClick={() => onOpenLink(REMOTE_ACCESS_GUIDE_URL)}>Guide</button>
        </span>
        <ToggleSwitch checked={mode.checked} disabled={mode.disabled} label="Tailscale" onChange={mode.onChange} />
      </div>
      {problem ? <span className={`${sectionClassName} text-[11.5px] text-[#8a5a00]`} role="status" data-testid="tailscaleProblem">{problem}</span> : null}
      {fieldInBlock ? null : field}
      {tailscaleOn ? (
        <div className={sectionClassName}>
          <CopyCommandsBlock command={command} firstRun={firstRun} collapsed windows={windows} guide={false} afterCommand={fieldInBlock ? field : null} onCopy={onCopyCommand} />
        </div>
      ) : null}
    </div>
  );
}

/** Settings → Tailscale → HTTPS address. Saved here, also while the server runs. */
function AddressInput({ address, tailscaleOn, help }: { address: AddressField; tailscaleOn: boolean; help: boolean }) {
  const { value, saved, disabled, onChange, onSave } = address;
  const error = httpsAddressError(value, tailscaleOn);
  const changed = value.trim() !== saved;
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
        {changed ? <button className={buttonClassName} type="button" disabled={disabled} onClick={onSave}>Save address</button> : null}
      </div>
      {error ? <span className="text-[11px] text-[#b42318]" role="status">{error}</span> : null}
      {help && !saved ? <span className="text-[11px] leading-snug text-[#7a808a]">{CONNECTION_HELP.httpsAddressCopy}</span> : null}
    </div>
  );
}

/** The setup command from the real ports, with the short help; the rest is in the guide. */
export function CopyCommandsBlock({ command, firstRun, collapsed = false, standalone = false, windows = false, guide = true, afterCommand = null, onCopy, onOpenGuide }: {
  command: string | null;
  firstRun: boolean;
  /** After setup the command is behind Show command. */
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
        <span className={text}>{forwardingReminder(windows)}</span>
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
