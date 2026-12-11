import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createQrDataUrl } from "./qrCode";
import { AccessLogPanel, accessLogSearchKeys, RECENT_EVENT_LIMIT } from "./components/AccessLogPanel";
import { CloseIcon } from "./components/Icons";
import { ServerAlert, ServerStartAlert } from "./components/ServerAlert";
import { ServerStatusPanel } from "./components/ServerStatusPanel";
import { statusForwardingLine, TailscaleTab } from "./components/TailscaleSettings";
import { LegacyHttpsBanner } from "./components/LegacyHttpsBanner";
import { actFailureText, CHANGED_MEANWHILE, checkFailureText, DIALOG_TITLE, dialogs, endpointState, forwardingLines, HTTPS_OFF_TEXT, lineOrigin, portTakenText, RESTART_FOR_ADDRESS, startBlockedMessage, statusLine, tailscaleProblemLine, type DialogSpec, type ForwardingButton, type Route, type StartFix } from "./remoteAccess";
import type { ActResult, CheckOffer, CheckOutcome, Offer, View } from "./service/tailscaleForwarding.cjs";
import { authUserKey, SettingsForm, type HttpsFileField } from "./components/SettingsForm";
import { serverRestartSettingsChanged, settingsPayloadChanged } from "./settingsChange";
import type { AccessLogEventFilter, AccessLogFilter, AccessLogRange, AccessLogSearchKeys, AccessLogSummary, AuthUser, LibraryCandidate, LibraryList, PluginSettings, PluginStatus, ServerState, SettingsTab, SharedLibrary, UserRole } from "./types";

interface ServerManager {
  accessLogConnectedCount?(): number;
  accessLogPath?(): string;
  accessLogSummary?(input: { filters?: AccessLogFilter[]; limit?: number; range: AccessLogRange; search?: string; searchKeys?: AccessLogSearchKeys; type?: string }): Promise<AccessLogSummary>;
  blockAddress?(address: string): Promise<PluginStatus>;
  clearAccessLog?(): Promise<void>;
  switchLibrary?(libraryPath: string): Promise<void>;
  exportAccessLog?(filePath: string, format: "csv" | "jsonl"): Promise<{ count: number; filePath: string }>;
  init(): Promise<PluginStatus>;
  libraries?(input: { current: SharedLibrary | null; userDataPath: string }): Promise<LibraryList>;
  libraryChanged?(libraryPath?: string): unknown;
  saveSettings(payload: Record<string, unknown>): Promise<PluginStatus>;
  start(): Promise<PluginStatus>;
  status(): Promise<PluginStatus>;
  stop(): Promise<PluginStatus>;
  unblockAddress?(address: string): Promise<PluginStatus>;
  /** The Tailscale switch's queue (design §8.3); its presence enables the switch path. */
  whileSettled?(task: unknown): Promise<unknown>;
  beginConnectionCheck?(target: { origin: string; port: number }): unknown;
  resolveLegacyHttps?(input: { to: "tailscale" | "http"; externalUrl?: string; revision?: string }): Promise<PluginStatus>;
  dismissLegacyHttpsNotice?(): Promise<PluginStatus>;
  /** A typed address as the manager reads it: canonical origin ("" unset or invalid), Tailscale name, HTTPS port. */
  describeAddress?(value: string): { origin: string; tailscaleName: boolean; servePort: number | null };
}

/** The Tailscale forwarding line's service (design §8.1–§8.3); only on the plugin's switch path. */
interface TailscaleForwarding {
  read(override?: { externalUrl?: string }): Promise<View>;
  act(offer: Offer): Promise<ActResult>;
  checkConnection(offer: CheckOffer): Promise<{ outcome: CheckOutcome; view: View }>;
}

interface ForwardingModule {
  createTailscaleForwarding?: (options: Record<string, unknown>) => TailscaleForwarding;
  createTailscaleNameReader?: () => () => Promise<unknown>;
  forwardingServerFromManager?: (manager: ServerManager) => Record<string, unknown>;
}

interface EagleRuntime {
  app?: { getPath?: (name: string) => Promise<string> };
  clipboard?: { writeText?: (value: string) => Promise<void> };
  item?: {
    getById?: (itemId: string) => Promise<unknown>;
    /** Eagle 4.0 build12+: replaces the main window's selection. */
    select?: (itemIds: string[]) => Promise<boolean | void>;
  };
  library?: { name?: string; path?: string };
  dialog?: {
    showOpenDialog?: (options: {
      defaultPath?: string;
      filters?: Array<{ extensions: string[]; name: string }>;
      properties?: string[];
      title?: string;
    }) => Promise<{ canceled: boolean; filePaths: string[] }>;
    showSaveDialog?: (options: {
      defaultPath?: string;
      filters?: Array<{ extensions: string[]; name: string }>;
      title?: string;
    }) => Promise<{ canceled: boolean; filePath?: string }>;
    showMessageBox?: (options: {
      buttons?: string[];
      detail?: string;
      message: string;
      title?: string;
      type?: "error" | "info" | "none" | "question" | "warning";
    }) => Promise<{ response: number }>;
  };
  onLibraryChanged?: (callback: (libraryPath: string) => void) => void;
  onPluginCreate?: (callback: () => void) => void;
  onPluginShow?: (callback: () => void) => void;
  shell?: { openExternal?: (value: string) => Promise<void>; showItemInFolder?: (value: string) => Promise<void> | void };
  window?: { close?: () => void; hide?: () => void };
}

declare global {
  interface Window {
    require?: (id: string) => unknown;
  }

  var eagle: EagleRuntime | undefined;
}

type BusyAction = "restarting" | "starting" | "stopping";
/** What turning Tailscale on confirmed: the switch writes only for this (review s6e-1 finding 1). `state` is null when no write was confirmed. */
type SwitchTarget = { profileId: string; nodeId: string; host: string; servePort: number; viewerPort: number; state: "off" | "null_config" | null };

const busyActionLabels = Object.freeze({ restarting: "Restarting", starting: "Starting", stopping: "Stopping" });
const AUTH_PASSWORD_REQUIRED_MESSAGE = "Enter a password for every user before enabling password protection.";
const SETTINGS_CHANGED_MESSAGE = "Settings were changed in another window. The saved settings are shown now; make your change again.";
const STALE_DIALOG_MESSAGE = "The settings were reloaded while the dialog was open, so nothing was changed. Try again on the settings shown now.";
const SETTINGS_RELOAD_FAILED_MESSAGE = "Settings were changed in another window, and reading them again failed. Reload the settings before saving.";
const HTTPS_CERTIFICATE_REQUIRED_MESSAGE = "Enter certificate and key paths before enabling HTTPS.";
// The display probe on the forwarding's port while the panel is open (design §7.1).
const TAILSCALE_PROBE_REFRESH_MS = 10000;
const FORWARDING_ON_CODES = new Set(["on", "on_stopped", "on_listener"]);
const SAVE_OTHER_CHANGES_FIRST_MESSAGE = "Save your other changes first, then enter the address again.";
// Tailscale turned off while it couldn't be read (S6e): the forwarding shows once it can be read.
const OFF_UNREAD_MESSAGE = "The plugin couldn't read Tailscale, so the forwarding may still be on.";
// The switch's write failed, and its address couldn't be taken back: the settings as reloaded (S6e fix 3).
const addressAfterRefusal = (address: string) => address
  ? `The settings changed meanwhile, so ${address} stays saved.`
  : "The settings changed meanwhile, and no address is saved now.";
const MOVE_DROPPED_MESSAGE = "Tailscale changed meanwhile, so the forwarding wasn't moved. Settings, Tailscale shows it now.";
// Nothing at all on P: the only read after a removal that shows it gone.
const FORWARDING_ABSENT_CODES = new Set(["off", "null_config"]);
// Lines where the configured address doesn't reach this server (Jelly S6b 2).
const FORWARDING_MISSING_CODES = new Set(["off", "null_config", "other_port"]);
// Port P taken in Serve: what a Turn on that found it used says (§7.5).
const PORT_TAKEN_CODES = new Set(["other_settings", "foreground", "funnel", "services", "unknown_keys", "other_port"]);
// Only the connected-device count is live; the detailed view reloads on demand or with Auto refresh.
const CONNECTED_COUNT_REFRESH_MS = 3000;
// How often the panel asks for the Advanced Sort index's progress until it is ready.
const SORT_INDEX_REFRESH_MS = 1000;
const SORT_INDEX_FAILED_REFRESH_MS = 5000;
const ACCESS_LOG_AUTO_REFRESH_MS = 10000;
const ACCESS_LOG_SEARCH_DELAY_MS = 250;
const HTTPS_DOCS_URL = "https://github.com/tuki0918/eagle-media-preview-server/blob/main/docs/https-mkcert.md";

