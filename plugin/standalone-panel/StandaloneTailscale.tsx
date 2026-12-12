import { CopyCommandsBlock } from "../components/TailscaleSettings";
import { ToggleSwitch } from "../components/ServerStatusPanel";
import { httpsAddressError, REMOTE_ACCESS_GUIDE_URL, serveCommand, servePortOf } from "../remoteAccess";

export { servePortOf };

/**
 * General → Tailscale in the standalone panel: the switch, the Tailscale URL and the command the user
 * runs, from the real ports. Off keeps a saved address in the field, and on uses it again. The
 * panel never runs the command.
 */
export function StandaloneTailscaleSection({ value, saved, port, disabled, switchDisabled = disabled, enabled = true, onEnabledChange, onChange, onCopy }: {
  value: string;
  saved: string;
  port: number;
  disabled: boolean;
  /** The switch saves on its own, so it can differ from the field. */
  switchDisabled?: boolean;
  /** Tailscale on in the form. */
  enabled?: boolean;
  onEnabledChange?: (checked: boolean) => void;
  onChange: (value: string) => void;
  /** Resolves to false when the copy failed, so the copy icon shows no Copied. */
  onCopy: (command: string) => unknown;
}) {
  const error = value.trim() ? httpsAddressError(value, true) : null;
  const input = (
    <>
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
    </>
  );
  // The command first, then the field, then what to do with it: run, paste, save.
  // The block's own lines say where the address comes from, so the field has no help of its own.
  return (
    <div className="grid gap-1.5 border-b border-[#efeff1] py-2.5" data-testid="httpsAddressSection">
      <div className="flex items-center justify-between gap-3">
        <label className="text-[12px] font-semibold text-[#171717]" htmlFor="externalUrlInput">Tailscale URL</label>
        {onEnabledChange ? <ToggleSwitch checked={enabled} disabled={switchDisabled} label="Tailscale" onChange={onEnabledChange} /> : null}
      </div>
      {enabled ? (
        <CopyCommandsBlock
          command={serveCommand(servePortOf(saved || value), port)}
          firstRun={!saved.trim()}
          onCopy={onCopy}
          onOpenGuide={() => window.open(REMOTE_ACCESS_GUIDE_URL, "_blank", "noopener")}
          afterCommand={input}
        />
      ) : input}
    </div>
  );
}
