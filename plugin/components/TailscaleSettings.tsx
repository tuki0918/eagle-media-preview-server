import { useEffect, useState, type ReactNode } from "react";
import { CONNECTION_HELP, copyPathHelp, httpsAddressError, REMOTE_ACCESS_GUIDE_URL, serveCommand, serveCommandHelp } from "../remoteAccess";
import { CheckIcon, CopyIcon, LockIcon } from "./Icons";
import { ToggleSwitch } from "./ServerStatusPanel";

const linkClassName = "border-0 bg-transparent p-0 text-[11px] font-medium text-[#1463e8] underline underline-offset-2 disabled:cursor-not-allowed disabled:opacity-45";
const sectionClassName = "grid min-w-0 gap-1.5 border-t border-[#efeff1] py-2.5";
const smallTextClassName = "text-[11px] leading-snug text-[#5f6670]";
// As the panel's other icon buttons (Add user, Remove user): 28px, a 14px icon, no border.
const iconButtonClassName = "grid h-7 w-7 shrink-0 place-items-center rounded-lg border-0 bg-transparent p-0 text-[#555c66] hover:bg-[#ececef] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent";
const COPIED_FEEDBACK_MS = 1500;

export interface AddressField {
  value: string;
  saved: string;
  disabled: boolean;
  onChange: (value: string) => void;
}

/** A copy action that reports failure with false; anything else counts as copied. */
type CopyAction = (command: string) => unknown;

/**
 * Settings → Tailscale: one header row with the switch and the Guide link, then the command the user
 * runs and the Tailscale URL it prints. The plugin never reads or changes Tailscale. The address is
 * saved with Save settings, like the other fields. Turned off, a saved address stays in the field
 * and is used again when Tailscale is turned on.
 */
export function TailscaleTab({ port, servePort, firstRun, tailscaleOn, windows = false, mode, problem = null, address, onCopyCommand, onOpenLink }: {
  port: number;
  servePort: number | null;
  /** No address saved yet: run the command, then paste the address it prints and save. */
  firstRun: boolean;
  tailscaleOn: boolean;
  windows?: boolean;
  mode: { checked: boolean; disabled: boolean; onChange: (checked: boolean) => void };
  /** The running server doesn't serve the saved setting yet. */
  problem?: string | null;
  address: AddressField;
  onCopyCommand: CopyAction;
  onOpenLink: (url: string) => void;
}) {
  const command = serveCommand(servePort, port);
  const showField = tailscaleOn || !firstRun;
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
      {/* What to do, then the command; the tab's Guide link has the rest. */}
      {tailscaleOn && command ? (
        <div className={sectionClassName} data-testid="copyCommands">
          <span className={smallTextClassName}>{serveCommandHelp(windows)}</span>
          <CommandLine command={command} onCopy={onCopyCommand} />
        </div>
      ) : null}
      {showField ? <AddressInput address={address} tailscaleOn={tailscaleOn} /> : null}
    </div>
  );
}

/** Settings → Tailscale → Tailscale URL. Saved with Save settings, while the server is stopped. */
function AddressInput({ address, tailscaleOn }: { address: AddressField; tailscaleOn: boolean }) {
  const { value, saved, disabled, onChange } = address;
  // An empty field shows only the paste instruction; Save settings says what is wrong with the rest.
  const error = httpsAddressError(value, false);
  return (
    <div className={sectionClassName} data-testid="httpsAddressSection">
      <label className="text-[12px] font-semibold text-[#171717]" htmlFor="externalUrlInput">Tailscale URL</label>
      <input
        id="externalUrlInput"
        className="h-8 min-w-0 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[12px] text-[#171717] outline-0 disabled:cursor-not-allowed disabled:bg-[#f4f5f7] disabled:text-[#8a8f99]"
        type="text"
        aria-label="Tailscale URL"
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        placeholder="https://studio-mac.tail1234.ts.net"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      {error ? <span className="text-[11px] text-[#b42318]" role="status">{error}</span> : null}
      {tailscaleOn && !saved ? <span className="text-[11px] leading-snug text-[#7a808a]">{CONNECTION_HELP.pasteAddress}</span> : null}
    </div>
  );
}

/** The command in a code block with the copy icon; the icon turns into a check for a moment once copied. */
export function CommandLine({ command, onCopy }: { command: string; onCopy: CopyAction }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  async function copy() {
    const result = await onCopy(command);
    if (result !== false) setCopied(true);
  }
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <code className="block min-w-0 flex-1 break-all rounded-lg bg-[#f4f4f6] px-2 py-1.5 text-[11px] leading-4 text-[#171717]" data-testid="setupCommand">{command}</code>
      <button className={iconButtonClassName} type="button" aria-label="Copy" title={copied ? "Copied" : "Copy"} data-copied={copied || undefined} onClick={() => void copy()}>
        {copied ? <CheckIcon className="h-[14px] w-[14px] text-[#178c35]" /> : <CopyIcon className="h-[14px] w-[14px]" />}
      </button>
    </div>
  );
}

/** The standalone panel's setup command from the real ports, with the short help; the rest is in the guide. */
export function CopyCommandsBlock({ command, firstRun, windows = false, afterCommand = null, onCopy, onOpenGuide }: {
  command: string | null;
  firstRun: boolean;
  windows?: boolean;
  /** Placed between the command and the lines after it (the address field: run, paste, save). */
  afterCommand?: ReactNode;
  onCopy: CopyAction;
  onOpenGuide?: () => void;
}) {
  const help = copyPathHelp(command, { windows, firstRun });
  const text = smallTextClassName;
  return (
    <div className="grid min-w-0 gap-1.5" data-testid="copyCommands">
      {help.intro ? <span className={text}>{help.intro}</span> : null}
      {help.command ? <CommandLine command={help.command} onCopy={onCopy} /> : null}
      {afterCommand}
      {help.keepOpen ? <span className={text}>{help.keepOpen}</span> : null}
      {help.paste ? <span className={text}>{help.paste}</span> : null}
      {onOpenGuide ? (
        <span className="flex flex-wrap gap-3">
          <button className={linkClassName} type="button" onClick={onOpenGuide}>Guide</button>
        </span>
      ) : null}
    </div>
  );
}
