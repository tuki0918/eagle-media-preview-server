import { alsoForwardedLines, copyPathHelp, forwardingLine, statusLine, type ForwardingButton } from "../remoteAccess";
import type { View } from "../service/tailscaleForwarding.cjs";
import type { CopyCommands } from "../service/tailscaleForwarding.cjs";

const lineColors = { normal: "text-[#3a3f47]", warning: "text-[#8a5a00]", error: "text-[#b42318]" } as const;
const buttonClassName = "h-7 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[11.5px] font-medium text-[#171717] hover:bg-[#f4f4f6] disabled:cursor-not-allowed disabled:opacity-45";

/**
 * Under the Tailscale row and in Connection (design §7.1, §7.2): the status line, the forwarding
 * line with its buttons, "Also forwarded", and the copy commands where the panel can't write.
 */
export function TailscaleDetails({ view, port, servePort, busy, copyPath, showCommands, windows = false, onButton, onCopyCommand }: {
  view: View | null;
  port: number;
  servePort: number | null;
  busy: boolean;
  /** The copy path: no switch on this computer (§6 "copy"). */
  copyPath: boolean;
  /** The Setup command (copy path, Tailscale mode on; §6 step 3). */
  showCommands: boolean;
  windows?: boolean;
  onButton: (button: ForwardingButton) => void;
  onCopyCommand: (command: string) => void;
}) {
  const status = statusLine(view);
  const line = forwardingLine(view, port);
  const also = alsoForwardedLines(view, port);
  const commands: CopyCommands | null = view ? view.commands : null;
  return (
    <div className="grid min-w-0 gap-1.5" data-testid="tailscaleDetails">
      <span className="text-[11.5px] text-[#5f6670]" data-testid="tailscaleStatus">{status}</span>
      {!copyPath && view ? (
        <div className="grid gap-1" data-testid="forwardingLine" data-style={line.style}>
          <span className={`break-words text-[11.5px] ${lineColors[line.style]}`}>{line.text}</span>
          {line.buttons.length ? (
            <div className="flex flex-wrap gap-2">
              {line.buttons.map((button) => <button key={button.label} className={buttonClassName} type="button" disabled={busy} onClick={() => onButton(button)}>{button.label}</button>)}
            </div>
          ) : null}
          {also.map((entry) => (
            <div key={entry.text} className="flex flex-wrap items-center gap-2" data-testid="alsoForwarded">
              <span className="break-words text-[11.5px] text-[#3a3f47]">{entry.text}</span>
              {entry.button ? <button className={buttonClassName} type="button" disabled={busy} onClick={() => onButton(entry.button!)}>{entry.button.label}</button> : null}
            </div>
          ))}
        </div>
      ) : null}
      {(showCommands || (!copyPath && line.commands)) && commands ? <CopyCommandsBlock commands={commands} servePort={servePort} windows={windows} onCopy={onCopyCommand} /> : null}
    </div>
  );
}

/** §7.4: the setup command from the real ports, with its help, in this order. */
export function CopyCommandsBlock({ commands, servePort, windows = false, onCopy }: { commands: CopyCommands; servePort: number | null; windows?: boolean; onCopy: (command: string) => void }) {
  const help = copyPathHelp(commands, servePort, { windows });
  return (
    <div className="grid min-w-0 gap-1.5" data-testid="copyCommands">
      {help.command ? (
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
          <code className="block min-w-0 break-all rounded-lg bg-[#f4f4f6] px-2 py-1.5 text-[11px] text-[#171717]" data-testid="setupCommand">{help.command}</code>
          <button className={buttonClassName} type="button" onClick={() => onCopy(help.command!)}>Copy</button>
        </div>
      ) : null}
      {help.lines.map((text) => <span key={text} className="text-[11px] leading-snug text-[#5f6670]">{text}</span>)}
      <span className="text-[11px] leading-snug text-[#5f6670]">Check with <code>{commands.status}</code></span>
      {help.appStore ? <span className="text-[11px] leading-snug text-[#5f6670]">{help.appStore}</span> : null}
    </div>
  );
}
