import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createQrDataUrl } from "./qrCode";
import { AccessLogPanel, accessLogSearchKeys, RECENT_EVENT_LIMIT } from "./components/AccessLogPanel";
import { CloseIcon } from "./components/Icons";
import { ServerAlert, ServerStartAlert } from "./components/ServerAlert";
import { ServerStatusPanel } from "./components/ServerStatusPanel";
import { TailscaleDetails } from "./components/TailscaleDetails";
import { banners, checkCaption, d10For, DIALOG_TITLE, dialogs, endpointState, httpsAddressError, startBlockedMessage, type DialogSpec, type ForwardingButton, type Route } from "./remoteAccess";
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
  signOutAllDevices?(): Promise<void>;
  resolveLegacyHttps?(input: { to: "tailscale" | "http"; externalUrl?: string; revision?: string }): Promise<PluginStatus>;
  dismissLegacyHttpsNotice?(): Promise<PluginStatus>;
}

/** The Tailscale forwarding line's service (design §8.1–§8.3); only on the plugin's switch path. */
interface TailscaleForwarding {
  read(override?: { externalUrl?: string }): Promise<View>;
  act(offer: Offer): Promise<ActResult>;
  checkConnection(offer: CheckOffer): Promise<{ outcome: CheckOutcome; view: View }>;
  refreshProbe(view: View): Promise<View>;
}

interface ForwardingModule {
  createTailscaleForwarding?: (options: Record<string, unknown>) => TailscaleForwarding;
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

const busyActionLabels = Object.freeze({ restarting: "Restarting", starting: "Starting", stopping: "Stopping" });
const AUTH_PASSWORD_REQUIRED_MESSAGE = "Enter a password for every user before enabling password protection.";
const SETTINGS_CHANGED_MESSAGE = "Settings were changed in another window. The saved settings are shown now; make your change again.";
const STALE_DIALOG_MESSAGE = "The settings were reloaded while the dialog was open, so nothing was changed. Try again on the settings shown now.";
const SETTINGS_RELOAD_FAILED_MESSAGE = "Settings were changed in another window, and reading them again failed. Reload the settings before saving.";
const HTTPS_CERTIFICATE_REQUIRED_MESSAGE = "Enter certificate and key paths before enabling HTTPS.";
const ENTER_HTTPS_ADDRESS_MESSAGE = "Enter the HTTPS address from Tailscale.";
// The display probe on the forwarding's port while the panel is open (design §7.1).
const TAILSCALE_PROBE_REFRESH_MS = 10000;
// Remembers the first Turn on forwarding (D7) on this Mac.
const TAILSCALE_SWITCH_CONFIRMED_KEY = "mediaPreviewServer.tailscaleSwitchConfirmed";
const FORWARDING_ON_CODES = new Set(["on", "on_stopped", "on_listener"]);
// Port P taken in Serve: D9 after a Turn on that found it used (§7.5).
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
  const busy = busyCount > 0;
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const [serverCommandError, setServerCommandError] = useState<{ action: BusyAction | null; message: string } | null>(null);
  const forwardingRef = useRef<TailscaleForwarding | null>(null);
  const [tailscaleView, setTailscaleView] = useState<View | null>(null);
  const tailscaleViewRef = useRef<View | null>(null);
  tailscaleViewRef.current = tailscaleView;
  const [tailscaleBusy, setTailscaleBusy] = useState(false);
  const tailscaleBusyRef = useRef(false);
  const [checkNote, setCheckNote] = useState<{ isError: boolean; text: string } | null>(null);
  const [reloadFailed, setReloadFailed] = useState(false);
  const [panelError, setPanelError] = useState<{ title: string; message: string } | null>(null);
  const [message, setMessageState] = useState("");
  const [messageIsError, setMessageIsError] = useState(false);
  const [urlCopied, setUrlCopied] = useState(false);
  const [passwordVisibleByIndex, setPasswordVisibleByIndex] = useState<Record<string, boolean>>({});
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("connection");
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
  // Tailscale mode is a saved HTTPS address (design §4.1).
  const tailscaleOn = String(settings.externalUrl || "").trim() !== "";
  const switchAvailable = Boolean(forwardingRef.current && tailscaleView?.available);
  const windows = typeof navigator !== "undefined" && /Win/i.test(navigator.platform || "");
  const startBlock = serverState === "running" ? null : status.startBlock ?? null;
  const blocked = startBlock ? startBlockedMessage(startBlock.code) : null;
  const route: Route = tailscaleOn ? "tailscale" : httpsEnabled ? "https" : publicNetwork ? "lan" : "local";
  const endpoint = endpointState({ state: serverState, route, url: status.url || "", externalOrigin: tailscaleOn ? status.url || "" : "", blocked: blocked?.message ?? null });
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
      const runtime = window.require(runtimePath) as { createServerManager: () => ServerManager };
      managerRef.current = runtime.createServerManager();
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

