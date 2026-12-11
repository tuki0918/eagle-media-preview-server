import type { ReactNode } from "react";
import type { ServerState, SortIndexStatus } from "../types";
import { CheckIcon, CopyIcon, EmptyQrIcon, GlobeIcon, KeyIcon, LockIcon, PowerIcon, ServerIcon, ShieldIcon } from "./Icons";

/** The Endpoint field, its route line and the QR caption for one state (design §7.6). */
export interface EndpointView {
  value: string;
  /** The saved address shown grey while the server is stopped. */
  muted: boolean;
  routeLine: string;
  caption: string;
  blocked: boolean;
}

interface ServerStatusPanelProps {
  authEnabled: boolean;
  formDisabled: boolean;
  httpsEnabled: boolean;
  publicNetwork: boolean;
  powerDisabled?: boolean;
  qrSrc: string;
  serverState: ServerState;
  settings?: {
    autoStart?: boolean;
  };
  /** The Advanced Sort index; undefined hides the row (sort off or server stopped). */
  sortIndex?: SortIndexStatus | null;
  sortIndexDetails?: ReactNode;
  statusLabel: string;
  /** A start/stop/restart is in flight; the badge shows its label instead of the settled state. */
  statusPending?: boolean;
  url: string;
  urlCopied?: boolean;
  settingsLocked?: boolean;
  onAutoStartChange?: (checked: boolean) => void;
  autoStartDescription?: string;
  onCopyAccessUrl: () => void;
  onHttpsDocsOpen?: () => void;
  onHttpsEnabledChange?: (checked: boolean) => void;
  onOpenEndpointUrl: () => void;
  onPasswordProtectionChange?: (checked: boolean) => void;
  onPublicNetworkChange?: (checked: boolean) => void;
  onServerPowerChange: (checked: boolean) => void;
  /** Design §7.6. Without it, the Endpoint shows `url` as before (the standalone panel). */
  endpoint?: EndpointView;
  /** Check connection where §8.2 allows it, otherwise Open in browser (§7.1). */
  endpointAction?: { label: string; disabled?: boolean; onClick: () => void } | null;
  /** The last Check connection result. */
  endpointNote?: { text: string; isError: boolean } | null;
  /** Tailscale mode is on: Same network says it isn't needed. The switch is in Settings, Tailscale. */
  tailscaleOn?: boolean;
  /**
   * The forwarding line with its one action button (S6c 2), so forwarding can be turned on or off
   * here, also while the server runs. Null hides it (the copy path, or nothing to say).
   */
  forwarding?: { text: string; style: "normal" | "warning" | "error"; button: { label: string; disabled: boolean; onClick: () => void } | null } | null;
  /** B1 or B2 (§7.5), above everything else. */
  banner?: ReactNode;
  /** The Built-in HTTPS row, only while it is on, has saved paths or is held (Jelly S6b 5). */
  showBuiltInHttps?: boolean;
  /** The QR is shown faded: the address doesn't open yet (forwarding isn't on). */
  qrMuted?: boolean;
}

