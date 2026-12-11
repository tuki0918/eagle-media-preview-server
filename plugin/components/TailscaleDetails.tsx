import { useState, type ReactNode } from "react";
import { ADMIN_DNS_URL, alsoForwardedLines, copyPathHelp, forwardingLine, HTTPS_OFF_LINE, REMOTE_ACCESS_GUIDE_URL, serveCommand, statusLine, withCli, type ForwardingButton } from "../remoteAccess";
import type { View } from "../service/tailscaleForwarding.cjs";

const NOTHING_FORWARDED = new Set(["off", "null_config"]);
const lineColors = { normal: "text-[#3a3f47]", warning: "text-[#8a5a00]", error: "text-[#b42318]" } as const;
const buttonClassName = "h-7 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[11.5px] font-medium text-[#171717] hover:bg-[#f4f4f6] disabled:cursor-not-allowed disabled:opacity-45";
const linkClassName = "border-0 bg-transparent p-0 text-[11px] font-medium text-[#1463e8] underline underline-offset-2";

/**
 * Under the Tailscale row (design §7.1): the status line, the forwarding line with its buttons,
 * "Also forwarded", and the copy commands where the panel can't write.
 */
export function TailscaleDetails({ view, port, servePort, endpointOrigin, busy, copyPath, showCommands, firstRun, tailscaleOn, windows = false, onButton, onCopyCommand, onOpenConnection, onOpenLink }: {
  view: View | null;
  port: number;
  servePort: number;
  /** The address the Endpoint shows: a mapping there is named by its port only. */
  endpointOrigin: string | null;
  busy: boolean;
  /** The copy path: no switch on this computer (§6 "copy"). */
  copyPath: boolean;
  /** The Setup command (copy path, Tailscale on or being set up; §6 step 3). */
  showCommands: boolean;
  /** No address saved yet: start, run, then paste the address it prints. */
  firstRun: boolean;
  tailscaleOn: boolean;
  windows?: boolean;
  onButton: (button: ForwardingButton) => void;
  onCopyCommand: (command: string) => void;
  onOpenConnection: () => void;
  onOpenLink: (url: string) => void;
}) {
  const status = statusLine(view);
  const line = forwardingLine(view, port, endpointOrigin);
  const also = alsoForwardedLines(view, port);
  // From the service when it loaded; otherwise built here from the same ports (§7.4).
  const appStoreCli = view && !view.available && view.reason === "app_store" ? view.commands.appStoreCli : null;
  const serve = view ? view.commands.serve : serveCommand(servePort, port);
  const command = serve ? withCli(serve, appStoreCli) : null;
  // With nothing forwarded, the line only offers Turn on: hidden while Tailscale mode is off (Jelly
  // S6b-2 N2) and while HTTPS Certificates are off (N4). Every mapping, including one to another
  // port with Change… (D8), shows in every mode (decision 9; Hammer S6b-3 2).
  const nothingForwarded = Boolean(view?.available && NOTHING_FORWARDED.has(view.forwarding.code));
  const showMain = !copyPath && Boolean(view?.available) && !(nothingForwarded && (!tailscaleOn || !(view?.available && view.httpsReady)));
  const shownAlso = copyPath ? [] : tailscaleOn ? also : also.filter((entry) => entry.button);
  return (
    <div className="grid min-w-0 gap-1.5" data-testid="tailscaleDetails">
      <span className="text-[11.5px] text-[#5f6670]" data-testid="tailscaleStatus">{status}</span>
      {tailscaleOn && view?.available && !view.httpsReady ? (
        <div className="flex flex-wrap items-center gap-2" data-testid="httpsOff">
          <span className="text-[11.5px] text-[#8a5a00]">{HTTPS_OFF_LINE}</span>
          <button className={buttonClassName} type="button" onClick={() => onOpenLink(ADMIN_DNS_URL)}>Open admin console</button>
        </div>
      ) : null}
      {showMain || shownAlso.length ? (
        <div className="grid gap-1" data-testid="forwardingLine" data-style={line.style}>
          {showMain ? <span className={`break-words text-[11.5px] ${lineColors[line.style]}`}>{line.text}</span> : null}
          {showMain && line.buttons.length ? (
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
      {copyPath && tailscaleOn ? (
        // The panel can't see Tailscale, so it can't show whether a forwarding outlives the server.
        <span className="break-words text-[11.5px] text-[#3a3f47]" data-testid="forwardingLine" data-style={line.style}>{forwardingLine(null, port).text}</span>
      ) : null}
      {showCommands || (showMain && line.commands) ? (
        <CopyCommandsBlock command={command} firstRun={firstRun} collapsed={copyPath && tailscaleOn} windows={windows} onCopy={onCopyCommand} onOpenConnection={onOpenConnection} onOpenGuide={() => onOpenLink(REMOTE_ACCESS_GUIDE_URL)} />
      ) : null}
    </div>
  );
}

/** §7.4: the setup command from the real ports, with the short help; the rest is in the guide. */
export function CopyCommandsBlock({ command, firstRun, collapsed = false, standalone = false, windows = false, afterCommand = null, onCopy, onOpenConnection, onOpenGuide }: {
  command: string | null;
  firstRun: boolean;
  /** After setup the command is behind Show command (Jelly S6b-2 N5). */
  collapsed?: boolean;
  /** The standalone panel saves only while stopped: run, paste and save, then start. */
  standalone?: boolean;
  windows?: boolean;
  /** Placed between the command and the lines after it (the standalone address field: run, paste, save). */
  afterCommand?: ReactNode;
  onCopy: (command: string) => void;
  onOpenConnection?: () => void;
  onOpenGuide: () => void;
}) {
  const [shown, setShown] = useState(false);
  const help = copyPathHelp(command, { windows, firstRun, standalone });
  const text = "text-[11px] leading-snug text-[#5f6670]";
  if (collapsed && !firstRun && !shown) {
    return (
      <div className="flex flex-wrap items-center gap-2" data-testid="copyCommands">
        <span className={text}>{windows ? "Forwarding runs from a command window." : "Forwarding runs from a Terminal window."}</span>
        <button className={linkClassName} type="button" aria-expanded="false" onClick={() => setShown(true)}>Show command</button>
      </div>
    );
  }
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
      {help.paste ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className={text}>{help.paste}</span>
          {onOpenConnection ? <button className={buttonClassName} type="button" onClick={onOpenConnection}>Open Connection</button> : null}
        </div>
      ) : null}
      <span className="flex flex-wrap gap-3">
        {collapsed && !firstRun ? <button className={linkClassName} type="button" aria-expanded="true" onClick={() => setShown(false)}>Hide command</button> : null}
        <button className={linkClassName} type="button" onClick={onOpenGuide}>Guide</button>
      </span>
    </div>
  );
}