  // The display probe every 10 s while the panel is open and the line points at a port (§7.1).
  const probeTarget = tailscaleView?.available ? tailscaleView.forwarding.targetPort : null;
  useEffect(() => {
    if (probeTarget === null) return;
    const timer = window.setInterval(() => {
      const current = tailscaleViewRef.current;
      const forwarding = forwardingRef.current;
      if (document.visibilityState !== "visible" || !current || !forwarding || tailscaleBusyRef.current) return;
      void forwarding.refreshProbe(current).then((next) => {
        if (tailscaleViewRef.current === current) setTailscaleView(next);
      }).catch(() => {});
    }, TAILSCALE_PROBE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [probeTarget]);

  useEffect(() => {
    if (!checkNote || checkNote.isError) return;
    const timer = window.setTimeout(() => setCheckNote(null), 3000);
    return () => window.clearTimeout(timer);
  }, [checkNote]);

  // Uses only refs and the state setter, so the library-change listener registered once can call it.
  async function refreshSortIndexStatus() {
    try {
      const next = await managerRef.current?.status();
      if (next) setStatus((current) => ({ ...current, sortIndex: next.sortIndex }));
    } catch {
      // The bar keeps its last value until the next check.
    }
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

  async function saveSettings({ forceSave = false, restartRunning = true, patch = {}, passwordDrafts = userPasswordsRef.current, successMessage = "" }: { forceSave?: boolean; passwordDrafts?: Record<string, string>; restartRunning?: boolean; patch?: Record<string, unknown>; successMessage?: string } = {}) {
    // A save is built from the form as shown, so it may start only when no command is queued that
    // could replace the form first (the queue is empty whenever the count is zero).
    if (busyCountRef.current > 0) return false;
    const effectiveAuthUsers = Array.isArray(patch.authUsers)
      ? patch.authUsers.map((user) => normalizeAuthUser(user as AuthUser))
      : authUsers;
    if (!validateAuthUsers(effectiveAuthUsers)) return false;
    const nextAuthEnabled = Boolean(patch.authEnabled ?? authEnabled);
    const nextHttpsEnabled = Boolean(patch.httpsEnabled ?? httpsEnabled);
    const nextHost = String(patch.host ?? settings.host ?? "127.0.0.1").trim() || "127.0.0.1";
    const nextHttpsCertPath = String(patch.httpsCertPath ?? settings.httpsCertPath ?? "").trim();
    const nextHttpsKeyPath = String(patch.httpsKeyPath ?? settings.httpsKeyPath ?? "").trim();
    if (nextAuthEnabled && authUsersMissingPassword(effectiveAuthUsers, passwordDrafts)) {
      setMessage(AUTH_PASSWORD_REQUIRED_MESSAGE, true);
      return false;
    }
    if (nextHttpsEnabled && (!nextHttpsCertPath || !nextHttpsKeyPath)) {
      setMessage(HTTPS_CERTIFICATE_REQUIRED_MESSAGE, true);
      return false;
    }
    const payload: Record<string, unknown> = {
      customDomain: settings.customDomain || "",
      autoStart: settings.autoStart,
      host: nextHost,
      httpsCertPath: settings.httpsCertPath || "",
      httpsEnabled: nextHttpsEnabled,
      httpsKeyPath: settings.httpsKeyPath || "",
      port: settings.port || 41532,
      sessionDurationDays: settings.sessionDurationDays || 7,
      libraryProtectionEnabled: Boolean(settings.libraryProtectionEnabled),
      experimentalSort: Boolean(settings.experimentalSort),
      externalUrl: String(settings.externalUrl || "").trim(),
      trustForwardedFor: Boolean(settings.trustForwardedFor),
      ...patch,
      // Row keys end here: library access is saved by username, and the keys themselves never are.
      sharedLibraries: resolveLibraryUsers((patch.sharedLibraries ?? settings.sharedLibraries) as SharedLibrary[] | undefined, effectiveAuthUsers),
      authEnabled: nextAuthEnabled,
      authUsers: effectiveAuthUsers.map(({ rowKey: _rowKey, ...user }) => user),
    };
    // The form sends every field, so it may be saved only onto the settings it was filled from;
    // after a change in another window (the standalone panel) the save is refused instead.
    if (status.settingsRevision) payload.revision = status.settingsRevision;
    const cleanUserPasswords = collectUserPasswords(effectiveAuthUsers, passwordDrafts);
    const hasUserPasswords = Object.keys(cleanUserPasswords).length > 0;
    if (hasUserPasswords) {
      payload.userPasswords = cleanUserPasswords;
    }
    if (!forceSave && !hasUserPasswords && !settingsPayloadChanged(settings, payload)) {
      setMessage(successMessage);
      return true;
    }

    // Every save, including the one before a Start, runs as a command: the form is busy until the
    // save and any re-read of the saved settings are done, so it is never editable on settings
    // that are being replaced.
    const previousStatus = status;
    const restarting = restartRunning && willRestartServer(status, payload);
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

  async function startOrStopServer(checked: boolean) {
    if (busyCountRef.current > 0) return;
    if (checked) {
      const saved = await saveSettings({ restartRunning: false });
      if (!saved) return;
      await startServer();
    } else {
      await runCommand(() => managerRef.current?.stop(), { action: "stopping" });
      void refreshTailscale();
    }
  }

  // Start, and D11 when another app holds the port: with forwarding on to it, Turn off is offered.
  async function startServer() {
    let started: PluginStatus | null | undefined = null;
    await runCommand(() => {
      const run = managerRef.current?.start();
      void Promise.resolve(run).then((value) => { started = value; }, () => {});
      return run;
    }, { action: "starting" });
    const view = await refreshTailscale();
    const result = started as PluginStatus | null;
    if (!result || result.state !== "error" || !/\bEADDRINUSE\b|port in use/i.test(result.lastError || "")) return;
    const port = Number(result.port || result.settings?.port || settings.port);
    const turnOff = view?.available && FORWARDING_ON_CODES.has(view.forwarding.code) && view.forwarding.targetPort === port
      ? view.forwarding.offers.find((offer) => offer.action === "turn_off")
      : undefined;
    const choice = await ask(dialogs.d11(port, Boolean(turnOff)));
    if (choice === "turn_off" && turnOff) await runForwarding(turnOff);
    if (choice === "connection") openSettingsTab("connection");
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

  function confirmedBefore() {
    try {
      return window.localStorage?.getItem(TAILSCALE_SWITCH_CONFIRMED_KEY) === "1";
    } catch {
      return false;
    }
  }

  function rememberConfirmed() {
    try {
      window.localStorage?.setItem(TAILSCALE_SWITCH_CONFIRMED_KEY, "1");
    } catch {
      // D7 is asked again next time.
    }
  }

  // A button on the forwarding line, or the same choice again from a dialog (§7.1, §7.5).
  async function forwardingButton(button: ForwardingButton, view: View | null = tailscaleViewRef.current) {
    if (!forwardingRef.current || tailscaleBusyRef.current || !view?.available) return;
    let offer: Offer | undefined = button.offer;
    if (button.kind === "change") {
      const turnOff = view.forwarding.offers.find((entry) => entry.action === "turn_off");
      const move = view.forwarding.offers.find((entry) => entry.action === "move");
      const choice = await ask(dialogs.d8(view.address.origin, view.forwarding.targetPort ?? 0, Number(settings.port), Boolean(move)));
      offer = choice === "turn_off" ? turnOff : choice === "move" ? move : undefined;
      if (!offer) return;
    } else if (offer.action === "turn_on") {
      if (!confirmedBefore()) {
        if (await ask(dialogs.d7(view.address.origin, offer.bound.servePort, offer.bound.viewerPort ?? Number(settings.port))) !== "turn_on") return;
        rememberConfirmed();
      }
      if (offer.confirm === "D14" && await ask(dialogs.d14()) !== "turn_on") return;
    }
    await runForwarding(offer);
  }

  // The one write of a click (§8.3), then what it found: the line, D9, the same dialog again, or D10.
  async function runForwarding(offer: Offer, { again = false } = {}) {
    const forwarding = forwardingRef.current;
    if (!forwarding || tailscaleBusyRef.current) return;
    tailscaleBusyRef.current = true;
    setTailscaleBusy(true);
    let result: ActResult;
    try {
      result = await forwarding.act(offer);
    } catch (error) {
      setErrorMessage(error);
      return;
    } finally {
      tailscaleBusyRef.current = false;
      setTailscaleBusy(false);
    }
    setTailscaleView(result.view);
    if (result.kind === "stale") {
      const view = result.view;
      if (offer.action === "turn_on" && view.available && PORT_TAKEN_CODES.has(view.forwarding.code)) {
        await portTaken(offer.bound.host, offer.bound.servePort);
        return;
      }
      if (result.reoffer && result.reoffer.confirm && !again) {
        await forwardingButton({ label: "", kind: result.reoffer.confirm === "D8" ? "change" : "turn_on", offer: result.reoffer }, view);
      }
      return;
    }
    const spec = d10For(result, offer.bound.viewerPort ?? Number(settings.port));
    if (!spec || await ask(spec) !== "try_again") return;
    // Try again is a new click: a new read and a new offer, never the old one.
    const fresh = await refreshTailscale();
    if (!fresh?.available) return;
    const line = [fresh.forwarding, ...fresh.alsoForwarded.map((entry) => ({ servePort: entry.servePort, offers: entry.offer ? [entry.offer] : [] }))]
      .find((candidate) => candidate.servePort === offer.bound.servePort);
    const next = line?.offers.find((entry) => entry.action === offer.action);
    if (next) await forwardingButton({ label: "", kind: next.confirm === "D8" ? "change" : next.action === "turn_off" ? "turn_off" : "turn_on", offer: next }, fresh);
  }

  // D9: port P is used in Tailscale Serve. Use port 8443 only when it is free there (§7.5).
  async function portTaken(host: string, servePort: number) {
    let free8443 = false;
    if (servePort !== 8443) {
      const other = await refreshTailscale({ externalUrl: `https://${host}:8443` });
      free8443 = Boolean(other?.available && other.forwarding.code === "off");
    }
    if (await ask(dialogs.d9(servePort, free8443)) !== "use_8443") return;
    const patch = { externalUrl: `https://${host}:8443` };
    updateSettings(patch);
    if (await saveSettings({ patch })) void refreshTailscale();
  }

  // The Tailscale switch sets the server's mode only; it never writes Tailscale settings (§7.1).
  async function changeTailscaleMode(checked: boolean) {
    if (busyCountRef.current > 0 || tailscaleBusyRef.current) return;
    const view = tailscaleViewRef.current;
    if (checked) {
      if (publicNetwork && await ask(dialogs.d2("same_network")) !== "continue") return;
      if (usersMissing()) {
        if (await ask(dialogs.d1()) === "access") openSettingsTab("access");
        return;
      }
      const address = String(settings.externalUrl || "").trim() || (forwardingRef.current && view?.available ? view.address.origin : "");
      if (!address) {
        // The copy path: the address comes from the command's output (§6 step 4).
        updateSettings({ host: "127.0.0.1" });
        openSettingsTab("connection");
        setMessage(ENTER_HTTPS_ADDRESS_MESSAGE, true);
        return;
      }
      const patch = { externalUrl: address, host: "127.0.0.1" };
      updateSettings(patch);
      if (!await saveSettings({ patch })) return;
      if (serverState !== "running") await startServer();
      else void refreshTailscale();
      return;
    }
    let copyPath = !forwardingRef.current || !view?.available;
    if (view?.available && FORWARDING_ON_CODES.has(view.forwarding.code)) {
      const turnOff = view.forwarding.offers.find((offer) => offer.action === "turn_off");
      if (turnOff) {
        const choice = await ask(dialogs.d12(view.address.origin, view.forwarding.targetPort ?? Number(settings.port)));
        if (choice === null) return;
        if (choice === "turn_off") await runForwarding(turnOff);
      }
      copyPath = false;
    }
    const servePort = servePortOf(settings.externalUrl);
    const patch = { externalUrl: "" };
    updateSettings(patch);
    if (!await saveSettings({ patch })) return;
    void refreshTailscale();
    if (copyPath) await ask(dialogs.d3(servePort, windows ? "command window" : "Terminal window"));
  }

  async function changeSameNetwork(checked: boolean) {
    if (busyCountRef.current > 0) return;
    const patch: Record<string, unknown> = { host: checked ? "0.0.0.0" : "127.0.0.1" };
    if (checked) {
      if (tailscaleOn) {
        if (await ask(dialogs.d2("tailscale")) !== "continue") return;
        patch.externalUrl = "";
      }
      if (await ask(dialogs.d4()) !== "turn_on") return;
    }
    updateSettings(patch);
    await saveSettings({ patch });
  }

  // "Use this address": the suggestion from Tailscale, saved (writes need it saved, §8.3).
  async function useSuggestedAddress(origin: string) {
    if (usersMissing()) {
      if (await ask(dialogs.d1()) === "access") openSettingsTab("access");
      return;
    }
    const patch = { externalUrl: origin, host: "127.0.0.1" };
    updateSettings(patch);
    if (await saveSettings({ patch })) void refreshTailscale();
  }

  // Save settings, with D1 for a new address without users and D15 when the plugin's mapping
  // points at the old port or address (§6 "Later changes").
  async function saveFromForm() {
    if (busyCountRef.current > 0) return;
    const base = formBaseRef.current || {};
    const oldUrl = String(base.externalUrl || "").trim();
    const newUrl = String(settings.externalUrl || "").trim();
    const oldPort = Number(base.port);
    const newPort = Number(settings.port);
    if (newUrl && newUrl !== oldUrl && usersMissing()) {
      if (await ask(dialogs.d1()) === "access") openSettingsTab("access");
      return;
    }
    const view = tailscaleViewRef.current;
    const mapped = forwardingRef.current && view?.available && FORWARDING_ON_CODES.has(view.forwarding.code) ? view : null;
    if (mapped && mapped.available && oldUrl && newUrl !== oldUrl) {
      const turnOff = mapped.forwarding.offers.find((offer) => offer.action === "turn_off");
      if (turnOff) {
        const choice = await ask(dialogs.d15Address(mapped.address.origin));
        if (choice === null) return;
        // Before the save: the offer is bound to the address saved now.
        if (choice === "turn_off") await runForwarding(turnOff);
      }
    } else if (mapped && mapped.available && Number.isInteger(newPort) && newPort !== oldPort && mapped.forwarding.targetPort === oldPort) {
      const before = mapped.forwarding.offers[0]?.bound;
      const choice = await ask(dialogs.d15Port(mapped.address.origin, oldPort, newPort));
      if (choice === null) return;
      const saved = await saveSettings({ forceSave: true, successMessage: "Saved" });
      if (!saved || choice !== "move" || !before) return;
      // The read after the save must be the mapping confirmed before it: same account, name, port P,
      // old target and ETag, now offered to the new port.
      const after = await refreshTailscale();
      const move = after?.available ? after.forwarding.offers.find((offer) => offer.action === "move") : undefined;
      if (move && move.bound.profileId === before.profileId && move.bound.nodeId === before.nodeId && move.bound.host === before.host
        && move.bound.servePort === before.servePort && move.bound.targetPort === oldPort && move.bound.etag === before.etag && move.bound.viewerPort === newPort) {
        await runForwarding(move);
      }
      return;
    }
    if (await saveSettings({ forceSave: true, successMessage: "Saved" })) void refreshTailscale();
  }

  async function checkConnection() {
    const forwarding = forwardingRef.current;
    const view = tailscaleViewRef.current;
    if (!forwarding || !view?.available || !view.check) return;
    setCheckNote(null);
    try {
      const { outcome, view: next } = await forwarding.checkConnection(view.check);
      setTailscaleView(next);
      setCheckNote({ isError: outcome !== "ok", text: checkCaption(outcome) });
    } catch (error) {
      setCheckNote({ isError: true, text: errorMessage(error) });
    }
  }

  async function signOutAll() {
    if (await ask(dialogs.d5()) !== "sign_out") return;
    try {
      await managerRef.current?.signOutAllDevices?.();
      setMessage("Signed out all devices.");
    } catch (error) {
      setErrorMessage(error);
    }
  }

  // B1 and B2 (§7.5; design §5).
  async function setUpTailscaleFromBanner() {
    if (usersMissing()) {
      if (await ask(dialogs.d1()) === "access") openSettingsTab("access");
      return;
    }
    const view = tailscaleViewRef.current;
    const address = String(settings.externalUrl || "").trim() || (view?.available ? view.address.origin : "");
    if (!address) {
      openSettingsTab("connection");
      setMessage(ENTER_HTTPS_ADDRESS_MESSAGE, true);
      return;
    }
    const revision = status.settingsRevision;
    await runCommand(() => managerRef.current?.resolveLegacyHttps?.({ to: "tailscale", externalUrl: address, revision }), { action: "restarting", savingSettings: true });
    void refreshTailscale();
  }

  async function useWithoutEncryption() {
    if (await ask(dialogs.d6()) !== "http") return;
    const revision = status.settingsRevision;
    await runCommand(() => managerRef.current?.resolveLegacyHttps?.({ to: "http", revision }), { action: "restarting", savingSettings: true });
  }

  async function fixStartBlock(kind: "access" | "connection" | "loopback" | "same_network_off") {
    if (kind === "access" || kind === "connection") {
      openSettingsTab(kind);
      return;
    }
    const patch = { host: "127.0.0.1" };
    updateSettings(patch);
    await saveSettings({ patch });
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
          endpointAction={blocked?.action
            ? { label: blocked.action.label, onClick: () => void fixStartBlock(blocked.action!.kind) }
            : serverState === "running" && tailscaleOn
              ? tailscaleView?.available && tailscaleView.check
                ? { label: "Check connection", disabled: tailscaleBusy, onClick: () => void checkConnection() }
                : { label: "Open in browser", onClick: () => void openEndpointUrl() }
              : null}
          endpointNote={checkNote}
          banner={status.legacyHttps?.notice ? (
            <LegacyHttpsBanner
              notice={status.legacyHttps.notice}
              disabled={formDisabled}
              onSetUpTailscale={() => void setUpTailscaleFromBanner()}
              onUseWithoutEncryption={() => void useWithoutEncryption()}
              onClose={() => void runCommand(() => managerRef.current?.dismissLegacyHttpsNotice?.())}
            />
          ) : null}
          tailscale={{
            checked: tailscaleOn,
            onChange: (checked) => void changeTailscaleMode(checked),
            details: (
              <TailscaleDetails
                view={forwardingRef.current ? tailscaleView : null}
                port={Number(settings.port) || 41532}
                servePort={servePortOf(settings.externalUrl)}
                busy={formDisabled || tailscaleBusy}
                copyPath={!switchAvailable}
                showCommands={!switchAvailable && tailscaleOn}
                windows={windows}
                onButton={(button) => void forwardingButton(button)}
                onCopyCommand={(command) => void copyText(command)}
              />
            ),
          }}
          onAutoStartChange={(checked) => {
            updateSettings({ autoStart: checked });
            saveSettings({ patch: { autoStart: checked } });
          }}
          onCopyAccessUrl={copyAccessUrl}
          onHttpsDocsOpen={openHttpsDocs}
          onHttpsEnabledChange={(checked) => {
            if (checked && (!String(settings.httpsCertPath || "").trim() || !String(settings.httpsKeyPath || "").trim())) {
              setMessage(HTTPS_CERTIFICATE_REQUIRED_MESSAGE, true);
              return;
            }
            updateSettings({ httpsEnabled: checked });
            saveSettings({ patch: { httpsEnabled: checked } });
          }}
          onOpenEndpointUrl={openEndpointUrl}
          onPasswordProtectionChange={(checked) => {
            if (checked && authUsersMissingPassword(authUsers, userPasswordsRef.current)) {
              setMessage(AUTH_PASSWORD_REQUIRED_MESSAGE, true);
              return;
            }
            const patch = { authEnabled: checked };
            updateSettings(patch);
            saveSettings({ patch });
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
          onSaveSettings={() => void saveFromForm()}
          onSignOutAll={() => void signOutAll()}
          onTrustForwardedForChange={(checked) => updateSettings({ trustForwardedFor: checked })}
          httpsHeld={Boolean(status.legacyHttps?.held)}
          tailscaleSection={(
            <TailscaleAddressSection
              value={String(settings.externalUrl || "")}
              disabled={settingsInputDisabled}
              tailscaleOn={tailscaleOn}
              suggestion={switchAvailable && tailscaleView?.available && !tailscaleView.addressSet ? tailscaleView.address.origin : ""}
              switchPath={switchAvailable}
              onChange={(value) => updateSettings({ externalUrl: value })}
              onUseSuggestion={(origin) => void useSuggestedAddress(origin)}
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

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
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

/** P of a saved address: 443 without a port (§7.4). */
function servePortOf(externalUrl: unknown) {
  const match = /^https:\/\/[^/:?#]+:(\d+)\/?$/i.exec(String(externalUrl || "").trim());
  return match ? Number(match[1]) : 443;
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

const bannerButtonClassName = "h-7 rounded-lg border border-[#e1e2e6] bg-white px-2.5 text-[11.5px] font-medium text-[#171717] hover:bg-[#f4f4f6] disabled:cursor-not-allowed disabled:opacity-45";

/** B1 (the removal release, held) and B2 (this release), design §7.5. */
function LegacyHttpsBanner({ notice, disabled, onSetUpTailscale, onUseWithoutEncryption, onClose }: {
  notice: "removal_warning" | "removed";
  disabled: boolean;
  onSetUpTailscale: () => void;
  onUseWithoutEncryption: () => void;
  onClose: () => void;
}) {
  const removed = notice === "removed";
  return (
    <div className="mb-3 grid gap-2 rounded-xl border border-[#f5dfa8] bg-[#fffaeb] px-3 py-2.5 text-[12px] text-[#8a5a00]" role="note" data-testid={removed ? "bannerB1" : "bannerB2"}>
      <span>{removed ? banners.b1.message : banners.b2.message}</span>
      {removed ? <span>{banners.b1.detail}</span> : null}
      <div className="flex flex-wrap gap-2">
        <button className={bannerButtonClassName} type="button" disabled={disabled} onClick={onSetUpTailscale}>Set up Tailscale</button>
        {removed ? <button className={bannerButtonClassName} type="button" disabled={disabled} onClick={onUseWithoutEncryption}>Use without encryption…</button> : null}
        <button className={bannerButtonClassName} type="button" disabled={disabled} onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

/** Connection → Tailscale → HTTPS address (§7.2, §7.3). */
function TailscaleAddressSection({ value, disabled, tailscaleOn, suggestion, switchPath, onChange, onUseSuggestion }: {
  value: string;
  disabled: boolean;
  tailscaleOn: boolean;
  suggestion: string;
  switchPath: boolean;
  onChange: (value: string) => void;
  onUseSuggestion: (origin: string) => void;
}) {
  const error = httpsAddressError(value, tailscaleOn);
  return (
    <div className="grid gap-1.5 border-b border-[#efeff1] py-2.5" data-testid="httpsAddressSection">
      <label className="text-[12px] font-semibold text-[#171717]" htmlFor="externalUrlInput">HTTPS address</label>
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
      {suggestion ? (
        <span className="flex flex-wrap items-center gap-2 text-[11px] text-[#5f6670]">
          {suggestion}
          <button className={bannerButtonClassName} type="button" disabled={disabled} onClick={() => onUseSuggestion(suggestion)}>Use this address</button>
        </span>
      ) : null}
      <span className="text-[11px] leading-snug text-[#7a808a]">
        {switchPath
          ? "Tailscale forwards your address to this server's port. It stays on when the server stops, until you turn it off."
          : "Paste the https://….ts.net address that tailscale serve printed."}
      </span>
    </div>
  );
}