export function ServerStatusPanel({
  authEnabled,
  formDisabled,
  httpsEnabled,
  publicNetwork,
  powerDisabled = false,
  qrSrc,
  serverState,
  settings = {},
  sortIndex,
  sortIndexDetails,
  statusLabel,
  statusPending = false,
  url,
  urlCopied = false,
  settingsLocked = false,
  onAutoStartChange,
  autoStartDescription = "Start server automatically when app launches.",
  onCopyAccessUrl,
  onHttpsDocsOpen,
  onHttpsEnabledChange,
  onOpenEndpointUrl,
  onPasswordProtectionChange,
  onPublicNetworkChange,
  onServerPowerChange,
  endpoint,
  endpointAction,
  endpointNote,
  tailscaleOn = false,
  forwarding = null,
  banner,
  showBuiltInHttps = true,
  qrMuted = false,
}: ServerStatusPanelProps) {
  const running = serverState === "running";
  const fieldValue = endpoint ? endpoint.value : url;
  const caption = endpoint ? endpoint.caption : qrSrc ? "Scan to open on your phone." : "Available while running.";
  return (
    <section className="rounded-2xl border border-[#e6e6e9] bg-white p-4 shadow-[0_1px_2px_rgba(16,24,40,0.04)]">
      {banner}
      <div className="flex items-start justify-between gap-3">
        <div className="grid min-w-0 gap-2">
          <SectionHeading icon={<ServerIcon />}>Server Status</SectionHeading>
          {running ? <p className="m-0 text-[11.5px] leading-snug text-[#7a7f88]">The viewer is available at the endpoint below.</p> : null}
        </div>
        <div className="inline-flex shrink-0 items-center gap-2.5">
          <StatusBadge state={serverState} label={statusLabel} pending={statusPending} />
          <PowerSwitch checked={running} disabled={formDisabled || powerDisabled} onChange={onServerPowerChange} />
        </div>
      </div>

      <div className="mt-4 grid grid-cols-[minmax(0,1fr)_136px] items-start gap-4 max-[520px]:grid-cols-1">
        <div className="grid min-w-0 gap-3">
          <div className="grid gap-1.5">
            <label className={fieldLabelClassName} htmlFor="accessUrl">Endpoint URL</label>
            <div className="grid grid-cols-[minmax(0,1fr)_40px] items-center gap-2">
              <textarea id="accessUrl" className={`min-h-10 min-w-0 cursor-pointer resize-none break-all rounded-xl border border-transparent bg-[#f4f4f6] px-3 py-2.5 text-[13px] font-medium leading-tight outline-0 transition-colors [field-sizing:content] hover:bg-[#ececef] ${endpoint?.muted ? "text-[#9a9ea6]" : "text-[#171717]"}`} rows={1} readOnly value={fieldValue} title={fieldValue && running ? "Open in browser" : undefined} onClick={running || !endpoint ? onOpenEndpointUrl : undefined} />
              <button className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-[#e6e6e9] bg-white p-0 text-[#3a3f47] transition-colors hover:bg-[#f4f4f6] disabled:cursor-not-allowed disabled:opacity-45" type="button" aria-label="Copy endpoint URL" title={urlCopied ? "Copied" : "Copy endpoint URL"} disabled={formDisabled || !fieldValue} onClick={onCopyAccessUrl}>
                {urlCopied ? <CheckIcon className="h-[18px] w-[18px] text-[#178c35]" /> : <CopyIcon className="h-5 w-5" />}
              </button>
            </div>
            {endpoint && (endpoint.routeLine || endpointAction) ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="routeLine">
                {endpoint.routeLine ? <span className={`text-[11.5px] font-medium ${endpoint.blocked ? "text-[#b42318]" : "text-[#3a3f47]"}`} role={endpoint.blocked ? "status" : undefined}>{endpoint.routeLine}</span> : null}
                {endpointAction ? (
                  <button className="h-7 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[11.5px] font-medium text-[#171717] hover:bg-[#f4f4f6] disabled:cursor-not-allowed disabled:opacity-45" type="button" disabled={formDisabled || endpointAction.disabled} onClick={endpointAction.onClick}>{endpointAction.label}</button>
                ) : null}
              </div>
            ) : null}
            {endpointNote ? <p className={`m-0 text-[11.5px] leading-snug ${endpointNote.isError ? "text-[#b42318]" : "text-[#16803a]"}`} role="status" data-testid="checkResult">{endpointNote.text}</p> : null}
            {forwarding ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="statusForwarding" data-style={forwarding.style}>
                <span className={`min-w-0 break-words text-[11.5px] ${{ normal: "text-[#3a3f47]", warning: "text-[#8a5a00]", error: "text-[#b42318]" }[forwarding.style]}`}>{forwarding.text}</span>
                {forwarding.button ? (
                  <button className="h-7 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[11.5px] font-medium text-[#171717] hover:bg-[#f4f4f6] disabled:cursor-not-allowed disabled:opacity-45" type="button" disabled={forwarding.button.disabled} onClick={forwarding.button.onClick}>{forwarding.button.label}</button>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="grid overflow-hidden rounded-xl border border-[#e6e6e9]">
            {onAutoStartChange ? <OptionRow
              checked={Boolean(settings.autoStart)}
              disabled={formDisabled}
              icon={<PowerIcon />}
              title="Auto start"
              description={autoStartDescription}
              onChange={onAutoStartChange}
            /> : null}
            <OptionRow
              checked={authEnabled}
              disabled={formDisabled}
              icon={<KeyIcon />}
              title="Password protection"
              description="Ask for a user name and password."
              onChange={onPasswordProtectionChange}
            />
            <OptionRow
              checked={publicNetwork}
              disabled={formDisabled}
              icon={<GlobeIcon />}
              title="Same network"
              description={tailscaleOn ? "Not needed for Tailscale." : "Devices on this Wi-Fi without Tailscale. Not encrypted."}
              onChange={onPublicNetworkChange}
            />
            {showBuiltInHttps ? <OptionRow
              checked={httpsEnabled}
              disabled={formDisabled}
              icon={<ShieldIcon />}
              title="Built-in HTTPS (being removed)"
              description="Use TLS when certificate paths are set."
              actionLabel="Read docs"
              onAction={onHttpsDocsOpen}
              onChange={onHttpsEnabledChange}
            /> : null}
          </div>
        </div>

        <aside className="grid justify-items-center gap-1.5 max-[520px]:justify-items-start">
          <span className={`${fieldLabelClassName} block text-center`}>Quick Access (QR)</span>
          <div className="grid h-[124px] w-[124px] place-items-center overflow-hidden rounded-xl border border-[#e6e6e9] bg-white text-[#c8ccd4]" aria-label="QR code">
            {qrSrc ? <img className={`h-[112px] w-[112px] ${qrMuted ? "opacity-25" : ""}`} data-muted={qrMuted ? "true" : undefined} src={qrSrc} alt={url || "QR code"} /> : <EmptyQrIcon className="h-9 w-9" />}
          </div>
          {caption ? <span className="max-w-[124px] text-center text-[10.5px] leading-snug text-[#9a9ea6]" data-testid="qrCaption">{caption}</span> : null}
        </aside>
      </div>
      {settingsLocked ? (
        <p className="m-0 mt-4 flex items-center gap-2 rounded-xl border border-[#f5dfa8] bg-[#fffaeb] px-3 py-2 text-[11.5px] leading-snug text-[#8a5a00]" role="note">
          <LockIcon className="h-3.5 w-3.5 shrink-0" />
          <span>Settings are locked while the server is running. Stop the server to edit them.</span>
        </p>
      ) : null}
      {running && (sortIndexDetails ?? (sortIndex !== undefined ? <SortIndexProgress sortIndex={sortIndex} /> : null))}
    </section>
  );
}

export function SortIndexProgress({ sortIndex, libraryName }: { sortIndex: SortIndexStatus | null; libraryName?: string }) {
  const status = sortIndex?.status ?? "building";
  const loaded = sortIndex?.loaded ?? 0;
  const total = sortIndex?.total ?? 0;
  // Until the item folders are listed the total is unknown, so the bar only shows activity.
  const known = status === "building" && total > 0;
  const percent = status === "ready" ? 100 : known ? Math.min(100, Math.floor((loaded / total) * 100)) : 0;
  const detail = status === "ready"
    ? `Ready, ${loaded.toLocaleString()} ${loaded === 1 ? "item" : "items"}`
    : status === "failed"
    ? "Scan failed, retried when a viewer connects"
    : known
    ? `Scanning library… ${loaded.toLocaleString()} / ${total.toLocaleString()} (${percent}%)`
    : "Scanning library…";
  return (
    <div className={`grid min-w-0 gap-1.5 ${libraryName === undefined ? "mt-4 rounded-xl border border-[#e6e6e9] px-3 py-2.5" : ""}`} data-testid="sortIndexProgress">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {libraryName === undefined
          ? <span className={`${fieldLabelClassName} shrink-0 whitespace-nowrap`}>Advanced Sort Index</span>
          : <span className="min-w-0 break-words text-[12px] font-semibold text-[#171717]">{libraryName}</span>}
        <span title={detail} className={`min-w-0 truncate text-[11.5px] ${status === "failed" ? "text-[#b42318]" : "text-[#5f6670]"}`}>{detail}</span>
      </div>
      <div
        className="h-1.5 overflow-hidden rounded-full bg-[#ececef]"
        role="progressbar"
        aria-label={libraryName === undefined ? "Advanced Sort Index" : `Advanced Sort Index for ${libraryName}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={status === "building" && !known ? undefined : percent}
        aria-valuetext={detail}
      >
        <div
          className={`h-full rounded-full transition-[width] duration-300 ${status === "failed" ? "bg-[#d92d20]" : status === "ready" ? "bg-[#34c759]" : "bg-[#2563eb]"} ${status === "building" && !known ? "w-1/3 animate-pulse" : ""}`}
          style={status === "building" && !known ? undefined : { width: `${status === "failed" ? 100 : percent}%` }}
        />
      </div>
    </div>
  );
}

const fieldLabelClassName = "text-[10.5px] font-semibold uppercase leading-tight tracking-[0.06em] text-[#7a7f88]";

function SectionHeading({ children, icon }: { children: ReactNode; icon: ReactNode }) {
  return (
    <div className="inline-flex items-center gap-2">
      <span className="inline-flex items-center text-[#5f6670] [&_svg]:h-4 [&_svg]:w-4" aria-hidden="true">{icon}</span>
      <h2 className="m-0 text-[15px] font-semibold leading-none text-[#171717]">{children}</h2>
    </div>
  );
}

function StatusBadge({ label, pending = false, state }: { label: string; pending?: boolean; state: ServerState }) {
  const palette = pending
    ? "bg-[#fff7e6] text-[#a15c00] [&>span]:bg-[#f5a524] [&>span]:animate-pulse"
    : {
      error: "bg-[#fef2f2] text-[#b42318] [&>span]:bg-[#d92d20]",
      running: "bg-[#e9f9ee] text-[#16803a] [&>span]:bg-[#34c759] [&>span]:shadow-[0_0_0_3px_rgba(52,199,89,0.2)]",
      stopped: "bg-[#f1f2f4] text-[#626975] [&>span]:bg-[#9aa2ae]",
    }[state];
  return (
    <span className={`inline-flex min-h-7 min-w-[86px] items-center justify-center gap-1.5 rounded-full px-3 text-[12px] font-semibold ${palette}`}>
      <span className="h-2 w-2 rounded-full" />
      <strong className="font-semibold">{label}</strong>
    </span>
  );
}

function PowerSwitch({ checked, disabled, onChange }: { checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="[-webkit-app-region:no-drag] relative block h-7 w-12 cursor-pointer has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60" aria-label="Start or stop server">
      <input className="peer absolute inset-0 m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed" type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.currentTarget.checked)} />
      <span className={`pointer-events-none absolute inset-0 rounded-full transition-colors peer-focus-visible:shadow-[0_0_0_3px_rgba(23,23,23,0.18)] after:absolute after:left-[3px] after:top-[3px] after:h-[22px] after:w-[22px] after:rounded-full after:bg-white after:shadow-[0_1px_3px_rgba(0,0,0,0.2)] after:transition-transform ${checked ? "bg-[#34c759] after:translate-x-5" : "bg-[#d9dadd]"}`} />
    </label>
  );
}

export function ToggleSwitch({ checked, disabled, label, onChange }: { checked: boolean; disabled: boolean; label: string; onChange: (checked: boolean) => void }) {
  return (
    <span className="relative inline-flex h-[22px] w-[38px] shrink-0">
      <input className="peer absolute inset-0 z-[1] m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed" type="checkbox" aria-label={label} checked={checked} disabled={disabled} onChange={(event) => onChange(event.currentTarget.checked)} />
      <span className={`pointer-events-none absolute inset-0 rounded-full transition-colors peer-focus-visible:shadow-[0_0_0_3px_rgba(23,23,23,0.18)] after:absolute after:left-[2px] after:top-[2px] after:h-[18px] after:w-[18px] after:rounded-full after:bg-white after:shadow-[0_1px_2px_rgba(0,0,0,0.25)] after:transition-transform ${checked ? "bg-[#2563eb] after:translate-x-4" : "bg-[#d9dadd]"}`} aria-hidden="true" />
    </span>
  );
}

function OptionRow({ actionLabel, checked, children, description, disabled, icon, onAction, onChange, title }: {
  actionLabel?: string;
  children?: ReactNode;
  checked: boolean;
  description: string;
  disabled: boolean;
  icon: ReactNode;
  onAction?: () => void;
  onChange?: (checked: boolean) => void;
  title: string;
}) {
  return (
    <div className="grid grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-x-3 border-b border-[#efeff1] px-3 py-2.5 last:border-b-0 has-[:disabled]:opacity-60">
      <span className="grid h-7 w-7 place-items-center rounded-lg bg-[#f4f4f6] text-[#565c66] [&_svg]:h-3.5 [&_svg]:w-3.5" aria-hidden="true">{icon}</span>
      <span className="min-w-0">
        <strong className="block text-[12.5px] font-semibold text-[#171717]">{title}</strong>
        <small className="mt-0.5 block text-[11px] leading-tight text-[#7a808a]">
          {description}
          {actionLabel && onAction ? (
            <>
              {" "}
              <button className="border-0 bg-transparent p-0 text-[11px] font-medium text-[#1463e8] underline underline-offset-2 disabled:cursor-not-allowed disabled:text-[#8a8f99]" type="button" disabled={disabled} onClick={onAction}>
                {actionLabel}
              </button>
            </>
          ) : null}
        </small>
      </span>
      {onChange ? <ToggleSwitch checked={checked} disabled={disabled} label={title} onChange={onChange} /> : (
        <span className="text-[11.5px] font-medium text-[#5f6670]">{checked ? "On" : "Off"}</span>
      )}
      {children ? <div className="col-span-2 col-start-2 mt-1.5 grid min-w-0 gap-1.5">{children}</div> : null}
    </div>
  );
}