function App() {
  const managerRef = useRef<ServerManager | null>(null);
  // Commands that read or replace the form run one at a time, in call order. The count covers queued
  // and running commands, so the form stays busy until the last one is done.
  const [busyCount, setBusyCount] = useState(0);
  const busyCountRef = useRef(0);
  const commandChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const showRefreshQueuedRef = useRef(false);
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const [serverCommandError, setServerCommandError] = useState<{ action: BusyAction | null; message: string } | null>(null);
  const forwardingRef = useRef<TailscaleForwarding | null>(null);
  const [tailscaleView, setTailscaleView] = useState<View | null>(null);
  const tailscaleViewRef = useRef<View | null>(null);
  tailscaleViewRef.current = tailscaleView;
  const [tailscaleBusy, setTailscaleBusy] = useState(false);
  const tailscaleBusyRef = useRef(false);
  // The tab's one failure line (S6e): why the last switch or link click didn't do what it asked, or
  // the automatic check's failure, for the state it was made in (`key`). It stays until the next
  // action or until that state changes (Hammer S6b 11, Jelly 4).
  const [checkNote, setCheckNote] = useState<{ text: string; key: string } | null>(null);
  const checkRequestRef = useRef(0);
  // The request a check has run for: one check per action and per start, whoever asks for it and
  // whether or not the first one is still running (the switch's check and the start check after its
  // render would otherwise both run).
  const checkedRequestRef = useRef(-1);
  // The switch's own flow (S6e): it shows off until the forwarding is created, and takes no click.
  const [switching, setSwitching] = useState(false);
  const switchingRef = useRef(false);
  // The switch's transition (save, write, rollback) holds the whole panel too (review s6e-3 finding 1).
  const busy = busyCount > 0 || switching;
  // The copy path before an address is saved: the command is shown in Settings, Tailscale (§6 step 3).
  const [copySetup, setCopySetup] = useState(false);
  // The address Tailscale mode filled in from this Mac's name, for the one line that says so (S6c 4).
  const [reloadFailed, setReloadFailed] = useState(false);
  const [panelError, setPanelError] = useState<{ title: string; message: string } | null>(null);
  const [message, setMessageState] = useState("");
  const [messageIsError, setMessageIsError] = useState(false);
  const [urlCopied, setUrlCopied] = useState(false);
  const [passwordVisibleByIndex, setPasswordVisibleByIndex] = useState<Record<string, boolean>>({});
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [settingsExpanded, setSettingsExpanded] = useState(true);
  const [passwordDraftRevision, setPasswordDraftRevision] = useState(0);
  const userPasswordsRef = useRef<Record<string, string>>({});
  // The saved settings the form was last filled from (status.settingsRevision names them).
  const formBaseRef = useRef<PluginSettings | undefined>(undefined);
  // How many times the service's settings have replaced the form (see installStatus).
  const installCountRef = useRef(0);
  // One Remove confirmation at a time: two answers landing in one render would both start from the
  // same rows, and the later one would bring back the row the earlier one removed.
  const removeConfirmOpenRef = useRef(false);
  const [libraries, setLibraries] = useState<LibraryList | null>(null);
  const libraryNames = useMemo(() => new Map(libraries?.items.map(({ id, name }) => [id, name])), [libraries]);
  const [accessLog, setAccessLog] = useState<AccessLogSummary | null>(null);
  const [accessLogRange, setAccessLogRange] = useState<AccessLogRange>("24h");
  const [activityExpanded, setActivityExpanded] = useState(false);
  const [connectedCount, setConnectedCount] = useState(0);
  const [accessLogEventFilter, setAccessLogEventFilter] = useState<AccessLogEventFilter>("");
  const [accessLogFilters, setAccessLogFilters] = useState<AccessLogFilter[]>([]);
  const [accessLogSearch, setAccessLogSearch] = useState("");
  // What the log is asked for: follows the search box once typing pauses.
  const [accessLogSearchQuery, setAccessLogSearchQuery] = useState("");
  const searchedLibraryNames = accessLogSearchQuery ? libraryNames : undefined;
  // The search the listed events came back for; set together with them.
  const [accessLogSearchedText, setAccessLogSearchedText] = useState("");
  const accessLogRequestRef = useRef(0);
  const [accessLogAutoRefresh, setAccessLogAutoRefresh] = useState(false);
  const [accessLogLoading, setAccessLogLoading] = useState(false);
  // Libraries unshared since the last save, with their user limits, in case they are rechecked.
  const unsharedLibrariesRef = useRef(new Map<string, SharedLibrary>());
  const [activityNotice, setActivityNotice] = useState<{ isError: boolean; text: string } | null>(null);
  const [selectNotice, setSelectNotice] = useState<{ isError: boolean; text: string } | null>(null);
  const [status, setStatus] = useState<PluginStatus>(() => ({
    settings: {
      customDomain: "",
      autoStart: false,
      allowMetadataEditing: false,
      authUsers: [],
      authEnabled: false,
      basicAuthUser: "eagle",
      host: "127.0.0.1",
      httpsCertPath: "",
      httpsEnabled: false,
      httpsKeyPath: "",
      port: 41532,
      sessionDurationDays: 7,
    },
    state: "stopped",
    url: "",
  }));

  // The form as last rendered, for answers from Eagle's dialogs, which arrive after other renders.
  const statusRef = useRef(status);
  statusRef.current = status;
  const serverState = normalizeServerState(status.state);
  const settings = status.settings || {};
  const formDisabled = busy || !managerRef.current;
  const settingsInputDisabled = formDisabled || serverState === "running";
  const statusLabel = busy && busyAction ? busyActionLabels[busyAction] : titleCase(serverState);
  const authEnabled = Boolean(settings.authEnabled);
  const authUsers = normalizedAuthUsers(settings);
  const httpsEnabled = Boolean(settings.httpsEnabled);
  const publicNetwork = (settings.host || "127.0.0.1") === "0.0.0.0";
  // Tailscale mode is a saved HTTPS address (design §4.1): the saved one, not the field being edited.
  const savedSettings = formBaseRef.current ?? settings;
  const savedExternalUrl = String(savedSettings.externalUrl || "").trim();
  const tailscaleOn = savedExternalUrl !== "";
  const switchAvailable = Boolean(forwardingRef.current && tailscaleView?.available);
  // S6d 3: this Mac reads its name from Tailscale (the service says when it can't by design: the copy
  // path): no HTTPS address field, and a reason with the next step when the name can't be used now.
  const verifiedPath = Boolean(forwardingRef.current && tailscaleView && (tailscaleView.available || tailscaleView.verified));
  // A saved address for another name (a reverse proxy) keeps its field.
  // Whether it names a Tailscale host is the manager's reading of the saved address (review s6d-3).
  const showAddress = !verifiedPath || (savedExternalUrl !== "" && status.configuredTailscaleName !== true);
  // S6d 3: the running viewer started without its Tailscale address; its Endpoint is local or LAN.
  const runningWithoutName = serverState === "running" && status.tailscaleName?.kind === "unusable" ? status.tailscaleName.reason || "unconfirmed" : null;
  // The running viewer doesn't answer on the saved address (review s6d-1 finding 5): its Endpoint and
  // QR are local or LAN, and nothing offers Check or forwarding to it until a restart.
  const runningWithoutRoute = serverState === "running" && tailscaleOn && (Boolean(runningWithoutName) || status.activeOrigin === "");
  // The origin the running viewer answers on, as the manager reports it; null while stopped or from a
  // manager that doesn't report it (then the saved address is the running one).
  const activeOrigin = serverState === "running" && typeof status.activeOrigin === "string" ? status.activeOrigin : null;
  // The running viewer's origin isn't the saved one, in either direction, to or from none (review
  // s6d-2 finding 2, s6d-3 findings 1 and 2): the view describes the saved address, so none of its
  // state is shown as the running viewer's, and a restart applies the saved one. Both are the
  // manager's canonical origins; the panel doesn't read addresses itself.
  const restartForAddress = activeOrigin !== null && typeof status.configuredOrigin === "string" && activeOrigin !== status.configuredOrigin;
  // The view's forwarding state and Check apply to the running viewer only when they describe its origin.
  const viewIsForRunning = activeOrigin === null || Boolean(tailscaleView?.available && activeOrigin !== "" && tailscaleView.address.origin === activeOrigin);
  // Why Tailscale's name can't be used now, in Tailscale mode on the verified path.
  const nameProblem = !tailscaleOn || !verifiedPath || !tailscaleView ? null
    : !tailscaleView.available ? tailscaleView.reason
    : !tailscaleView.httpsReady ? "https_off"
    : null;
  const problemText = runningWithoutName ? tailscaleProblemLine(runningWithoutName, true) : restartForAddress ? RESTART_FOR_ADDRESS : nameProblem ? tailscaleProblemLine(nameProblem, false) : null;
  const windows = typeof navigator !== "undefined" && /Win/i.test(navigator.platform || "");
  const startBlock = serverState === "running" ? null : status.startBlock ?? null;
  const blocked = startBlock ? startBlockedMessage(startBlock.code, savedExternalUrl) : null;
  const route: Route = (activeOrigin !== null ? activeOrigin !== "" : tailscaleOn && !runningWithoutRoute) ? "tailscale" : httpsEnabled ? "https" : publicNetwork ? "lan" : "local";
  // The service's classification describes the configured address only when that address names
  // this Mac; a manual address it doesn't classify keeps its QR, action and route line (Hammer S6b-2 5).
  const verifiedView = tailscaleOn && !runningWithoutRoute && viewIsForRunning && switchAvailable && tailscaleView?.available && tailscaleView.addressSet && tailscaleView.addressMatches ? tailscaleView : null;
  // Switch path, running in Tailscale mode, but nothing forwards the address to this server yet (Jelly S6b 2).
  const forwardingMissing = serverState === "running" && Boolean(verifiedView && FORWARDING_MISSING_CODES.has(verifiedView.forwarding.code));
  const endpointBase = endpointState({ state: serverState, route, url: status.url || "", externalOrigin: tailscaleOn ? status.url || "" : "", blocked: blocked?.message ?? null });
  // "Via Tailscale, encrypted" only while it is true: running with this server's forwarding on and
  // HTTPS Certificates on (Jelly S6b-2 N3; Hammer S6b-3 3).
  const routeUnverified = Boolean(verifiedView) && !(serverState === "running" && verifiedView!.forwarding.code === "on" && verifiedView!.httpsReady);
  const endpointRouted = routeUnverified && !endpointBase.blocked ? { ...endpointBase, routeLine: "" } : endpointBase;
  const endpoint = forwardingMissing ? { ...endpointRouted, caption: "Tailscale doesn't forward to this server. See Settings, Tailscale." } : endpointRouted;
  const checkKey = `${serverState}|${tailscaleOn}`;
  // The switch on the verified path shows on only once its forwarding is created (S6e).
  const switchOn = tailscaleOn && !switching;
  // The automatic check (S6e, decision 19.4): at each start the panel sees, for this Mac's verified
  // address only; the copy path and a manual address keep Open in browser (§8.2; Hammer S6b-2 5).
  const checkOnStart = serverState === "running" && tailscaleOn && !runningWithoutRoute && !restartForAddress && verifiedPath;
  const tailscalePort = Number(savedSettings.port) || 41532;
  // P of the saved address (§7.4), as the manager reads it: 443 without one.
  const configuredServePort = status.configuredServePort ?? 443;
  // One line with its one action in Server Status, the same line the Tailscale tab shows (S6c 2).
  const statusForwarding = statusForwardingLine(switchAvailable ? tailscaleView : null, { port: tailscalePort, tailscaleOn: switchOn, copyPath: !verifiedPath, running: serverState === "running" });
  // Server Status's one warning line (S6d 1): Tailscale's name not usable first, then forwarding.
  const statusWarning = problemText ? { text: problemText, style: "warning" as const } : statusForwarding;
  const shownCheckNote = checkNote && checkNote.key === checkKey ? checkNote : null;
  const showBuiltInHttps = Boolean(savedSettings.httpsEnabled || String(savedSettings.httpsCertPath || "").trim() || String(savedSettings.httpsKeyPath || "").trim() || status.legacyHttps?.held || status.legacyHttps?.notice);
  const qrSrc = useMemo(() => {
    if (!status.url || serverState !== "running") return "";
    return createQrDataUrl(status.url);
  }, [serverState, status.url]);

  useEffect(() => {
    try {
      if (typeof window.require !== "function") {
        throw new Error("Node require() is not available in this Eagle plugin window");
      }
      const runtimePath = pluginRequirePath("service/runtime.cjs");
      const runtime = window.require(runtimePath) as { createServerManager: (options?: Record<string, unknown>) => ServerManager };
      // S6d: each start reads this Mac's Tailscale name (GETs only) for the external origin.
      const tailscaleName = createNameReader();
      managerRef.current = runtime.createServerManager(tailscaleName ? { tailscaleName } : {});
      forwardingRef.current = createForwarding(managerRef.current);
      const init = () => {
        void runCommand(() => managerRef.current?.init(), { quiet: true }).then(() => {
          void refreshTailscale();
          return refreshLibraries();
        });
      };
      // The viewer server must stop answering from the previous library the moment Eagle switches.
      globalThis.eagle?.onLibraryChanged?.((libraryPath) => {
        // The server starts indexing the new library; reading its status again shows that, which
        // also restarts following the progress if the previous library's index was ready.
        void Promise.resolve(managerRef.current?.libraryChanged?.(libraryPath || globalThis.eagle?.library?.path))
          .catch(() => {})
          .then(() => refreshSortIndexStatus());
        void refreshLibraries();
      });
      if (globalThis.eagle?.onPluginCreate) {
        globalThis.eagle.onPluginCreate(init);
        // Reopening the window re-reads the settings as a queued command, behind any save still
        // running; repeated shows while one is waiting share it.
        globalThis.eagle.onPluginShow?.(() => {
          if (showRefreshQueuedRef.current) return;
          showRefreshQueuedRef.current = true;
          const readStatus = () => {
            showRefreshQueuedRef.current = false;
            return managerRef.current?.status();
          };
          void runCommand(readStatus, { quiet: true }).then(() => {
            void refreshTailscale();
            return refreshLibraries();
          });
        });
      } else {
        init();
      }
    } catch (error) {
      setServerCommandError({ action: null, message: errorMessage(error) });
    }
  }, []);

  // Polls even while collapsed, so the header can show how many devices are connected.
  useEffect(() => {
    const refresh = () => {
      try {
        const count = managerRef.current?.accessLogConnectedCount?.();
        if (typeof count === "number") setConnectedCount(count);
      } catch {
        // The count keeps its last value.
      }
    };
    refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, CONNECTED_COUNT_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);

  // Follows the background index build; only the progress is taken, so unsaved settings stay as they are.
  // Asks on a steady interval while the scan is pending, so an answer that changes nothing (no index
  // started yet) or a failed check never ends the following.
  const sortIndexPending = serverState === "running" && status.sortIndex !== undefined && status.sortIndex?.status !== "ready";
  const sortIndexRefreshMs = status.sortIndex?.status === "failed" ? SORT_INDEX_FAILED_REFRESH_MS : SORT_INDEX_REFRESH_MS;
  useEffect(() => {
    if (!sortIndexPending) return;
    const timer = window.setInterval(() => void refreshSortIndexStatus(), sortIndexRefreshMs);
    return () => window.clearInterval(timer);
  }, [sortIndexPending, sortIndexRefreshMs]);

  useEffect(() => {
    const timer = window.setTimeout(() => setAccessLogSearchQuery(accessLogSearch.trim()), ACCESS_LOG_SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [accessLogSearch]);

  // Details load when the panel opens or the view changes, then only on request.
  useEffect(() => {
    if (!activityExpanded) return;
    void refreshAccessLog();
    if (!accessLogAutoRefresh) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshAccessLog();
    }, ACCESS_LOG_AUTO_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [activityExpanded, accessLogAutoRefresh, accessLogRange, accessLogEventFilter, accessLogFilters, accessLogSearchQuery, searchedLibraryNames]);

  useEffect(() => {
    if (!activityNotice || activityNotice.isError) return;
    const timer = window.setTimeout(() => setActivityNotice(null), 3000);
    return () => window.clearTimeout(timer);
  }, [activityNotice]);

  useEffect(() => {
    if (!message || messageIsError) return;
    const timer = window.setTimeout(() => setMessage(""), 3000);
    return () => window.clearTimeout(timer);
  }, [message, messageIsError]);

  useEffect(() => {
    if (!urlCopied) return;
    const timer = window.setTimeout(() => setUrlCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [urlCopied]);

  // One refresh every 10 s while the window is visible: a full read of Tailscale, which also runs the
  // display probe on the mapping's port (§7.1). So the status line follows a connect and a disconnect
  // (S6c 5; Hammer S6c 3), and no cached probe result can replace a fresher read (Hammer S6c-2 1).
  // Reads only. Also after an account refusal, which a sign-in or sign-out can clear.
  // A failed read on the verified path (S6d fix 1, finding 3) is refreshed too, so it clears.
  const statusRefresh = Boolean(forwardingRef.current) && Boolean(tailscaleView && (tailscaleView.available || tailscaleView.verified || ["not_connected", "multiple_accounts", "account_changed"].includes(tailscaleView.reason)));
  useEffect(() => {
    if (!statusRefresh) return;
    const timer = window.setInterval(() => {
      const forwarding = forwardingRef.current;
      if (document.visibilityState !== "visible" || !forwarding || tailscaleBusyRef.current || busyCountRef.current > 0) return;
      // A newer view (an action's result, a check, a settings change) set meanwhile wins over this read.
      const before = tailscaleViewRef.current;
      void forwarding.read().then((next) => {
        if (tailscaleViewRef.current === before) setTailscaleView(next);
      }).catch(() => {});
    }, TAILSCALE_PROBE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [statusRefresh]);

  // The connection check at each server start (S6e, decision 19.4), once Tailscale is read again.
  // The switch's own flow checks when it is done.
  useEffect(() => {
    if (!checkOnStart || switchingRef.current) return;
    void autoCheck(checkKey);
  }, [checkOnStart]);
  // A stop the panel sees ends the run: a check still in flight is dropped, and the next start checks.
  useEffect(() => {
    if (serverState !== "running") checkRequestRef.current += 1;
  }, [serverState]);

  // Uses only refs and the state setter, so the library-change listener registered once can call it.
  async function refreshSortIndexStatus() {
    try {
      const next = await managerRef.current?.status();
      if (next) setStatus((current) => ({ ...current, sortIndex: next.sortIndex }));
    } catch {
      // The bar keeps its last value until the next check.
    }
  }

  // A command is queued or running, or the switch's transition is under way: a click starts nothing.
  // The transition's own saves pass `own`; they queue behind a command already running.
  function panelBusy(own = false) {
    return own ? false : busyCountRef.current > 0 || switchingRef.current;
  }

  function changeBusyCount(delta: number) {
    busyCountRef.current += delta;
    setBusyCount(busyCountRef.current);
  }

  // The form is busy from the call, not from when the command reaches the front of the queue.
  function runCommand(command: () => Promise<PluginStatus> | PluginStatus | null | undefined, options: { action?: BusyAction | null; quiet?: boolean; savingSettings?: boolean } = {}) {
    changeBusyCount(1);
    const run = commandChainRef.current.then(() => runCommandNow(command, options));
    commandChainRef.current = run.catch(() => false);
    return run;
  }

  async function runCommandNow(command: () => Promise<PluginStatus> | PluginStatus | null | undefined, { action = null, quiet = false, savingSettings = false }: { action?: BusyAction | null; quiet?: boolean; savingSettings?: boolean }) {
    if (!savingSettings) {
      setServerCommandError(null);
      setPanelError(null);
    }
    setBusyAction(action);
    try {
      const nextStatus = await command();
      if (nextStatus) installStatus(nextStatus);
      if (!quiet && !savingSettings) setMessage("");
      return true;
    } catch (error) {
      // Inside the command, so the form stays busy until a refused save has reloaded the settings.
      if (savingSettings) await handleSaveError(error);
      else setServerCommandError({ action, message: errorMessage(error) });
      return false;
    } finally {
      setBusyAction(null);
      changeBusyCount(-1);
    }
  }

  async function saveSettings({ forceSave = false, restartRunning = true, patch = {}, passwordDrafts: formPasswordDrafts = userPasswordsRef.current, successMessage = "", scoped = false, revision, own = false }: { forceSave?: boolean; passwordDrafts?: Record<string, string>; restartRunning?: boolean; patch?: Record<string, unknown>; successMessage?: string; scoped?: boolean; revision?: string; own?: boolean } = {}) {
    // A save is built from the form as shown, so it may start only when no command is queued that
    // could replace the form first (the queue is empty whenever the count is zero). The switch's
    // transition saves with `own` and a revision, so a command that changed the file first refuses it.
    if (panelBusy(own)) return false;
    // A scoped save (the status toggles) sends the saved settings with only `patch` changed, so it
    // never commits a draft (an address or port without D15); the drafts stay in the form (Hammer S6b-2 4).
    const formSettings = settings;
    const settingsBase = formBaseRef.current ?? formSettings;
    const source: PluginSettings = scoped ? settingsBase : formSettings;
    // Users and their password drafts go along only when the patch names them (Password protection).
    const withUsers = !scoped || Array.isArray(patch.authUsers);
    const passwordDrafts = withUsers ? formPasswordDrafts : {};
    const keptDrafts = scoped ? draftsOutside(formSettings, settingsBase, patch) : null;
    const keptPasswordDrafts = withUsers ? {} : userPasswordsRef.current;
    // The access lists of libraries unshared in the form, restored if they are shared again before Save.
    const keptUnshared = scoped && !("sharedLibraries" in patch) ? new Map(unsharedLibrariesRef.current) : null;
    const effectiveAuthUsers = Array.isArray(patch.authUsers)
      ? patch.authUsers.map((user) => normalizeAuthUser(user as AuthUser))
      : scoped ? normalizedAuthUsers(source) : authUsers;
    if (!validateAuthUsers(effectiveAuthUsers)) return false;
    const nextAuthEnabled = Boolean(patch.authEnabled ?? source.authEnabled);
    const nextHttpsEnabled = Boolean(patch.httpsEnabled ?? source.httpsEnabled);
    const nextHost = String(patch.host ?? source.host ?? "127.0.0.1").trim() || "127.0.0.1";
    const nextHttpsCertPath = String(patch.httpsCertPath ?? source.httpsCertPath ?? "").trim();
    const nextHttpsKeyPath = String(patch.httpsKeyPath ?? source.httpsKeyPath ?? "").trim();
    if (nextAuthEnabled && authUsersMissingPassword(effectiveAuthUsers, passwordDrafts)) {
      setMessage(AUTH_PASSWORD_REQUIRED_MESSAGE, true);
      return false;
    }
    if (nextHttpsEnabled && (!nextHttpsCertPath || !nextHttpsKeyPath)) {
      setMessage(HTTPS_CERTIFICATE_REQUIRED_MESSAGE, true);
      return false;
    }
    const payload: Record<string, unknown> = {
      customDomain: source.customDomain || "",
      autoStart: source.autoStart,
      host: nextHost,
      httpsCertPath: source.httpsCertPath || "",
      httpsEnabled: nextHttpsEnabled,
      httpsKeyPath: source.httpsKeyPath || "",
      port: source.port || 41532,
      sessionDurationDays: source.sessionDurationDays || 7,
      libraryProtectionEnabled: Boolean(source.libraryProtectionEnabled),
      experimentalSort: Boolean(source.experimentalSort),
      externalUrl: String(source.externalUrl || "").trim(),
      trustForwardedFor: Boolean(source.trustForwardedFor),
      ...patch,
      // Row keys end here: library access is saved by username, and the keys themselves never are.
      sharedLibraries: resolveLibraryUsers((patch.sharedLibraries ?? source.sharedLibraries) as SharedLibrary[] | undefined, effectiveAuthUsers),
      authEnabled: nextAuthEnabled,
      authUsers: effectiveAuthUsers.map(({ rowKey: _rowKey, ...user }) => user),
    };
    // The form sends every field, so it may be saved only onto the settings it was filled from;
    // after a change in another window (the standalone panel) the save is refused instead. A save
    // that follows another in the same click names the revision that save produced (`revision`).
    const saveRevision = revision ?? status.settingsRevision;
    if (saveRevision) payload.revision = saveRevision;
    const cleanUserPasswords = collectUserPasswords(effectiveAuthUsers, passwordDrafts);
    const hasUserPasswords = Object.keys(cleanUserPasswords).length > 0;
    if (hasUserPasswords) {
      payload.userPasswords = cleanUserPasswords;
    }
    if (!forceSave && !hasUserPasswords && !settingsPayloadChanged(source, payload)) {
      setMessage(successMessage);
      return true;
    }

    // Every save, including the one before a Start, runs as a command: the form is busy until the
    // save and any re-read of the saved settings are done, so it is never editable on settings
    // that are being replaced.
    // The status as last installed: a transition's save runs after its own earlier save.
    const previousStatus = statusRef.current;
    const restarting = restartRunning && willRestartServer({ ...previousStatus, settings: source }, payload);
    if (restarting) {
      setStatus((current) => ({ ...current, state: "stopped" }));
    }
    const installsBefore = installCountRef.current;
    const saved = await runCommand(() => managerRef.current?.saveSettings(payload), { action: restarting ? "restarting" : null, quiet: true, savingSettings: true });
    // Undo the optimistic state, unless the settings were installed again meanwhile (a refused
    // save shows the saved settings, which may even have the same revision as before).
    if (!saved && installCountRef.current === installsBefore) setStatus(previousStatus);
    if (saved) unsharedLibrariesRef.current.clear();
    if (saved && hasUserPasswords) clearUserPasswordDrafts();
    if (saved) setMessage(successMessage);
    // The saved settings replaced the form; the drafts a scoped save left out go back on top of them.
    if (saved && keptDrafts && installCountRef.current !== installsBefore) {
      if (Object.keys(keptDrafts).length) updateSettings(keptDrafts);
      if (Object.keys(keptPasswordDrafts).length) replaceUserPasswordDrafts(keptPasswordDrafts);
      if (keptUnshared) unsharedLibrariesRef.current = keptUnshared;
    }
    // The status badges follow the saved settings, so refresh them after every save.
    if (saved) void refreshLibraries();
    return saved;
  }

  async function refreshLibraries({ reportErrors = false } = {}) {
    try {
      // This panel runs on the admin's machine, so it reads Eagle's own state directly.
      const eagleLibrary = globalThis.eagle?.library;
      const current = eagleLibrary?.path ? { name: eagleLibrary.name || "", path: eagleLibrary.path } : null;
      const userDataPath = await globalThis.eagle?.app?.getPath?.("userData").catch(() => "") || "";
      const next = await managerRef.current?.libraries?.({ current, userDataPath });
      if (next) setLibraries(next);
    } catch (error) {
      // The picker keeps the last list; sharing itself is enforced by the server.
      if (reportErrors) setErrorMessage(error);
    }
  }

  async function refreshAccessLog() {
    // Only the latest request counts, so an older search can't replace the results of a newer one.
    const request = ++accessLogRequestRef.current;
    setAccessLogLoading(true);
    try {
      const next = await managerRef.current?.accessLogSummary?.({ filters: accessLogFilters, limit: RECENT_EVENT_LIMIT, range: accessLogRange, search: accessLogSearchQuery, searchKeys: accessLogSearchKeys(accessLogSearchQuery, searchedLibraryNames), type: accessLogEventFilter });
      if (next && request === accessLogRequestRef.current) {
        setAccessLog(next);
        setAccessLogSearchedText(accessLogSearchQuery);
        setConnectedCount(next.activeClients);
      }
    } catch {
      // The panel keeps the last summary; logging never blocks the server controls.
    } finally {
      if (request === accessLogRequestRef.current) setAccessLogLoading(false);
    }
  }

  // Takes only the saved block list, so unsaved edits in the Settings form are kept. The form then
  // stands on the new saved revision only if nothing else changed in the file; otherwise its next
  // save is refused and the saved settings are shown (see handleSaveError).
  function applyBlockedAddresses(nextStatus: PluginStatus) {
    const base = formBaseRef.current;
    const onlyBlockList = Boolean(base && nextStatus.settings && withoutBlockList(base) === withoutBlockList(nextStatus.settings));
    if (onlyBlockList) formBaseRef.current = nextStatus.settings;
    setStatus((current) => ({
      ...current,
      ...(onlyBlockList ? { settingsRevision: nextStatus.settingsRevision } : {}),
      settings: { ...(current.settings || {}), blockedAddresses: nextStatus.settings?.blockedAddresses || [] },
    }));
  }

  // Activity actions report inside the Activity panel; the Settings message line may be collapsed.
  function showActivityNotice(text: string, isError = false) {
    setActivityNotice(text ? { isError, text } : null);
  }

  function showActivityError(error: unknown) {
    showActivityNotice(errorMessage(error), true);
  }

  async function blockAddress(address: string) {
    const trimmed = address.trim();
    if (!trimmed) return false;
    const confirmMessage = `Block ${trimmed}?`;
    const detail = "Requests from this address are refused right away, including signed-in devices.";
    const showMessageBox = globalThis.eagle?.dialog?.showMessageBox;
    try {
      const confirmed = showMessageBox
        ? (await showMessageBox({ title: DIALOG_TITLE, type: "warning", message: confirmMessage, detail, buttons: ["Cancel", "Block"] })).response === 1
        : typeof window.confirm !== "function" || window.confirm(`${confirmMessage}\n${detail}`);
      if (!confirmed) return false;
      const nextStatus = await managerRef.current?.blockAddress?.(trimmed);
      if (nextStatus) applyBlockedAddresses(nextStatus);
      return true;
    } catch (error) {
      showActivityError(error);
      return false;
    }
  }

  async function unblockAddress(address: string) {
    try {
      const nextStatus = await managerRef.current?.unblockAddress?.(address);
      if (nextStatus) applyBlockedAddresses(nextStatus);
    } catch (error) {
      showActivityError(error);
    }
  }

  async function exportAccessLog() {
    const showSaveDialog = globalThis.eagle?.dialog?.showSaveDialog;
    const manager = managerRef.current;
    if (!showSaveDialog || !manager?.exportAccessLog) {
      showActivityNotice("Exporting is unavailable in this Eagle window.", true);
      return;
    }
    try {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const result = await showSaveDialog({
        title: "Export access log",
        defaultPath: `access-log-${stamp}.csv`,
        filters: [{ name: "CSV", extensions: ["csv"] }, { name: "JSON Lines", extensions: ["jsonl"] }],
      });
      if (result.canceled || !result.filePath) return;
      const exported = await manager.exportAccessLog(result.filePath, result.filePath.endsWith(".jsonl") ? "jsonl" : "csv");
      showActivityNotice(`Exported ${exported.count} entries.`);
    } catch (error) {
      showActivityError(error);
    }
  }

  async function revealAccessLogFile() {
    const filePath = managerRef.current?.accessLogPath?.();
    if (!filePath) return;
    try {
      await globalThis.eagle?.shell?.showItemInFolder?.(filePath);
    } catch (error) {
      showActivityError(error);
    }
  }

  async function selectItemInEagle(itemId: string) {
    const item = globalThis.eagle?.item;
    if (!item?.select) return;
    try {
      if (item.getById && !(await item.getById(itemId))) {
        setSelectNotice({ isError: true, text: "Couldn't find this item in the current library." });
        return;
      }
      await item.select([itemId]);
      setSelectNotice(null);
    } catch (error) {
      setSelectNotice({ isError: true, text: errorMessage(error) });
    }
  }

  async function clearAccessLog() {
    const message = "Clear the Eagle plugin access log?";
    const detail = "The Eagle plugin history will be permanently deleted.";
    const showMessageBox = globalThis.eagle?.dialog?.showMessageBox;
    let confirmed = false;
    try {
      confirmed = showMessageBox
        ? (await showMessageBox({ title: DIALOG_TITLE, type: "warning", message, detail, buttons: ["Cancel", "Clear"] })).response === 1
        : typeof window.confirm === "function" && window.confirm(`${message}\n${detail}`);
      if (!confirmed) return;
      await managerRef.current?.clearAccessLog?.();
      await refreshAccessLog();
    } catch (error) {
      showActivityError(error);
    }
  }

  async function switchLibrary(library: LibraryCandidate) {
    const message = `Switch Eagle to ${library.name}?`;
    const detail = status.state === "running"
      ? "Eagle opens this library. Connected viewers return to the connect screen."
      : "Eagle opens this library.";
    const showMessageBox = globalThis.eagle?.dialog?.showMessageBox;
    try {
      const confirmed = showMessageBox
        ? (await showMessageBox({ title: DIALOG_TITLE, type: "question", message, detail, buttons: ["Cancel", "Switch"] })).response === 1
        : typeof window.confirm === "function" && window.confirm(`${message}\n${detail}`);
      if (!confirmed) return;
      // The list updates when Eagle reports the switch through onLibraryChanged.
      await managerRef.current?.switchLibrary?.(library.path);
    } catch (error) {
      setErrorMessage(error);
    }
  }

  function changeLibraryShared(library: LibraryCandidate, shared: boolean) {
    const current: SharedLibrary[] = Array.isArray(settings.sharedLibraries) ? settings.sharedLibraries : [];
    const others = current.filter((entry) => entry.path !== library.path);
    if (shared) {
      // Rechecked before saving: back to how it was, so a limited library doesn't open to everyone.
      const restored = unsharedLibrariesRef.current.get(library.path);
      unsharedLibrariesRef.current.delete(library.path);
      updateSettings({ sharedLibraries: [...others, restored ?? { name: library.name, path: library.path }] });
      return;
    }
    const entry = current.find((candidate) => candidate.path === library.path);
    if (entry) unsharedLibrariesRef.current.set(library.path, entry);
    updateSettings({ sharedLibraries: others });
  }

  function setMessage(value: string, isError = false) {
    if (isError) setSettingsExpanded(true);
    setMessageState(value);
    setMessageIsError(isError);
  }

  function setErrorMessage(error: unknown) {
    setMessage(errorMessage(error), true);
  }

  // A save refused because the file changed (another window saved): the saved settings replace the
  // form before the form is usable again. If they can't be read, the form keeps its old revision, so
  // a retry is refused again rather than saved over the other change.
  async function handleSaveError(error: unknown) {
    if (!/Settings changed on disk/.test(errorMessage(error))) {
      setErrorMessage(error);
      return;
    }
    try {
      const next = await managerRef.current?.status();
      if (!next) throw new Error("the plugin service is not available");
      installStatus(next);
      setReloadFailed(false);
      setMessage(SETTINGS_CHANGED_MESSAGE, true);
    } catch (readError) {
      setReloadFailed(true);
      setMessage(`${SETTINGS_RELOAD_FAILED_MESSAGE} ${errorMessage(readError)}`, true);
    }
  }

  // Replaces the form with settings from the service. Password drafts and their visibility belong
  // to the rows they were typed in (by index), so they never carry over to replaced rows: a draft
  // for one user must not be saved as another user's password.
  function installStatus(next: PluginStatus) {
    installCountRef.current += 1;
    setReloadFailed(false);
    formBaseRef.current = next.settings;
    // At once, for a flow that goes on before the next render (the switch's line after a rollback).
    statusRef.current = next;
    setStatus(next);
    setPasswordVisibleByIndex({});
    unsharedLibrariesRef.current.clear();
    clearUserPasswordDrafts();
  }

  function setUserPasswordDraft(index: number, value: string) {
    userPasswordsRef.current = {
      ...userPasswordsRef.current,
      [String(index)]: value,
    };
  }

  function replaceUserPasswordDrafts(nextDrafts: Record<string, string>) {
    userPasswordsRef.current = nextDrafts;
    setPasswordDraftRevision((current) => current + 1);
  }

  function clearUserPasswordDrafts() {
    replaceUserPasswordDrafts({});
  }

  // A host dialog (Eagle's message box or file picker) answers later, after other work may have
  // replaced the form. Its answer applies only to the form it was asked about: nothing installed
  // since, and nothing queued or running that could install. Otherwise it is dropped and the user
  // is told; they ask again on the form shown now.
  function askAboutForm() {
    const installs = installCountRef.current;
    return () => {
      if (busyCountRef.current === 0 && installCountRef.current === installs) return true;
      setMessage(STALE_DIALOG_MESSAGE, true);
      return false;
    };
  }

  function updateSettings(patch: PluginSettings) {
    setStatus((current) => ({
      ...current,
      settings: {
        ...(current.settings || {}),
        ...patch,
      },
    }));
  }

  function validateAuthUsers(users: AuthUser[]) {
    if (users.some((user) => !String(user.username || "").trim())) {
      setMessage("Enter a username for every user.", true);
      return false;
    }
    const duplicate = duplicateUsername(users);
    if (duplicate) {
      setMessage(`Username "${duplicate}" is already used.`, true);
      return false;
    }
    return true;
  }

  function updateAuthUser(index: number, patch: AuthUser) {
    updateAuthUsers(replaceAuthUser(authUsers, index, patch));
  }

  function updateAuthUsers(nextUsers: AuthUser[]) {
    updateSettings({ authUsers: nextUsers });
  }

  function changeLibraryUsers(library: LibraryCandidate, access: "all" | "selected", users: string[]) {
    const current: SharedLibrary[] = Array.isArray(settings.sharedLibraries) ? settings.sharedLibraries : [];
    updateSettings({
      sharedLibraries: current.map((entry) => {
        if (entry.path !== library.path) return entry;
        const { access: _access, users: _users, ...rest } = entry;
        return access === "selected" ? { ...rest, access, users } : rest;
      }),
    });
  }

  function addAuthUser() {
    updateAuthUsers([...authUsers, nextDefaultUser(authUsers)]);
  }

  async function removeAuthUser(askedIndex: number) {
    if (authUsers.length <= 1 || !authUsers[askedIndex] || removeConfirmOpenRef.current) return;
    const stillCurrent = askAboutForm();
    // The row is named by its key, so edits to other rows while the dialog is open don't move it.
    const key = authUserKey(authUsers[askedIndex]);
    removeConfirmOpenRef.current = true;
    let confirmed = false;
    try {
      confirmed = await confirmRemoveAuthUser(authUsers[askedIndex].username || `user ${askedIndex + 1}`);
    } finally {
      removeConfirmOpenRef.current = false;
    }
    if (!confirmed) return;
    if (!stillCurrent()) return;
    // Removed from the rows as they are now, not as they were when the dialog opened.
    const users = normalizedAuthUsers(statusRef.current.settings || {});
    const index = users.findIndex((user) => authUserKey(user) === key);
    if (index < 0 || users.length <= 1) return;
    const nextUsers = users.filter((_, userIndex) => userIndex !== index);
    const nextUserPasswords = removeIndexedValue(userPasswordsRef.current, index);
    setPasswordVisibleByIndex((current) => removeIndexedValue(current, index));
    replaceUserPasswordDrafts(nextUserPasswords);
    updateAuthUsers(nextUsers);
  }

  function togglePasswordVisible(index: number) {
    setPasswordVisibleByIndex((current) => ({
      ...current,
      [String(index)]: !current[String(index)],
    }));
  }

  // The power button: unsaved drafts go through the same checks as Save settings (D1, D2, D15).
  async function startOrStopServer(checked: boolean) {
    if (panelBusy()) return;
    clearCheckNote();
    if (checked) {
      const saved = await saveWithChecks({ starting: true });
      if (!saved) return;
      await startServer();
    } else {
      await runCommand(() => managerRef.current?.stop(), { action: "stopping" });
      void refreshTailscale();
    }
  }

  // Start, and D11 when another app holds the port: with forwarding on to it, Turn off is offered.
  // True when the server is running afterwards.
  async function startServer() {
    let started: PluginStatus | null | undefined = null;
    await runCommand(() => {
      const run = managerRef.current?.start();
      void Promise.resolve(run).then((value) => { started = value; }, () => {});
      return run;
    }, { action: "starting" });
    const view = await refreshTailscale();
    const result = started as PluginStatus | null;
    if (!result || result.state !== "error" || !/\bEADDRINUSE\b|port in use/i.test(result.lastError || "")) return result?.state === "running";
    const port = Number(result.port || result.settings?.port || settings.port);
    const turnOff = view?.available && FORWARDING_ON_CODES.has(view.forwarding.code) && view.forwarding.targetPort === port
      ? view.forwarding.offers.find((offer) => offer.action === "turn_off")
      : undefined;
    const choice = await ask(dialogs.d11(port, Boolean(turnOff)));
    if (choice === "turn_off" && turnOff) await runForwarding(turnOff);
    if (choice === "general") openSettingsTab("general");
    return false;
  }

  async function confirmRemoveAuthUser(username: string) {
    const message = `Remove ${username}?`;
    const detail = "The user is removed when you save settings.";
    const showMessageBox = globalThis.eagle?.dialog?.showMessageBox;
    if (!showMessageBox) {
      return typeof window.confirm === "function" && window.confirm(`${message}\n${detail}`);
    }
    try {
      // Cancel comes first so pressing Enter by accident keeps the user.
      const result = await showMessageBox({ title: DIALOG_TITLE, type: "warning", message, detail, buttons: ["Cancel", "Remove"] });
      return result.response === 1;
    } catch (error) {
      setErrorMessage(error);
      return false;
    }
  }

  // ---- Tailscale (design §6, §7, §8): the mode, the forwarding line and its dialogs ----

  /** One Eagle message box with the plugin's title; `window.confirm` is the fallback (§7). */
  async function ask<A extends string>(spec: DialogSpec<A>): Promise<A | null> {
    const showMessageBox = globalThis.eagle?.dialog?.showMessageBox;
    try {
      if (showMessageBox) {
        const { response } = await showMessageBox({ title: DIALOG_TITLE, type: spec.type, message: spec.message, detail: spec.detail, buttons: spec.buttons });
        return spec.actions[response] ?? null;
      }
      const main = spec.actions.find((action) => action !== "cancel" && action !== "close" && action !== "keep") ?? spec.actions[0];
      if (spec.actions.length === 1) return main;
      if (typeof window.confirm !== "function") return null;
      return window.confirm(`${spec.message}\n${spec.detail}`) ? main : spec.actions.find((action) => action === "keep") ?? null;
    } catch (error) {
      setErrorMessage(error);
      return null;
    }
  }

  function openSettingsTab(tab: SettingsTab) {
    setSettingsExpanded(true);
    setSettingsTab(tab);
  }

  function usersMissing() {
    return !authEnabled || authUsersMissingPassword(authUsers, userPasswordsRef.current);
  }

  // Reads Tailscale again: when the panel opens, after a save, Start or Stop, and after each action.
  async function refreshTailscale(override?: { externalUrl?: string }) {
    const forwarding = forwardingRef.current;
    if (!forwarding) return null;
    try {
      const view = await forwarding.read(override);
      if (!override) setTailscaleView(view);
      return view;
    } catch {
      return null;
    }
  }

  // Any action that clears the note also invalidates a check still in flight: its result is dropped,
  // the note and the view both (Hammer S6b-2 6).
  function clearCheckNote() {
    checkRequestRef.current += 1;
    setCheckNote(null);
  }

  /**
   * The one write of a click (§8.3) and its result, or null when it didn't run. An error is shown in
   * the panel's message line, or thrown to the caller with `rethrow` (the switch, which says it in
   * its own line; review s6e-4).
   */
  async function act(offer: Offer, { rethrow = false } = {}): Promise<ActResult | null> {
    const forwarding = forwardingRef.current;
    if (!forwarding || tailscaleBusyRef.current) return null;
    tailscaleBusyRef.current = true;
    setTailscaleBusy(true);
    try {
      const result = await forwarding.act(offer);
      setTailscaleView(result.view);
      return result;
    } catch (error) {
      if (rethrow) throw error;
      setErrorMessage(error);
      return null;
    } finally {
      tailscaleBusyRef.current = false;
      setTailscaleBusy(false);
    }
  }

  /** Why a write didn't do what the click asked, or null when it did (S6e). */
  function failureOf(offer: Offer, result: ActResult) {
    const view = result.view;
    if (result.kind === "stale" && offer.action === "turn_on" && view.available && PORT_TAKEN_CODES.has(view.forwarding.code)) return portTakenText(offer.bound.servePort);
    return actFailureText(result, offer.bound.viewerPort ?? Number(settings.port));
  }

  /** A write from a dialog or a line's link; a failure is the tab's one line. True when it did. */
  async function runForwarding(offer: Offer, key = checkKey) {
    const result = await act(offer);
    if (!result) return false;
    const failure = failureOf(offer, result);
    if (failure) setCheckNote({ text: failure, key });
    return !failure;
  }

  // A line's link (S6e, decision 19.5): Turn on where the switch is on without its forwarding,
  // Turn off for a forwarding left on, Change… (D8) for a forwarding to another port.
  async function forwardingLink(button: ForwardingButton) {
    const view = tailscaleViewRef.current;
    if (!forwardingRef.current || tailscaleBusyRef.current || switchingRef.current || !view?.available) return;
    clearCheckNote();
    let offer: Offer | undefined = button.offer;
    if (button.kind === "change") {
      const turnOff = view.forwarding.offers.find((entry) => entry.action === "turn_off");
      const move = view.forwarding.offers.find((entry) => entry.action === "move");
      const choice = await ask(dialogs.d8(lineOrigin(view, view.forwarding.servePort), view.forwarding.targetPort ?? 0, Number(settings.port), Boolean(move)));
      offer = choice === "turn_off" ? turnOff : choice === "move" ? move : undefined;
      if (!offer) return;
    } else if (offer.action === "turn_on") {
      if (await ask(dialogs.d7(view.address.origin)) !== "turn_on") return;
      if (offer.confirm === "D14" && await ask(dialogs.d14()) !== "turn_on") return;
    }
    const done = await runForwarding(offer);
    // Right after turning on: the check, which shows only a failure (decision 19.4).
    if (done && offer.action !== "turn_off" && serverState === "running") void autoCheck(checkKey);
  }

  /** The forwarding to this server is on in this read (the switch's own test, S6e). */
  function forwardedHere(view: View | null | undefined) {
    return Boolean(view?.available && (view.forwarding.code === "on" || view.forwarding.code === "on_stopped"));
  }

  /**
   * Turning Tailscale on on the verified path (S6e, decision 19.3): the switch, B2's switch and Use
   * this address. D7 (and D14) first when the forwarding is off, then the address is saved, which the
   * offer is bound to, then the one write. The switch shows on only when the forwarding is there;
   * otherwise the address goes back to `previous` and one line says why. A forwarding already on for
   * this server needs no write; any other Serve setting on the port keeps the switch as it was, and
   * the tab's line says why (review s6e-1 finding 3). `before` is a new read for `origin`.
   */
  async function turnOnWithForwarding(origin: string, before: View, previous = "") {
    if (!before.available) return;
    const line = before.forwarding;
    const viewerPort = Number(settings.port);
    const create = line.code === "off" || line.code === "null_config";
    if (!create && !(forwardedHere(before) && line.targetPort === viewerPort)) {
      // The switch's own read is the tab's line already; a new address's line is said here.
      if (previous) setCheckNote({ text: forwardingLines(before, { port: viewerPort, tailscaleOn: false })[0]?.text ?? CHANGED_MEANWHILE, key: checkKey });
      return;
    }
    if (before.address.origin !== origin) {
      setCheckNote({ text: CHANGED_MEANWHILE, key: checkKey });
      return;
    }
    if (create) {
      if (await ask(dialogs.d7(origin)) !== "turn_on") return;
      if (line.code === "null_config" && await ask(dialogs.d14()) !== "turn_on") return;
    }
    // What the click confirmed (review s6e-1 finding 1): the write after the save may go only to the
    // same account, device, name and P, to this port, from the same Serve state.
    const target: SwitchTarget = { profileId: before.identity.profileId, nodeId: before.identity.nodeId, host: before.identity.dnsName, servePort: line.servePort, viewerPort, state: create ? line.code as SwitchTarget["state"] : null };
    // B2: the save is the built-in HTTPS resolution, which also starts the server.
    const legacy = !previous && (Boolean(formBaseRef.current?.httpsEnabled) || Boolean(status.legacyHttps?.held));
    const wasRunning = serverState === "running";
    switchingRef.current = true;
    setSwitching(true);
    try {
      const patch = previous ? { externalUrl: origin } : { externalUrl: origin, host: "127.0.0.1" };
      updateSettings(patch);
      if (!await saveWithChecks({ patch, confirmed: true, own: true })) return;
      // The settings this click saved: the rollback goes only onto them, so a change made elsewhere
      // meanwhile stays, and the line says the address stays (review s6e-2 finding 1).
      const savedRevision = statusRef.current.settingsRevision;
      const failure = await establishSwitchForwarding(target);
      if (failure !== null) {
        const back = { externalUrl: previous };
        updateSettings(back);
        const restored = await saveSettings({ patch: back, scoped: true, revision: savedRevision, own: true });
        void refreshTailscale();
        // Keyed to the settings now shown, whichever save they came from; a refused rollback says
        // which address they hold (review s6e-3 finding 2).
        const shown = statusRef.current;
        const address = String(shown.settings?.externalUrl || "").trim();
        const text = restored ? failure : [failure, addressAfterRefusal(address)].filter(Boolean).join(" ");
        if (text) setCheckNote({ text, key: `${normalizeServerState(shown.state)}|${address !== ""}` });
        return;
      }
    } finally {
      switchingRef.current = false;
      setSwitching(false);
    }
    // A start the panel sees checks the connection by itself; a server already running is checked here.
    if (!wasRunning && !legacy && !previous) await startServer();
    else void autoCheck(`running|true`);
  }

  /**
   * The switch's one write, on a new read after the save: null when the forwarding is there, "" when
   * cancelled, otherwise why not. It acts only on an offer for exactly what the click confirmed
   * (`target`; Hammer S6b 1, review s6e-1 finding 1); anything else needs a new click.
   */
  async function establishSwitchForwarding(target: SwitchTarget): Promise<string | null> {
    const fresh = await refreshTailscale();
    if (!fresh?.available) return statusLine(fresh);
    const line = fresh.forwarding;
    if (!sameTarget(fresh, target)) return CHANGED_MEANWHILE;
    if (forwardedFor(fresh, target)) return null;
    const offer = line.offers.find((entry) => entry.action === "turn_on");
    if (!offer) return PORT_TAKEN_CODES.has(line.code) ? portTakenText(line.servePort) : CHANGED_MEANWHILE;
    const { bound } = offer;
    if (target.state === null || bound.profileId !== target.profileId || bound.nodeId !== target.nodeId || bound.host !== target.host
      || bound.servePort !== target.servePort || bound.viewerPort !== target.viewerPort || bound.state !== target.state) return CHANGED_MEANWHILE;
    let result: ActResult | null;
    try {
      result = await act(offer, { rethrow: true });
    } catch (error) {
      // The rollback's save clears the message line, so the switch's own line keeps it.
      return errorMessage(error);
    }
    if (!result) return "";
    if (result.kind === "done" || forwardedFor(result.view, target)) return null;
    return failureOf(offer, result) ?? CHANGED_MEANWHILE;
  }

  /** The read is for the account, device, name and P of `target`. */
  function sameTarget(view: View, target: Pick<SwitchTarget, "profileId" | "nodeId" | "host" | "servePort">) {
    return view.available && view.identity.profileId === target.profileId && view.identity.nodeId === target.nodeId
      && view.identity.dnsName === target.host && view.forwarding.servePort === target.servePort;
  }

  /** This server's forwarding for `target` is on in this read. */
  function forwardedFor(view: View, target: SwitchTarget) {
    return sameTarget(view, target) && forwardedHere(view) && view.available && view.forwarding.targetPort === target.viewerPort;
  }

  /**
   * Leaving Tailscale mode, from any entry point (the switch, Same network, an emptied address):
   * on the verified path with this server's forwarding on, D12 (unless the entry point already asked)
   * and the removal first. A removal that fails or can't be confirmed keeps Tailscale on with one
   * line (decision 19.3). D3 afterwards on the copy path or for a Terminal command. Null when
   * Tailscale stays on; otherwise whether D3 is due after the save.
   */
  async function confirmLeavingTailscale({ asked = false, view = tailscaleViewRef.current }: { asked?: boolean; view?: View | null } = {}): Promise<{ d3: boolean; servePort: number; unread: boolean } | null> {
    const servePort = configuredServePort;
    let d3 = !forwardingRef.current || !view?.available || view.forwarding.code === "foreground";
    // On the verified path a read that failed isn't the copy path: Tailscale turns off, and one line
    // says the forwarding can't be seen until Tailscale can be read again.
    const unread = Boolean(forwardingRef.current && view && !view.available && view.verified);
    if (unread) d3 = false;
    if (view?.available && FORWARDING_ON_CODES.has(view.forwarding.code)) {
      const turnOff = view.forwarding.offers.find((offer) => offer.action === "turn_off");
      if (turnOff) {
        if (!asked && await ask(dialogs.d12(lineOrigin(view, view.forwarding.servePort))) !== "turn_off") return null;
        const result = await act(turnOff);
        if (!result) return null;
        // Removed when the write says so, or when the read after it shows nothing on P for the same
        // account, device and name (review s6e-1 finding 2). Any other read keeps Tailscale on.
        const removed = result.kind === "done" || (sameTarget(result.view, turnOff.bound) && result.view.available && FORWARDING_ABSENT_CODES.has(result.view.forwarding.code));
        if (!removed) {
          setCheckNote({ text: failureOf(turnOff, result) ?? CHANGED_MEANWHILE, key: checkKey });
          return null;
        }
      }
      d3 = false;
    }
    return { d3, servePort, unread };
  }

  async function afterLeavingTailscale(leaving: { d3: boolean; servePort: number; unread: boolean }) {
    setCopySetup(false);
    void refreshTailscale();
    if (leaving.unread) setCheckNote({ text: OFF_UNREAD_MESSAGE, key: `${serverState}|false` });
    if (leaving.d3) await ask(dialogs.d3(leaving.servePort, windows ? "command window" : "Terminal window"));
  }

  /**
   * This Mac's address on 443 from a new read, for a save: the read the status line shows, made now,
   * one account, the same account and device through the read, and its name in CertDomains (review
   * s6d-1 finding 4). Null when it can't be used; the new view says why. GETs only.
   */
  async function freshTailscaleRead(): Promise<{ origin: string; view: View } | null> {
    const fresh = await refreshTailscale();
    return fresh?.available && fresh.httpsReady ? { origin: fresh.identity.origin, view: fresh } : null;
  }

  // The Tailscale switch sets the server's mode; on the verified path it also creates and removes
  // the forwarding, on its own click and after its dialog only (S6e, decision 19.3; decision 9).
  async function changeTailscaleMode(checked: boolean) {
    if (panelBusy() || tailscaleBusyRef.current) return;
    clearCheckNote();
    const view = tailscaleViewRef.current;
    if (checked) {
      // Installed but not connected, and no address typed: the status line under the switch says to
      // connect first; nothing is saved (S6c 5).
      if (!String(settings.externalUrl || "").trim() && view && !view.available && view.reason === "not_connected") return;
      if (usersMissing()) {
        if (await ask(dialogs.d1()) === "access") openSettingsTab("access");
        return;
      }
      if (publicNetwork && await ask(dialogs.d2("same_network")) !== "continue") return;
      const typed = String(settings.externalUrl || "").trim();
      // S6d 3: on the verified path the address is this Mac's Tailscale name on 443, read again now
      // (review s6d-1 finding 4) and at each start; while it can't be used, the tab says why and
      // nothing is saved.
      const read = verifiedPath ? await freshTailscaleRead() : null;
      const fresh = read?.origin ?? null;
      if (verifiedPath && !fresh) return;
      // With built-in HTTPS on (B2), the save is its resolution (S6d 3), after the same dialogs and
      // before the same write (review s6e-1 finding 3).
      if (fresh) {
        await turnOnWithForwarding(read!.origin, read!.view);
        return;
      }
      if (!typed && (httpsEnabled || status.legacyHttps?.held)) {
        // Elsewhere the address is entered in the Tailscale tab.
        await setUpTailscaleFromBanner();
        return;
      }
      const address = typed;
      if (!address) {
        // The copy path before any address (§6 step 3): this server listens on this computer only,
        // and the command is shown under the row, then the address it prints goes in General.
        if (publicNetwork) {
          const patch = { host: "127.0.0.1" };
          updateSettings(patch);
          if (!await saveSettings({ patch, scoped: true })) return;
        }
        setCopySetup(true);
        return;
      }
      const patch = { externalUrl: address, host: "127.0.0.1" };
      updateSettings(patch);
      if (!await saveWithChecks({ patch, confirmed: true })) return;
      if (serverState !== "running") await startServer();
      return;
    }
    if (copySetup && !tailscaleOn) {
      setCopySetup(false);
      return;
    }
    // A new read, so the removal is offered for what Tailscale says now.
    const current = forwardingRef.current ? await refreshTailscale() ?? undefined : undefined;
    const leaving = await confirmLeavingTailscale({ view: current });
    if (!leaving) return;
    const patch = { externalUrl: "" };
    updateSettings(patch);
    if (!await saveSettings({ patch, scoped: true })) return;
    await afterLeavingTailscale(leaving);
  }

  async function changeSameNetwork(checked: boolean) {
    if (panelBusy()) return;
    clearCheckNote();
    const patch: Record<string, unknown> = { host: checked ? "0.0.0.0" : "127.0.0.1" };
    let leaving: { d3: boolean; servePort: number; unread: boolean } | null = null;
    if (checked) {
      if (tailscaleOn || copySetup) {
        if (await ask(dialogs.d2("tailscale")) !== "continue") return;
      }
      if (await ask(dialogs.d4()) !== "turn_on") return;
      if (tailscaleOn) {
        // The same flow as turning Tailscale off: D12 for the forwarding, D3 on the copy path.
        leaving = await confirmLeavingTailscale({ asked: true });
        if (!leaving) return;
        patch.externalUrl = "";
      }
    }
    updateSettings(patch);
    if (!await saveSettings({ patch, scoped: true })) return;
    setCopySetup(false);
    if (leaving) await afterLeavingTailscale(leaving);
  }

  // "Use this address" (the verified path, a saved address for another name): this Mac's name on 443,
  // the address each start uses (S6d 3; review s6e-2 finding 2), through the switch's own transition
  // from a new read for it, so the switch never shows an address without its forwarding (S6e fix 1).
  async function useSuggestedAddress(origin: string) {
    if (panelBusy() || tailscaleBusyRef.current || !switchAvailable) return;
    clearCheckNote();
    const before = await refreshTailscale({ externalUrl: origin });
    if (!before?.available) setCheckNote({ text: statusLine(before ?? null), key: checkKey });
    else if (before.identity.origin !== origin) setCheckNote({ text: CHANGED_MEANWHILE, key: checkKey });
    else if (!before.httpsReady) setCheckNote({ text: HTTPS_OFF_TEXT, key: checkKey });
    else await turnOnWithForwarding(origin, before, savedExternalUrl);
  }

  /**
   * Save settings and every other path that saves a new address or port (the power button, Use this
   * address, D9): D1 for an address without users, D2 when Same network is on, the built-in HTTPS
   * resolution for a first address while it is on (B1, B2), D12 or D15 for the plugin's mapping, and
   * D3 when the address is emptied on the copy path (§6 "Later changes"; Hammer S6b 4, 6, 9).
   * Nothing is written to Tailscale unless a dialog's own button asks for it.
   */
  // Two typed addresses are the same when the manager reads them as one origin (a trailing dot, case,
  // :443); one it can't read is the same only as typed (review s6d-3).
  function sameAddress(a: string, b: string) {
    if (a === b) return true;
    const describe = managerRef.current?.describeAddress;
    if (!describe) return false;
    const origin = describe(a).origin;
    return origin !== "" && origin === describe(b).origin;
  }

  async function saveWithChecks({ patch = {}, starting = false, confirmed = false, hostIfNeeded, successMessage = "Saved", own = false }: { patch?: Record<string, unknown>; starting?: boolean; confirmed?: boolean; hostIfNeeded?: string; successMessage?: string; own?: boolean } = {}) {
    if (panelBusy(own)) return false;
    clearCheckNote();
    const base = formBaseRef.current || {};
    const draft = { ...settings, ...patch };
    const oldUrl = String(base.externalUrl || "").trim();
    const newUrl = String(draft.externalUrl || "").trim();
    const oldPort = Number(base.port);
    const newPort = Number(draft.port);
    const nextPatch: Record<string, unknown> = { ...patch };
    const addressChanged = !sameAddress(newUrl, oldUrl);
    if (newUrl && (addressChanged || starting) && usersMissing()) {
      if (await ask(dialogs.d1()) === "access") openSettingsTab("access");
      return false;
    }
    if (newUrl && !oldUrl && !confirmed && (draft.host || "127.0.0.1") === "0.0.0.0") {
      if (await ask(dialogs.d2("same_network")) !== "continue") return false;
      nextPatch.host = "127.0.0.1";
    } else if (newUrl && !oldUrl && hostIfNeeded) {
      nextPatch.host = hostIfNeeded;
    }
    // A first address while built-in HTTPS is on: the explicit resolution of B1 and B2 (design §5).
    if (newUrl && !oldUrl && (Boolean(base.httpsEnabled) || Boolean(status.legacyHttps?.held))) {
      if (!sameSettingsExcept(draft, base, ["externalUrl", "host"]) || Object.values(userPasswordsRef.current).some((value) => value.trim())) {
        setMessage(SAVE_OTHER_CHANGES_FIRST_MESSAGE, true);
        return false;
      }
      const revision = status.settingsRevision;
      const resolved = await runCommand(() => managerRef.current?.resolveLegacyHttps?.({ to: "tailscale", externalUrl: newUrl, revision }), { action: "restarting", savingSettings: true });
      setCopySetup(false);
      void refreshTailscale();
      return resolved;
    }
    const view = tailscaleViewRef.current;
    const mapped = forwardingRef.current && view?.available && FORWARDING_ON_CODES.has(view.forwarding.code) ? view : null;
    let leaving: { d3: boolean; servePort: number; unread: boolean } | null = null;
    if (oldUrl && !newUrl) {
      leaving = await confirmLeavingTailscale();
      if (!leaving) return false;
    } else if (mapped && mapped.available && oldUrl && addressChanged) {
      const turnOff = mapped.forwarding.offers.find((offer) => offer.action === "turn_off");
      if (turnOff) {
        const choice = await ask(dialogs.d15Address(lineOrigin(mapped, mapped.forwarding.servePort)));
        if (choice === null) return false;
        // Before the save: the offer is bound to the address saved now.
        if (choice === "turn_off") await runForwarding(turnOff);
      }
    } else if (mapped && mapped.available && Number.isInteger(newPort) && newPort !== oldPort && mapped.forwarding.targetPort === oldPort) {
      const before = mapped.forwarding.offers[0]?.bound;
      const choice = await ask(dialogs.d15Port(lineOrigin(mapped, mapped.forwarding.servePort), oldPort, newPort));
      if (choice === null) return false;
      const saved = await saveSettings({ forceSave: !starting, patch: nextPatch, successMessage: starting ? "" : successMessage, own });
      if (!saved) return false;
      // Every completed port save reads Tailscale again, so the line shows what it says now.
      const after = await refreshTailscale();
      if (choice !== "move" || !before) return true;
      // Move acts only on the mapping confirmed before the save: same account, name, port P, old
      // target and ETag, now offered to the new port. Otherwise it says why nothing moved.
      const move = after?.available ? after.forwarding.offers.find((offer) => offer.action === "move") : undefined;
      if (move && move.bound.profileId === before.profileId && move.bound.nodeId === before.nodeId && move.bound.host === before.host
        && move.bound.servePort === before.servePort && move.bound.targetPort === oldPort && move.bound.etag === before.etag && move.bound.viewerPort === newPort) {
        await runForwarding(move);
      } else {
        setMessage(MOVE_DROPPED_MESSAGE, true);
      }
      return true;
    }
    const saved = await saveSettings({ forceSave: !starting, patch: nextPatch, successMessage: starting ? "" : successMessage, own });
    if (!saved) return false;
    if (leaving) await afterLeavingTailscale(leaving);
    else if (newUrl) setCopySetup(false);
    if (!leaving) void refreshTailscale();
    return true;
  }

  // The connection check (§8.2; S6e, decision 19.4): right after turning on and at each start, for
  // the running server's own address only. Only a failure shows, as the tab's one line. An action
  // or a stop meanwhile drops its result (Hammer S6b-2 6).
  async function autoCheck(key: string) {
    const forwarding = forwardingRef.current;
    if (!forwarding) return;
    const request = checkRequestRef.current;
    if (checkedRequestRef.current === request) return;
    checkedRequestRef.current = request;
    try {
      const view = await refreshTailscale();
      if (request !== checkRequestRef.current) return;
      if (!view?.available || !view.check) {
        // Nothing could be checked: a later ask for this request may check.
        checkedRequestRef.current = -1;
        return;
      }
      const { outcome, view: next } = await forwarding.checkConnection(view.check);
      if (request !== checkRequestRef.current) return;
      setTailscaleView(next);
      const failure = checkFailureText(outcome);
      if (failure) setCheckNote({ text: failure, key });
    } catch (error) {
      if (request !== checkRequestRef.current) return;
      setCheckNote({ text: errorMessage(error), key });
    }
  }

  // B1 and B2 (§7.5; design §5): Set up Tailscale opens the Tailscale tab. The resolution comes
  // only when the user saves or accepts an address there (saveWithChecks; Hammer S6b 6).
  async function setUpTailscaleFromBanner() {
    if (usersMissing()) {
      if (await ask(dialogs.d1()) === "access") openSettingsTab("access");
      return;
    }
    if (!switchAvailable) setCopySetup(true);
    openSettingsTab("tailscale");
  }

  async function useWithoutEncryption() {
    if (panelBusy()) return;
    if (await ask(dialogs.d6()) !== "http") return;
    const revision = status.settingsRevision;
    await runCommand(() => managerRef.current?.resolveLegacyHttps?.({ to: "http", revision }), { action: "restarting", savingSettings: true });
  }

  async function openLink(url: string) {
    try {
      if (globalThis.eagle?.shell?.openExternal) {
        await globalThis.eagle.shell.openExternal(url);
        return;
      }
      window.open(url, "_blank", "noopener");
    } catch (error) {
      setPanelError({ title: "Could not open the link", message: errorMessage(error) });
    }
  }

  async function fixStartBlock(kind: StartFix) {
    if (kind === "access" || kind === "general" || kind === "tailscale") {
      openSettingsTab(kind);
      return;
    }
    const patch = { host: "127.0.0.1" };
    updateSettings(patch);
    await saveSettings({ patch, scoped: true });
  }

  async function copyText(value: string) {
    try {
      await globalThis.eagle?.clipboard?.writeText?.(value);
    } catch (error) {
      setPanelError({ title: "Could not copy the command", message: errorMessage(error) });
    }
  }

  async function copyAccessUrl() {
    if (busy || !status.url) return;
    setPanelError(null);
    try {
      if (!globalThis.eagle?.clipboard?.writeText) {
        throw new Error("Clipboard API is unavailable in this Eagle window");
      }
      await globalThis.eagle.clipboard.writeText(status.url);
      setUrlCopied(true);
    } catch (error) {
      setPanelError({ title: "Could not copy the endpoint URL", message: errorMessage(error) });
    }
  }

  async function openEndpointUrl() {
    if (busy || !status.url) return;
    setPanelError(null);
    try {
      if (globalThis.eagle?.shell?.openExternal) {
        await globalThis.eagle.shell.openExternal(status.url);
        return;
      }
      window.open(status.url, "_blank", "noopener");
    } catch (error) {
      setPanelError({ title: "Could not open the endpoint URL", message: errorMessage(error) });
    }
  }

  async function chooseHttpsFile(field: HttpsFileField) {
    const showOpenDialog = globalThis.eagle?.dialog?.showOpenDialog;
    if (!showOpenDialog) return;
    const currentPath = field === "cert" ? settings.httpsCertPath : settings.httpsKeyPath;
    const stillCurrent = askAboutForm();
    try {
      const result = await showOpenDialog({
        title: field === "cert" ? "Choose TLS certificate" : "Choose TLS private key",
        ...(currentPath ? { defaultPath: currentPath } : {}),
        filters: [
          { name: "PEM files", extensions: ["pem", "crt", "cer", "key"] },
          { name: "All files", extensions: ["*"] },
        ],
        properties: ["openFile", "showHiddenFiles"],
      });
      const filePath = result.canceled ? "" : result.filePaths[0];
      if (!filePath || !stillCurrent()) return;
      // Only the chosen field changes; other edits made while the picker was open stay.
      updateSettings(field === "cert" ? { httpsCertPath: filePath } : { httpsKeyPath: filePath });
    } catch (error) {
      setErrorMessage(error);
    }
  }

  async function openHttpsDocs() {
    setPanelError(null);
    try {
      if (globalThis.eagle?.shell?.openExternal) {
        await globalThis.eagle.shell.openExternal(HTTPS_DOCS_URL);
        return;
      }
      window.open(HTTPS_DOCS_URL, "_blank", "noopener");
    } catch (error) {
      setPanelError({ title: "Could not open the HTTPS documentation", message: errorMessage(error) });
    }
  }

  function closeWindow() {
    setPanelError(null);
    try {
      if (globalThis.eagle?.window?.hide) {
        globalThis.eagle.window.hide();
        return;
      }
      if (globalThis.eagle?.window?.close) {
        globalThis.eagle.window.close();
        return;
      }
    } catch (error) {
      setPanelError({ title: "Could not close the panel", message: errorMessage(error) });
    }
    window.close();
  }

  // `main` is the one scroller, and `relative` so absolutely positioned children (sr-only text) scroll inside it.
  return (
    <main className="relative h-screen min-h-screen w-full overflow-auto bg-[#f5f5f7] text-[#171717]">
      <header className="[-webkit-app-region:drag] sticky top-0 z-10 flex h-[46px] items-center justify-between gap-2.5 border-b border-[#e6e6e9] bg-[rgba(255,255,255,0.86)] px-3.5 backdrop-blur-xl">
        <div className="inline-flex min-w-0 items-center gap-2.5">
          <img className="block h-6 w-6 rounded-md object-cover" src={serverState === "running" ? "./assets/icon_on.svg" : "./assets/icon_off.svg"} alt="" aria-hidden="true" />
          <h1 className="m-0 text-[14px] font-semibold leading-none">Media Preview Server</h1>
        </div>
        <button className="[-webkit-app-region:no-drag] grid h-7 w-7 place-items-center rounded-full border-0 bg-transparent p-[7px] text-[#555b65] hover:bg-[#ececef] hover:text-[#171717]" type="button" aria-label="Close" title="Close" onClick={closeWindow}>
          <CloseIcon className="h-[13px] w-[13px]" />
        </button>
      </header>

      <div className="grid gap-3 p-3">
        {panelError && <ServerAlert title={panelError.title} message={panelError.message} />}
        {serverCommandError ? (
          serverCommandError.action === "starting"
            ? <ServerStartAlert message={serverCommandError.message} port={status.port || settings.port} />
            : <ServerAlert title={serverCommandError.action === "stopping" ? "Could not stop the server" : "Could not load server status"} message={serverCommandError.message} />
        ) : serverState === "error" && !busyAction ? (
          <ServerStartAlert message={status.lastError} port={status.port || settings.port} />
        ) : null}
        {reloadFailed ? (
          <div className="flex items-center justify-between gap-3 rounded-2xl border border-[#f3cdca] bg-[#fff5f4] px-4 py-3 text-[12px] text-[#8f231c]" role="alert">
            <span>Reading the saved settings failed.</span>
            <button className="h-7 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[11.5px] font-medium text-[#171717]" type="button" disabled={busy} onClick={() => void runCommand(() => managerRef.current?.status())}>Reload settings</button>
          </div>
        ) : null}
        <ServerStatusPanel
          authEnabled={authEnabled}
          formDisabled={formDisabled}
          httpsEnabled={httpsEnabled}
          publicNetwork={publicNetwork}
          qrSrc={qrSrc}
          serverState={serverState}
          settings={settings}
          sortIndex={serverState === "running" ? status.sortIndex : undefined}
          statusLabel={statusLabel}
          statusPending={busy && busyAction !== null}
          url={status.url || ""}
          urlCopied={urlCopied}
          settingsLocked={serverState === "running"}
          endpoint={endpoint}
          // S6d 1, S6e: the Tailscale switch and its lines are in Settings, Tailscale.
          endpointAction={blocked?.action ? { label: blocked.action.label, onClick: () => void fixStartBlock(blocked.action!.kind) } : null}
          qrMuted={forwardingMissing}
          showBuiltInHttps={showBuiltInHttps}
          banner={status.legacyHttps?.notice ? (
            <LegacyHttpsBanner
              notice={status.legacyHttps.notice}
              disabled={formDisabled}
              onSetUpTailscale={() => void setUpTailscaleFromBanner()}
              onUseWithoutEncryption={() => void useWithoutEncryption()}
              onClose={() => void runCommand(() => managerRef.current?.dismissLegacyHttpsNotice?.())}
            />
          ) : null}
          forwarding={statusWarning ? { text: statusWarning.text, style: statusWarning.style, button: null } : null}
          onAutoStartChange={(checked) => {
            updateSettings({ autoStart: checked });
            saveSettings({ patch: { autoStart: checked }, scoped: true });
          }}
          onCopyAccessUrl={copyAccessUrl}
          onHttpsDocsOpen={openHttpsDocs}
          onHttpsEnabledChange={(checked) => {
            if (checked && (!String(savedSettings.httpsCertPath || "").trim() || !String(savedSettings.httpsKeyPath || "").trim())) {
              setMessage(HTTPS_CERTIFICATE_REQUIRED_MESSAGE, true);
              return;
            }
            updateSettings({ httpsEnabled: checked });
            saveSettings({ patch: { httpsEnabled: checked }, scoped: true });
          }}
          onOpenEndpointUrl={openEndpointUrl}
          onPasswordProtectionChange={(checked) => {
            if (checked && authUsersMissingPassword(authUsers, userPasswordsRef.current)) {
              setMessage(AUTH_PASSWORD_REQUIRED_MESSAGE, true);
              return;
            }
            // The users belong to this switch; the rest of the form's drafts stay drafts.
            updateSettings({ authEnabled: checked });
            saveSettings({ patch: { authEnabled: checked, authUsers, sharedLibraries: settings.sharedLibraries }, scoped: true });
          }}
          onPublicNetworkChange={(checked) => void changeSameNetwork(checked)}
          onServerPowerChange={startOrStopServer}
        />

        <SettingsForm
          authEnabled={authEnabled}
          authUsers={authUsers}
          busy={busy}
          httpsEnabled={httpsEnabled}
          libraries={libraries}
          message={message}
          messageIsError={messageIsError}
          passwordDraftRevision={passwordDraftRevision}
          passwordVisibleByIndex={passwordVisibleByIndex}
          serverRunning={serverState === "running"}
          settings={settings}
          settingsExpanded={settingsExpanded}
          settingsInputDisabled={settingsInputDisabled}
          settingsTab={settingsTab}
          userPasswords={userPasswordsRef.current}
          onAddAuthUser={addAuthUser}
          onChooseHttpsFile={globalThis.eagle?.dialog?.showOpenDialog ? chooseHttpsFile : undefined}
          onCustomDomainChange={(value) => updateSettings({ customDomain: value })}
          onHttpsCertPathChange={(value) => updateSettings({ httpsCertPath: value })}
          onHttpsKeyPathChange={(value) => updateSettings({ httpsKeyPath: value })}
          onLibraryProtectionChange={(checked) => updateSettings({ libraryProtectionEnabled: checked })}
          onLibrarySharedChange={changeLibraryShared}
          onLibraryUsersChange={changeLibraryUsers}
          onSwitchLibrary={(library) => void switchLibrary(library)}
          onReloadLibraries={() => void refreshLibraries({ reportErrors: true })}
          onPortChange={(value) => updateSettings({ port: value })}
          onExperimentalSortChange={(checked) => updateSettings({ experimentalSort: checked })}
          onRemoveAuthUser={(index) => void removeAuthUser(index)}
          onSaveSettings={() => void saveWithChecks()}
          showBuiltInHttps={showBuiltInHttps}
          httpsHeld={Boolean(status.legacyHttps?.held)}
          tailscaleTab={(
            <TailscaleTab
              view={forwardingRef.current ? tailscaleView : null}
              port={tailscalePort}
              servePort={configuredServePort}
              busy={formDisabled || tailscaleBusy || switching}
              copyPath={!verifiedPath}
              showCommands={!verifiedPath && (tailscaleOn || copySetup)}
              firstRun={!tailscaleOn}
              tailscaleOn={switchOn}
              windows={windows}
              mode={{ checked: switchOn || copySetup, disabled: formDisabled || tailscaleBusy || switching, onChange: (checked) => void changeTailscaleMode(checked) }}
              showAddress={showAddress}
              // The tab's status line already says not connected or certificates off; it adds only
              // that the running server started without its address.
              problem={runningWithoutName || restartForAddress ? problemText : null}
              note={shownCheckNote?.text ?? null}
              address={{
                value: String(settings.externalUrl || ""),
                saved: savedExternalUrl,
                // The copy path saves the printed address while the server runs (§6 step 4, S6c 3).
                disabled: formDisabled || (serverState === "running" && switchAvailable),
                running: serverState === "running",
                // This Mac's name on 443, as each start uses it; a manual port is the copy path's (review s6e-2 finding 2).
                suggestion: switchAvailable && tailscaleView?.available && (!tailscaleView.addressSet || !tailscaleView.addressMatches) ? tailscaleView.identity.origin : "",
                onChange: (value) => updateSettings({ externalUrl: value }),
                onSave: () => void saveWithChecks(),
                onUseSuggestion: (origin) => void useSuggestedAddress(origin),
              }}
              onLink={(button) => void forwardingLink(button)}
              onCopyCommand={(command) => void copyText(command)}
              onOpenLink={(url) => void openLink(url)}
            />
          )}
          onSessionDurationDaysChange={(value) => updateSettings({ sessionDurationDays: value })}
          onSettingsExpandedChange={setSettingsExpanded}
          onSettingsTabChange={setSettingsTab}
          onTogglePasswordVisible={togglePasswordVisible}
          onUpdateAuthUser={updateAuthUser}
          onUserPasswordDraftChange={setUserPasswordDraft}
        />

        <AccessLogPanel
          activeClients={connectedCount}
          autoRefresh={accessLogAutoRefresh}
          blockedAddresses={settings.blockedAddresses || []}
          eventFilter={accessLogEventFilter}
          filters={accessLogFilters}
          expanded={activityExpanded}
          libraryNames={libraryNames}
          loading={accessLogLoading}
          notice={activityNotice}
          selectNotice={selectNotice}
          onDismissNotice={() => setActivityNotice(null)}
          onDismissSelectNotice={() => setSelectNotice(null)}
          range={accessLogRange}
          search={accessLogSearch}
          searchedText={accessLogSearchedText}
          summary={accessLog}
          onFiltersChange={setAccessLogFilters}
          onAutoRefreshChange={setAccessLogAutoRefresh}
          onSearchChange={setAccessLogSearch}
          onBlock={blockAddress}
          onClear={() => void clearAccessLog()}
          onEventFilterChange={setAccessLogEventFilter}
          onRefresh={() => void refreshAccessLog()}
          onUnblock={(address) => void unblockAddress(address)}
          onExpandedChange={setActivityExpanded}
          onExport={() => void exportAccessLog()}
          onRangeChange={setAccessLogRange}
          onRevealFile={globalThis.eagle?.shell?.showItemInFolder ? () => void revealAccessLogFile() : undefined}
          onSelectItem={globalThis.eagle?.item?.select ? (itemId) => void selectItemInEagle(itemId) : undefined}
        />
      </div>
    </main>
  );
}

/** The form's fields that differ from the saved settings, except those a scoped save changes. */
function draftsOutside(form: PluginSettings, saved: PluginSettings, patch: Record<string, unknown>): PluginSettings {
  const drafts: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(form), ...Object.keys(saved)])) {
    if (key in patch) continue;
    const value = (form as Record<string, unknown>)[key];
    if (JSON.stringify(value) !== JSON.stringify((saved as Record<string, unknown>)[key])) drafts[key] = value;
  }
  return drafts as PluginSettings;
}

function willRestartServer(status: PluginStatus, nextSettings: Record<string, unknown>) {
  const current = status.settings;
  if (!current || status.state !== "running") return false;
  return serverRestartSettingsChanged(current, nextSettings);
}

function normalizedAuthUsers(settings: PluginSettings): AuthUser[] {
  const users = Array.isArray(settings.authUsers) ? settings.authUsers.map(normalizeAuthUser) : [];
  if (users.length) return users;
  return [{
    username: settings.basicAuthUser || "eagle",
    passwordHash: settings.passwordHash || "",
    role: settings.authEnabled && settings.allowMetadataEditing ? "editor" : "viewer",
  }];
}

function normalizeAuthUser(user: AuthUser): AuthUser {
  const role = normalizeRole(user.role);
  return {
    username: String(user.username || "").trim(),
    passwordHash: String(user.passwordHash || ""),
    role,
    ...(role === "editor" && user.canUpload === true ? { canUpload: true } : {}),
    ...(user.rowKey === undefined ? {} : { rowKey: user.rowKey }),
  };
}

function normalizeRole(role: unknown): UserRole {
  return role === "admin" || role === "editor" ? role : "viewer";
}

function authUsersMissingPassword(users: AuthUser[], values: Record<string, string>) {
  return users.some((user, index) => !user.passwordHash && !values[String(index)]?.trim());
}

// Library access points at account rows until it is saved, then at the names those rows ended up
// with. A row that was removed drops out, which can leave a library with no users: it then stays
// limited rather than opening to everyone.
function resolveLibraryUsers(libraries: SharedLibrary[] | undefined, users: AuthUser[]) {
  const usernameByKey = new Map(users.map((user) => [authUserKey(user), user.username || ""]));
  return (Array.isArray(libraries) ? libraries : []).map((library) => library.access === "selected"
    ? { ...library, users: (library.users || []).flatMap((key) => usernameByKey.get(key) || []) }
    : library);
}

function replaceAuthUser(users: AuthUser[], index: number, patch: AuthUser) {
  return users.map((user, userIndex) => userIndex === index ? normalizeAuthUser({ ...user, ...patch, rowKey: authUserKey(user) }) : user);
}

function duplicateUsername(users: AuthUser[]) {
  const seen = new Set<string>();
  for (const user of users) {
    const username = String(user.username || "").trim().toLowerCase();
    if (!username) continue;
    if (seen.has(username)) return user.username || username;
    seen.add(username);
  }
  return "";
}

function removeIndexedValue<T>(values: Record<string, T>, removedIndex: number) {
  const next: Record<string, T> = {};
  for (const [rawIndex, value] of Object.entries(values)) {
    const index = Number.parseInt(rawIndex, 10);
    if (!Number.isInteger(index) || index === removedIndex) continue;
    next[String(index > removedIndex ? index - 1 : index)] = value;
  }
  return next;
}

function collectUserPasswords(users: AuthUser[], values: Record<string, string>) {
  const output: Record<string, string> = {};
  users.forEach((user, index) => {
    const username = String(user.username || "").trim();
    const password = values[String(index)] || "";
    if (username && password.trim()) output[username] = password;
  });
  return output;
}

let newUserRowCount = 0;

function nextDefaultUser(users: AuthUser[]): AuthUser {
  let index = users.length + 1;
  const names = new Set(users.map((user) => String(user.username || "").toLowerCase()));
  while (names.has(`viewer${index}`)) index += 1;
  newUserRowCount += 1;
  return {
    username: `viewer${index}`,
    passwordHash: "",
    role: "viewer",
    // Never reused, so a new row can't inherit a removed row's library access. No username contains NUL.
    rowKey: `\u0000new-${newUserRowCount}`,
  };
}

function normalizeServerState(value: unknown): ServerState {
  return value === "running" || value === "error" ? value : "stopped";
}

// Errors from the plugin service may come from another realm (Node's), where instanceof Error is false.
function errorMessage(error: unknown) {
  const message = error && typeof error === "object" ? (error as { message?: unknown }).message : undefined;
  return typeof message === "string" ? message : String(error);
}

function pluginRequirePath(relativePath: string) {
  const path = window.require?.("path") as { dirname: (value: string) => string; join: (...parts: string[]) => string };
  if (!path) throw new Error("Node path module is unavailable");
  const scriptUrl = document.currentScript?.getAttribute("src")
    ? new URL(document.currentScript.getAttribute("src") || "", location.href).href
    : location.href;
  let pluginDir = "";
  if (scriptUrl.startsWith("file://")) {
    pluginDir = decodeURIComponent(new URL(".", scriptUrl).pathname);
  } else {
    pluginDir = decodeURIComponent(location.pathname);
    if (!/[\\/]/.test(pluginDir.slice(-1))) pluginDir = path.dirname(pluginDir);
  }
  pluginDir = pluginDir.replace(/^[\\/]+([A-Za-z]:[\\/])/, "$1");
  return path.join(pluginDir, relativePath);
}

function titleCase(value: string) {
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
}

const root = document.querySelector("#root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

// Settings compared without the block list, which the Activity panel saves on its own.
function withoutBlockList(settings: PluginSettings) {
  const { blockedAddresses: _blockedAddresses, ...rest } = settings;
  return JSON.stringify(rest);
}

/** The two settings are the same apart from `keys` (key order ignored). */
function sameSettingsExcept(a: PluginSettings, b: PluginSettings, keys: string[]) {
  const pick = (value: PluginSettings) => (Object.keys(value) as Array<keyof PluginSettings>).filter((key) => !keys.includes(key) && key !== "blockedAddresses" && value[key] !== undefined).sort().map((key) => [key, value[key]]);
  return JSON.stringify(pick(a)) === JSON.stringify(pick(b));
}

function createNameReader(): (() => Promise<unknown>) | null {
  try {
    const module = window.require?.(pluginRequirePath("service/tailscaleForwarding.cjs")) as ForwardingModule | undefined;
    return typeof module?.createTailscaleNameReader === "function" ? module.createTailscaleNameReader() : null;
  } catch {
    return null;
  }
}

function createForwarding(manager: ServerManager): TailscaleForwarding | null {
  try {
    const module = window.require?.(pluginRequirePath("service/tailscaleForwarding.cjs")) as ForwardingModule | undefined;
    if (typeof module?.createTailscaleForwarding !== "function" || typeof module.forwardingServerFromManager !== "function" || typeof manager.whileSettled !== "function") return null;
    return module.createTailscaleForwarding({ ...module.forwardingServerFromManager(manager) });
  } catch {
    return null;
  }
}
