import { CopyCommandsBlock } from "../components/TailscaleSettings";
import { httpsAddressError, REMOTE_ACCESS_GUIDE_URL, serveCommand } from "../remoteAccess";

/** P of an address: 443 without a port (§7.4). */
export function servePortOf(externalUrl: unknown) {
  const match = /^https:\/\/[^/:?#]+:(\d+)\/?$/i.exec(String(externalUrl || "").trim());
  return match ? Number(match[1]) : 443;
}

/**
 * Connection → Tailscale in the standalone panel (design §4.9, §7.4; owner decision 6: no Serve
 * switch here): the HTTPS address and the copy-path command from the real ports.
 */
export function StandaloneTailscaleSection({ value, saved, port, disabled, onChange, onCopy }: {
  value: string;
  saved: string;
  port: number;
  disabled: boolean;
  onChange: (value: string) => void;
  onCopy: (command: string) => void;
}) {
  const error = value.trim() ? httpsAddressError(value, true) : null;
  // The command first, then the field, then what to do with it: run, paste, save (Jelly S6b-3 1).
  // The block's own lines say where the address comes from, so the field has no help of its own.
  return (
    <div className="grid gap-1.5 border-b border-[#efeff1] py-2.5" data-testid="httpsAddressSection">
      <label className="text-[12px] font-semibold text-[#171717]" htmlFor="externalUrlInput">HTTPS address</label>
      <CopyCommandsBlock
        command={serveCommand(servePortOf(saved || value), port)}
        firstRun={!saved.trim()}
        standalone
        onCopy={onCopy}
        onOpenGuide={() => window.open(REMOTE_ACCESS_GUIDE_URL, "_blank", "noopener")}
        afterCommand={(
          <>
            <input
              id="externalUrlInput"
              className="h-8 min-w-0 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[12px] text-[#171717] outline-0 disabled:cursor-not-allowed disabled:bg-[#f4f5f7] disabled:text-[#8a8f99]"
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
            {error ? <span className="text-[11px] text-[#b42318]" role="status">{error}</span> : null}
          </>
        )}
      />
    </div>
  );
}
