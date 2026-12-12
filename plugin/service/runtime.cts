const { readFile, stat, writeFile } = require("fs").promises;
const { createHash, pbkdf2Sync, randomBytes } = require("crypto");
const { dirname, join } = require("path");
const { homedir, networkInterfaces } = require("os");
const { createEagleLibrarySwitcher } = require("./eagleClient.cjs");
const { BYTES_PER_MB } = require("./upload.cjs");
const { createViewerServer } = require("./viewerServer.cjs");
const { FORWARDED_FOR_IGNORED, accessLogCsv, createAccessLog } = require("./accessLog.cjs");
const { normalizeBlockedAddress, normalizeBlockedAddresses } = require("./addressBlockList.cjs");
const { serverRestartSettingsChanged } = require("./settingsChange.cjs");
const { normalizeCustomDomain } = require("./customDomain.cjs");
const { libraryIdFor, libraryNameFromPath, libraryPathKey, normalizeSharedLibraries } = require("./libraryAccess.cjs");
const { StartBlockedError, planServer, startBlock } = require("./startPlan.cjs");
const { resolveAuthUsers } = require("./auth.cjs");
const { externalUrlIsSet, isTailscaleHost, normalizeExternalUrl } = require("./externalUrl.cjs");
const { SettingsBusyError, epochPathFor, newEpoch, resolveSettingsPath, withSettingsLock, writeFileAtomic } = require("./settingsLock.cjs");
const { LEGACY_HTTPS_FIELDS, isLegacyHttpsNotice, legacyHttpsNotice, legacyHttpsResolutionChange, legacyHttpsResolutionRefusal, legacyHttpsStatus, legacyHttpsValue, legacyResolutionBlocked } = require("./legacyHttps.cjs");

import type { StartBlock } from "./startPlan.cjs";
import type { LegacyHttpsNotice, LegacyHttpsResolution, LegacyHttpsValue } from "./legacyHttps.cjs";

type ServerStatus = "error" | "running" | "stopped";
/** "blocked": the start check refused the settings; nothing was started. */
type ManagerState = ServerStatus | "blocked";
type UserRole = "admin" | "editor" | "viewer";

interface AuthUser {
  canUpload?: boolean;
  passwordHash: string;
  role: UserRole;
  username: string;
}

interface SharedLibrary {
  /** "selected" limits the library to `users`; absent means every signed-in user. */
  access?: "selected";
  name: string;
  path: string;
  users?: string[];
}

interface BlockedAddress {
  address: string;
  addedAt: number;
}

export interface PluginSettings {
  blockedAddresses: BlockedAddress[];
  customDomain: string;
  /** The Tailscale HTTPS address as typed. Kept even when invalid; the start check refuses it. */
  externalUrl: string;
  allowMetadataEditing: boolean;
  authUsers: AuthUser[];
  autoStart: boolean;
  authEnabled: boolean;
  basicAuthUser: string;
  host: string;
  httpsEnabled: boolean;
  /** Read from the stored httpsEnabled, never written: "invalid" for a value like "false". */
  legacyHttps: LegacyHttpsValue;
  /** The built-in HTTPS notice the admin closed, or "". Closing never resolves the hold. */
  legacyHttpsNoticeDismissed: LegacyHttpsNotice | "";
  lastServerStatus: ServerStatus;
  libraryProtectionEnabled: boolean;
  passwordHash: string;
  port: number;
  sessionDurationDays: number;
  sessionSecret: string;
  settingsVersion: number;
  sharedLibraries: SharedLibrary[];
  trustForwardedFor: boolean;
  experimentalSort: boolean;
  uploadMaxSizeMB: number;
  uploadTimeoutMinutes: number;
}

export type SettingsInput = Partial<Omit<PluginSettings, "port">> & {
  port?: unknown;
  userPasswords?: unknown;
};

/**
 * How a write treats the removed built-in HTTPS. Its fields are read-only: kept as stored, never
 * validated, their files never read. Only a resolution changes them, and it also signs everyone out
 * with a new epoch.
 */
interface LegacyHttpsWrite {
  resolveLegacyHttps?: boolean;
}

type SaveOptions = LegacyHttpsWrite & { revision?: string };
type LegacyHttpsField = "httpsEnabled" | "httpsCertPath" | "httpsKeyPath";

/** A change to save: the fields to set, or computed under the lock from the file's settings. */
type SettingsChange = SettingsInput | ((current: PluginSettings) => SettingsInput | null);

interface SettingsStore {
  filePath?: string;
  ensureEpoch?(): Promise<string>;
  /** The `.epoch` file a viewer reads its sessions' epoch from. */
  epochFile?(): Promise<string>;
  /** Sign out all devices: a new epoch under the lock. */
  rotateEpoch?(): Promise<string>;
  load(): Promise<PluginSettings>;
  save(input?: SettingsChange, options?: SaveOptions): Promise<PluginSettings>;
  /** The settings as the file holds them, never writing; null when it must first be created or migrated. */
  peek?(): Promise<PluginSettings | null>;
  revisionFor?(settings: PluginSettings): string | undefined;
  /** Runs `task` with the file's settings under the settings lock, held until it returns. */
  whileLocked?<T>(task: (settings: PluginSettings) => Promise<T>): Promise<T>;
}

interface LanAddress {
  address: string;
  label: string;
}

interface ViewerStatus {
  host: string;
  lastError?: string;
  port: number;
  /** Present only when Advanced Sort is on. */
  sortIndex?: { loaded: number; status: string; total: number } | null;
  state: string;
}

interface ManagedViewer {
  beginConnectionCheck?(): { challenge: string; accepted(): boolean; cancel(): void } | null;
  discardConnectionCheck?(): void;
  notifyLibraryChanged?(): void;
  refreshSessionEpoch?(): void;
  openLibraryId?(): Promise<string>;
  setBlockedAddresses?(addresses: BlockedAddress[]): void;
  start(): Promise<unknown>;
  stop(): Promise<unknown>;
  status(): ViewerStatus;
}

interface LibraryListInput {
  /** The library open in Eagle, from the plugin API (`eagle.library`). */
  current?: { name?: unknown; path?: unknown } | null;
  /** Eagle's user data folder (`eagle.app.getPath("userData")`), which holds its `Settings` file. */
  userDataPath?: unknown;
}

interface LibraryCandidate extends SharedLibrary {
  current: boolean;
  id: string;
  shared: boolean;
}

type AccessLog = ReturnType<typeof createAccessLog>;

/** What a start read about this Mac's Tailscale name (tailscaleForwarding's NameRead). */
type TailscaleNameRead =
  | { kind: "name"; dnsName: string; origin: string }
  | { kind: "unusable"; reason: string }
  | { kind: "copy"; reason: string };

interface ServerManagerOptions {
  /**
   * Reads this Mac's Tailscale name at each start (read-only, the plugin's verified access).
   * The plugin window passes it; the standalone panel and the CLI don't, and use the saved address.
   */
  tailscaleName?: () => Promise<TailscaleNameRead>;
  accessLog?: AccessLog;
  librarySwitcher?: { switchLibrary(libraryPath: string): Promise<unknown> };
  lanAddressProvider?: () => LanAddress[];
  defaultEagleUserDataPath?: () => string;
  settingsStore?: SettingsStore;
  viewerServerFactory?: (settings: {
    customDomain: string;
    externalUrl: string;
    authUsers: AuthUser[];
    host: string;
    httpsEnabled: boolean;
    port: number;
    sessionMaxAgeSeconds: number;
    sessionSecret: string;
    sessionEpochFile?: string;
    sharedLibraries: string[] | null;
    libraryUserRules?: Array<{ path: string; users: string[] }>;
    accessLog?: AccessLog;
    blockedAddresses?: BlockedAddress[];
    trustForwardedFor?: boolean;
    experimentalSort?: boolean;
    uploadMaxBytes?: number;
    uploadRequestTimeoutMs?: number;
  }) => ManagedViewer;
}

interface NetworkEntry {
  address: string;
  family: string;
  internal: boolean;
}

const DEFAULT_SETTINGS: PluginSettings = {
  blockedAddresses: [],
  customDomain: "",
  externalUrl: "",
  allowMetadataEditing: false,
  authUsers: [],
  autoStart: false,
  host: "127.0.0.1",
  port: 41532,
  authEnabled: false,
  basicAuthUser: "eagle",
  httpsEnabled: false,
  legacyHttps: "off",
  legacyHttpsNoticeDismissed: "",
  passwordHash: "",
  lastServerStatus: "stopped",
  libraryProtectionEnabled: false,
  sessionDurationDays: 7,
  sessionSecret: "",
  settingsVersion: 2,
  sharedLibraries: [],
  trustForwardedFor: false,
  experimentalSort: false,
  uploadMaxSizeMB: 2048,
  uploadTimeoutMinutes: 60,
};
const CURRENT_SETTINGS_VERSION = 2;
const MIN_SESSION_DURATION_DAYS = 1;
const MAX_UPLOAD_TIMEOUT_MINUTES = 24 * 60;
const MAX_SESSION_DURATION_DAYS = 365;
const PASSWORD_HASH_ALGORITHM = "sha256";
const PASSWORD_HASH_ITERATIONS = 210000;
const PASSWORD_HASH_KEY_LENGTH = 32;

function defaultSettingsPath() {
  return join(homedir(), ".eagle-media-preview-server", "settings.json");
}

export class SettingsValidationError extends Error {}
export class SettingsConflictError extends Error {}

interface SettingsStoreOptions {
  filePath?: string;
  /** Test hooks: run while the lock is held, before and after the settings file is replaced. */
  checkpoints?: { beforeRename?(): Promise<void>; afterRename?(): Promise<void> };
}

export function createSettingsStore({ filePath = defaultSettingsPath(), checkpoints = {} }: SettingsStoreOptions = {}) {
  // Within this process, file access runs one at a time. Between processes (the plugin, the
  // standalone panel, the CLI), every write holds the settings file's OS lock and re-reads the file
  // under it, so each writer applies only its own change to what the file holds then.
  let fileChain: Promise<unknown> = Promise.resolve();
  function queued<T>(task: () => Promise<T>) {
    const run = fileChain.then(() => task());
    fileChain = run.catch(() => {});
    return run;
  }

  // Outside the lock the file is read by its name; under it, by the resolved path the lock is named
  // after, so a link retargeted while waiting can't mix one file's content into another.
  async function readText(path: string = filePath): Promise<string | null> {
    return readFile(path, "utf8").catch((error: unknown) => {
      if (isNodeError(error) && error.code === "ENOENT") return null;
      throw error;
    });
  }

  // What a write starts from: the file as it is now, migrated in memory, or new settings.
  function settingsFromText(text: string | null) {
    if (text === null) return { settings: createDefaultSettings(), raw: {}, write: true };
    const raw = JSON.parse(text);
    const input = withLoadableCustomDomain(raw);
    const settings = normalizeSettings(input);
    if (needsSettingsMigration(input, settings)) return { settings: withSessionSecret(settings), raw, write: true };
    return { settings, raw, write: false };
  }

  async function replaceSettings(target: string, text: string) {
    await writeFileAtomic(target, text, checkpoints.beforeRename);
    await checkpoints.afterRename?.();
  }

  async function readEpochFile(resolved: string): Promise<string | null> {
    return readFile(epochPathFor(resolved), "utf8").catch((error: unknown) => {
      if (isNodeError(error) && error.code === "ENOENT") return null;
      throw error;
    });
  }

  // Under the lock: a new epoch when the Tailscale address changes, or when there is none yet. It
  // goes first, so a crash before the settings are written only signs everyone out.
  async function writeEpochIfNeeded(resolved: string, before: PluginSettings | null, after: PluginSettings) {
    const missing = (await readEpochFile(resolved)) === null;
    if (missing || (before !== null && before.externalUrl !== after.externalUrl)) {
      await writeFileAtomic(epochPathFor(resolved), newEpoch());
    }
  }

  // Resolving built-in HTTPS changes how devices reach the server, so everyone signs in again.
  async function writeEpoch(resolved: string, before: PluginSettings, after: PluginSettings, legacy: LegacyHttpsWrite) {
    if (legacy.resolveLegacyHttps) await writeFileAtomic(epochPathFor(resolved), newEpoch());
    else await writeEpochIfNeeded(resolved, before, after);
  }

  // Reads (and migrates or creates) the file. Only creation and migration write, under the lock and
  // from what the file holds by then, so two processes starting at once leave one valid file.
  async function loadNow(): Promise<PluginSettings> {
    const text = await readText();
    const first = settingsFromText(text);
    if (!first.write) return withRevision(first.settings, text);
    return withSettingsLock(filePath, async (resolved: string) => {
      const lockedText = await readText(resolved);
      const current = settingsFromText(lockedText);
      if (!current.write) return withRevision(current.settings, lockedText);
      await writeEpochIfNeeded(resolved, null, current.settings);
      const written = serializeSettings(current.settings, {}, storedLegacyHttpsFields(current.raw, current.settings, current.settings));
      await replaceSettings(resolved, written);
      return withRevision(current.settings, written);
    });
  }

  const revisionOf = (text: string | null) => text === null ? "missing" : createHash("sha256").update(text).digest("base64url") as string;

  // The revision of the file text each returned settings object was read from or written as, so a
  // caller showing those settings can send it back with a change (see `save`).
  const revisions = new WeakMap<PluginSettings, string>();
  function withRevision(settings: PluginSettings, text: string | null) {
    revisions.set(settings, revisionOf(text));
    return settings;
  }

  async function readCurrent(path: string = filePath) {
    const text = await readText(path);
    const raw: unknown = text === null ? {} : JSON.parse(text) ?? {};
    return {
      revision: revisionOf(text),
      raw,
      settings: normalizeSettings(withLoadableCustomDomain(raw as SettingsInput)),
    };
  }

  const store = {
    filePath,
    // The standalone panel can inspect a legacy file without migrating it until a save succeeds.
    read: () => queued(readCurrent),
    update<T>(
      makeInput: (current: Awaited<ReturnType<typeof readCurrent>>) => SettingsInput,
      validate: (settings: PluginSettings) => Promise<T>,
      legacy: LegacyHttpsWrite = {},
    ): Promise<{ before: PluginSettings; settings: PluginSettings; result: T; revision: string }> {
      return queued(() => withSettingsLock(filePath, async (resolved: string) => {
        const current = await readCurrent(resolved);
        const input = makeInput(current);
        const next = await prepareSettings(current.settings, input, legacy).catch((error: unknown) => {
          throw new SettingsValidationError(errorMessage(error), { cause: error });
        });
        const result = await validate(next);
        // Retain hand-written fields and remove the migrated single-user credentials.
        const raw = current.raw && typeof current.raw === "object" && !Array.isArray(current.raw)
          ? current.raw as Record<string, unknown>
          : {};
        const { allowMetadataEditing: _editing, basicAuthUser: _user, passwordHash: _hash, userPasswords: _passwords, ...retained } = raw;
        // A writer without the lock (an older version) may have replaced the file meanwhile.
        if ((await readCurrent(resolved)).revision !== current.revision) throw new SettingsConflictError("Settings changed on disk. Reload settings and try again.");
        await writeEpoch(resolved, current.settings, next, legacy);
        const written = serializeSettings(next, retained, storedLegacyHttpsFields(raw, current.settings, next));
        await replaceSettings(resolved, written);
        return { before: current.settings, settings: next, result, revision: revisionOf(written) };
      }));
    },
    load: () => queued(loadNow),
    /**
     * Applies `input` to the file as it is under the lock. A function computes the change from those
     * settings (null: nothing to change). With `revision`, the save is refused with
     * SettingsConflictError when the file is no longer what that revision was read from: a form
     * holds every field, so applying it to a changed file would undo the other writer's change.
     */
    save: (input: SettingsChange = {}, { revision, ...legacy }: SaveOptions = {}): Promise<PluginSettings> => queued(() => withSettingsLock(filePath, async (resolved: string) => {
      const text = await readText(resolved);
      if (revision !== undefined && revision !== revisionOf(text)) throw new SettingsConflictError("Settings changed on disk. Reload settings and try again.");
      const { settings: current, raw } = settingsFromText(text);
      const change = typeof input === "function" ? input(current) : input;
      if (change === null) return withRevision(current, text);
      const next = await prepareSettings(current, change, legacy);
      await writeEpoch(resolved, current, next, legacy);
      const written = serializeSettings(next, {}, storedLegacyHttpsFields(raw, current, next));
      await replaceSettings(resolved, written);
      return withRevision(next, written);
    })),
    revisionFor: (settings: PluginSettings): string | undefined => revisions.get(settings),
    /**
     * Runs `task` with the settings as the file holds them under the settings lock, and keeps the
     * lock until `task` returns: no store, in this process or another (the panel, the CLI), saves
     * meanwhile. It reads the resolved path the lock is named after and never migrates
     * or writes, and it isn't in this store's queue, so it can't wait on itself or on a migration.
     * The caller bounds how long `task` runs: other writers wait at most LOCK_WAIT_MS, then get
     * SettingsBusyError. For the Tailscale switch's final decision and its one POST.
     */
    whileLocked: <T,>(task: (settings: PluginSettings) => Promise<T>): Promise<T> => withSettingsLock(filePath, async (resolved: string) => task((await readCurrent(resolved)).settings)),
    peek: (): Promise<PluginSettings | null> => queued(async () => {
      const text = await readText();
      const current = settingsFromText(text);
      return current.write ? null : withRevision(current.settings, text);
    }),
    /** The epoch for this settings file, created under the lock when there is none (a server start). */
    ensureEpoch: (): Promise<string> => queued(async () => {
      const existing = await readEpochFile(await resolveSettingsPath(filePath));
      if (existing !== null) return existing;
      return withSettingsLock(filePath, async (resolved: string) => {
        const current = await readEpochFile(resolved);
        if (current !== null) return current;
        const value = newEpoch();
        await writeFileAtomic(epochPathFor(resolved), value);
        return value;
      });
    }),
    epochFile: async (): Promise<string> => epochPathFor(await resolveSettingsPath(filePath)),
    rotateEpoch: (): Promise<string> => queued(() => withSettingsLock(filePath, async (resolved: string) => {
      const value = newEpoch();
      await writeFileAtomic(epochPathFor(resolved), value);
      return value;
    })),
  };

  return store;
}

/**
 * The start check on plugin settings. Users count as the viewer counts them: a row
 * without a password hash signs no one in.
 */
function startBlockFor(settings: PluginSettings): StartBlock | null {
  return startBlock(planServer({
    externalUrl: settings.externalUrl,
    host: settings.host,
    httpsEnabled: settings.httpsEnabled,
    hasUsers: settings.authEnabled && resolveAuthUsers({ authUsers: settings.authUsers }).length > 0,
    legacyHttps: settings.legacyHttps,
  }));
}

async function prepareSettings(current: PluginSettings, change: SettingsInput, { resolveLegacyHttps = false }: LegacyHttpsWrite = {}) {
  // Only a resolution changes the HTTPS fields; any other save keeps them as stored.
  const input: SettingsInput = resolveLegacyHttps
    ? change
    : Object.fromEntries(Object.entries(change).filter(([field]) => !(LEGACY_HTTPS_FIELDS as readonly string[]).includes(field)));
  if (resolveLegacyHttps && input.httpsEnabled !== false) throw new Error("A resolution turns built-in HTTPS off");
  validateAuthUsersInput(input.authUsers);
  const next = withSessionSecret(normalizeSettings({ ...current, ...input }));
  // The stored value stays what it was unless this save changes it (a "false" string stays invalid).
  // A resolution always replaces it, also a stored null, 0 or "" that already reads as off.
  if (resolveLegacyHttps) next.legacyHttps = "off";
  else if (next.httpsEnabled === current.httpsEnabled) next.legacyHttps = current.legacyHttps;
  const userPasswords = normalizeUserPasswords(input.userPasswords);

  if (userPasswords.size) {
    next.authUsers = next.authUsers.map((user) => {
      const password = userPasswords.get(user.username);
      return password ? { ...user, passwordHash: hashPassword(password) } : user;
    });
  }

  if (next.authEnabled && authUsersMissingPassword(next.authUsers)) {
    throw new Error("Password is required for every enabled user");
  }
  if (!next.authEnabled) {
    if (input.allowMetadataEditing === true) {
      throw new Error("Password protection is required when metadata editing is enabled");
    }
    next.passwordHash = "";
    next.allowMetadataEditing = false;
  }
  if (next.authUsers.length) {
    next.basicAuthUser = next.authUsers[0].username;
    next.passwordHash = next.authEnabled ? next.authUsers[0].passwordHash : "";
    next.allowMetadataEditing = next.authEnabled && authUsersCanEditMetadata(next.authUsers);
  }

  return next;
}

function serializeSettings(settings: PluginSettings, retained: Record<string, unknown> = {}, stored: Record<string, unknown> = {}) {
  return `${JSON.stringify({ ...retained, ...canonicalSettings(settings), ...stored }, null, 2)}\n`;
}

/**
 * The HTTPS fields a write keeps exactly as the file had them: each one the save didn't change. So a
 * hand-edited `"httpsEnabled": "false"` stays the marker that holds the server, and a path is never
 * rewritten, whatever JSON value it holds.
 */
function storedLegacyHttpsFields(raw: unknown, before: PluginSettings, after: PluginSettings) {
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const kept: Record<string, unknown> = {};
  // Only a resolution changes httpsEnabled, and it is then written as the resolution set it. It also
  // counts as changed when its reading did (a resolution of a stored null, 0 or ""). The certificate
  // and key paths never change.
  const unchanged = (field: LegacyHttpsField) => field !== "httpsEnabled"
    || (before.httpsEnabled === after.httpsEnabled && before.legacyHttps === after.legacyHttps);
  for (const field of LEGACY_HTTPS_FIELDS as LegacyHttpsField[]) {
    if (!unchanged(field)) continue;
    // A field the file doesn't have stays absent: undefined is left out of the JSON.
    kept[field] = Object.prototype.hasOwnProperty.call(record, field) ? record[field] : undefined;
  }
  return kept;
}

function createDefaultSettings(): PluginSettings {
  return withSessionSecret({ ...DEFAULT_SETTINGS });
}

// A hand-edited invalid hostname must not block startup or saving; fall back to the automatic URL.
function withLoadableCustomDomain(input: SettingsInput) {
  try {
    normalizeCustomDomain(input?.customDomain);
    return input;
  } catch {
    return { ...input, customDomain: "" };
  }
}

function normalizeSettings(input: SettingsInput = {}): PluginSettings {
  const rawPort = String(input.port ?? DEFAULT_SETTINGS.port).trim();
  const port = /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("port must be an integer from 1-65535");
  }
  const authUsers = normalizeAuthUsers(input.authUsers, input);
  const authEnabled = Boolean(input.authEnabled ?? DEFAULT_SETTINGS.authEnabled);
  const firstAuthUser = authUsers[0];
  const sessionDurationDays = normalizeSessionDurationDays(input.sessionDurationDays);
  return {
    blockedAddresses: normalizeBlockedAddresses(input.blockedAddresses),
    customDomain: normalizeCustomDomain(input.customDomain),
    externalUrl: storedExternalUrl(input.externalUrl),
    autoStart: Boolean(input.autoStart ?? DEFAULT_SETTINGS.autoStart),
    allowMetadataEditing: authEnabled && authUsersCanEditMetadata(authUsers),
    authUsers,
    host: String(input.host || DEFAULT_SETTINGS.host).trim() || DEFAULT_SETTINGS.host,
    // The certificate and key paths aren't read at all: a save writes them back as the file has them.
    httpsEnabled: Boolean(input.httpsEnabled ?? DEFAULT_SETTINGS.httpsEnabled),
    legacyHttps: legacyHttpsValue(input.httpsEnabled),
    legacyHttpsNoticeDismissed: isLegacyHttpsNotice(input.legacyHttpsNoticeDismissed) ? input.legacyHttpsNoticeDismissed as LegacyHttpsNotice : "",
    port,
    sessionDurationDays,
    sessionSecret: String(input.sessionSecret || "").trim(),
    settingsVersion: CURRENT_SETTINGS_VERSION,
    authEnabled,
    basicAuthUser: firstAuthUser?.username || String(input.basicAuthUser || DEFAULT_SETTINGS.basicAuthUser).trim() || DEFAULT_SETTINGS.basicAuthUser,
    passwordHash: authEnabled ? firstAuthUser?.passwordHash || "" : "",
    lastServerStatus: isServerStatus(input.lastServerStatus)
      ? input.lastServerStatus
      : DEFAULT_SETTINGS.lastServerStatus,
    libraryProtectionEnabled: Boolean(input.libraryProtectionEnabled ?? DEFAULT_SETTINGS.libraryProtectionEnabled),
    sharedLibraries: withKnownLibraryUsers(normalizeSharedLibraries(input.sharedLibraries), authUsers),
    trustForwardedFor: input.trustForwardedFor === true,
    experimentalSort: input.experimentalSort === true,
    uploadMaxSizeMB: normalizeUploadMaxSizeMB(input.uploadMaxSizeMB),
    uploadTimeoutMinutes: normalizeUploadTimeoutMinutes(input.uploadTimeoutMinutes),
  };
}

// Stored as typed. A value that isn't text (a hand edit) is kept as text too, so it blocks the start
// instead of silently turning remote access off.
function storedExternalUrl(value: unknown) {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

// These are only edited by hand, to get out of a tight spot, so a typo falls back to the default
// instead of keeping the settings from loading.
function normalizeUploadMaxSizeMB(value: unknown) {
  const megabytes = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  return Number.isInteger(megabytes) && megabytes > 0 && Number.isSafeInteger(megabytes * BYTES_PER_MB) ? megabytes : DEFAULT_SETTINGS.uploadMaxSizeMB;
}

function normalizeUploadTimeoutMinutes(value: unknown) {
  const minutes = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, MAX_UPLOAD_TIMEOUT_MINUTES) : DEFAULT_SETTINGS.uploadTimeoutMinutes;
}

// A deleted user is dropped from every library that names them; a library left with no users
// stays limited (nobody can open it) rather than opening to everyone.
function withKnownLibraryUsers(libraries: SharedLibrary[], authUsers: AuthUser[]) {
  const known = new Set(authUsers.map((user) => user.username));
  return libraries.map((library) => library.access === "selected"
    ? { ...library, users: (library.users || []).filter((username) => known.has(username)) }
    : library);
}

function canonicalSettings(settings: PluginSettings) {
  return {
    settingsVersion: CURRENT_SETTINGS_VERSION,
    blockedAddresses: settings.blockedAddresses,
    customDomain: settings.customDomain,
    externalUrl: settings.externalUrl,
    authUsers: settings.authUsers,
    autoStart: settings.autoStart,
    authEnabled: settings.authEnabled,
    host: settings.host,
    httpsEnabled: settings.httpsEnabled,
    ...(settings.legacyHttpsNoticeDismissed ? { legacyHttpsNoticeDismissed: settings.legacyHttpsNoticeDismissed } : {}),
    lastServerStatus: settings.lastServerStatus,
    libraryProtectionEnabled: settings.libraryProtectionEnabled,
    port: settings.port,
    sessionDurationDays: settings.sessionDurationDays,
    sessionSecret: settings.sessionSecret,
    sharedLibraries: settings.sharedLibraries,
    trustForwardedFor: settings.trustForwardedFor,
    experimentalSort: settings.experimentalSort,
    uploadMaxSizeMB: settings.uploadMaxSizeMB,
    uploadTimeoutMinutes: settings.uploadTimeoutMinutes,
  };
}

// Settings whose changes go in the access log, by name only. Passwords, secrets, and bookkeeping stay
// out, and blocked addresses have their own events.
const LOGGED_SETTING_FIELDS = ["authEnabled", "authUsers", "autoStart", "customDomain", "externalUrl", "host", "httpsEnabled", "libraryProtectionEnabled", "port", "sessionDurationDays", "sharedLibraries", "trustForwardedFor", "experimentalSort", "uploadMaxSizeMB", "uploadTimeoutMinutes"] as const;

export function changedSettingFields(before: PluginSettings, after: PluginSettings) {
  return LOGGED_SETTING_FIELDS.filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]));
}

function needsSettingsMigration(input: unknown, settings: PluginSettings) {
  if (!settings.sessionSecret) return true;
  if (!input || typeof input !== "object") return true;
  const raw = input as Record<string, unknown>;
  return raw.settingsVersion !== CURRENT_SETTINGS_VERSION
    || Object.prototype.hasOwnProperty.call(raw, "allowMetadataEditing")
    || Object.prototype.hasOwnProperty.call(raw, "basicAuthUser")
    || Object.prototype.hasOwnProperty.call(raw, "passwordHash");
}

function withSessionSecret(settings: PluginSettings) {
  if (settings.sessionSecret) return settings;
  return {
    ...settings,
    sessionSecret: generateSessionSecret(),
  };
}

function generateSessionSecret() {
  return randomBytes(32).toString("base64url");
}

function isServerStatus(value: unknown): value is ServerStatus {
  return value === "running" || value === "stopped" || value === "error";
}

function hashPassword(value: unknown) {
  const salt = randomBytes(16).toString("base64url");
  const digest = pbkdf2Sync(
    String(value),
    salt,
    PASSWORD_HASH_ITERATIONS,
    PASSWORD_HASH_KEY_LENGTH,
    PASSWORD_HASH_ALGORITHM,
  ).toString("base64url");
  return `pbkdf2$${PASSWORD_HASH_ALGORITHM}$${PASSWORD_HASH_ITERATIONS}$${salt}$${digest}`;
}

function normalizeAuthUsers(value: unknown, input: SettingsInput = {}) {
  const rawUsers = Array.isArray(value) ? value : [];
  const users = rawUsers
    .map((user) => normalizeAuthUser(user))
    .filter((user): user is AuthUser => Boolean(user));
  if (users.length) return uniqueAuthUsers(users);

  const username = String(input.basicAuthUser || DEFAULT_SETTINGS.basicAuthUser).trim() || DEFAULT_SETTINGS.basicAuthUser;
  const passwordHash = String(input.passwordHash || "");
  if (!username || !passwordHash) return [];
  return [{
    username,
    passwordHash,
    role: Boolean(input.allowMetadataEditing) ? "editor" as const : "viewer" as const,
  }];
}

function normalizeAuthUser(value: unknown): AuthUser | null {
  if (!value || typeof value !== "object") return null;
  const input = value as { canUpload?: unknown; passwordHash?: unknown; role?: unknown; username?: unknown };
  const username = String(input.username || "").trim();
  if (!username) return null;
  const role = normalizeRole(input.role);
  return {
    username,
    passwordHash: String(input.passwordHash || ""),
    role,
    // Only editors choose this: admins can always upload and viewers never can.
    ...(role === "editor" && input.canUpload === true ? { canUpload: true } : {}),
  };
}

function normalizeRole(value: unknown): UserRole {
  return value === "admin" || value === "editor" ? value : "viewer";
}

function normalizeSessionDurationDays(value: unknown) {
  const raw = value ?? DEFAULT_SETTINGS.sessionDurationDays;
  const days = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(days) || days < MIN_SESSION_DURATION_DAYS || days > MAX_SESSION_DURATION_DAYS) {
    throw new Error(`sessionDurationDays must be an integer from ${MIN_SESSION_DURATION_DAYS}-${MAX_SESSION_DURATION_DAYS}`);
  }
  return days;
}

function uniqueAuthUsers(users: AuthUser[]) {
  const output: AuthUser[] = [];
  const seen = new Set<string>();
  for (const user of users) {
    const key = user.username.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(user);
  }
  return output;
}

function validateAuthUsersInput(value: unknown) {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error("authUsers must be an array");
  const seen = new Set<string>();
  for (const user of value) {
    const username = user && typeof user === "object" ? String((user as { username?: unknown }).username || "").trim() : "";
    if (!username) throw new Error("Username is required for every user");
    const key = username.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate username: ${username}`);
    seen.add(key);
  }
}

function normalizeUserPasswords(value: unknown) {
  const output = new Map<string, string>();
  if (!value || typeof value !== "object") return output;
  for (const [username, password] of Object.entries(value as Record<string, unknown>)) {
    const cleanUsername = username.trim();
    const cleanPassword = String(password || "").trim();
    if (cleanUsername && cleanPassword) output.set(cleanUsername, cleanPassword);
  }
  return output;
}

function canRoleEditMetadata(role: UserRole) {
  return role === "admin" || role === "editor";
}

function authUsersCanEditMetadata(users: AuthUser[]) {
  return users.some((user) => canRoleEditMetadata(user.role));
}

function authUsersMissingPassword(users: AuthUser[]) {
  return !users.length || users.some((user) => !user.passwordHash);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function defaultEagleUserDataDir() {
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Eagle");
  if (process.platform === "win32") return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Eagle");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "Eagle");
}

// Eagle's Settings file also holds unrelated data (such as account tokens); only libraryHistory is read.
async function readEagleLibraryHistory(userDataPath: string): Promise<string[]> {
  try {
    const parsed = JSON.parse(await readFile(join(userDataPath, "Settings"), "utf8")) as { libraryHistory?: unknown };
    return Array.isArray(parsed?.libraryHistory)
      ? parsed.libraryHistory.filter((path): path is string => typeof path === "string")
      : [];
  } catch {
    return [];
  }
}

async function existingPaths(paths: string[]) {
  const checks = await Promise.all(paths.map(async (path) => {
    try {
      return (await stat(path)).isDirectory();
    } catch {
      return false;
    }
  }));
  return paths.filter((_, index) => checks[index]);
}

function sharedLibraryPaths(settings: PluginSettings) {
  return settings.libraryProtectionEnabled ? settings.sharedLibraries.map((library) => library.path) : null;
}

// Per-library users apply only with both protections on; otherwise they are kept but not used.
function libraryUserRules(settings: PluginSettings) {
  if (!settings.libraryProtectionEnabled || !settings.authEnabled) return [];
  return settings.sharedLibraries
    .filter((library) => library.access === "selected")
    .map((library) => ({ path: library.path, users: library.users || [] }));
}

function getLanAddresses() {
  const output: LanAddress[] = [];
  for (const [label, entries] of Object.entries(networkInterfaces()) as Array<[string, NetworkEntry[]]>) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal) output.push({ label, address: entry.address });
    }
  }
  return output;
}

function buildAccessUrl({ customDomain = "", externalUrl = "", host = "0.0.0.0", port = 41532, lanAddresses = [] }: {
  customDomain?: string;
  /** In remote mode the Tailscale address is the one URL to give out, without the viewer's port. */
  externalUrl?: string;
  host?: string;
  lanAddresses?: LanAddress[];
  port?: number;
} = {}) {
  const external = externalOrigin(externalUrl);
  if (external) return external;
  const address = normalizeCustomDomain(customDomain) || selectLanAddress({ lanAddresses, host });
  return `http://${address}:${port}`;
}

/** A saved address whose host is a Tailscale name (`*.ts.net`): it is derived again at each start. */
function namesTailscaleHost(externalUrl: string) {
  if (!externalUrlIsSet(externalUrl)) return false;
  try {
    return isTailscaleHost(normalizeExternalUrl(externalUrl).authority.host as string);
  } catch {
    return false;
  }
}

// An invalid address isn't remote mode (the start check refuses it), so the direct URL is shown.
function externalOrigin(externalUrl: string) {
  if (!externalUrlIsSet(externalUrl)) return "";
  try {
    return normalizeExternalUrl(externalUrl).origin as string;
  } catch {
    return "";
  }
}

/**
 * A saved or typed Tailscale address as the manager reads it: the
 * canonical origin ("" when unset or invalid), whether it names a Tailscale host, and its HTTPS port
 * (null when unset or invalid). The panel compares and shows only these, never its own parse.
 */
function describeExternalUrl(value: unknown): { origin: string; tailscaleName: boolean; servePort: number | null } {
  if (!externalUrlIsSet(value)) return { origin: "", tailscaleName: false, servePort: null };
  try {
    const { origin, authority } = normalizeExternalUrl(value);
    return { origin, tailscaleName: isTailscaleHost(authority.host), servePort: authority.port ?? 443 };
  } catch {
    return { origin: "", tailscaleName: false, servePort: null };
  }
}

/** The external origin a viewer built from `served` answers on, or "" for none. */
function activeOriginOf(served: PluginSettings) {
  return externalOrigin(served.externalUrl);
}

function selectLanAddress({ lanAddresses = [], host = "0.0.0.0" }: {
  host?: string;
  lanAddresses?: LanAddress[];
} = {}) {
  if (host === "127.0.0.1" || host === "localhost") return "localhost";
  if (host && host !== "0.0.0.0") return host;
  if (lanAddresses[0]?.address) return lanAddresses[0].address;
  return "localhost";
}

function createServerManager({
  accessLog = createAccessLog(),
  librarySwitcher = createEagleLibrarySwitcher(),
  settingsStore = createSettingsStore(),
  viewerServerFactory = createViewerServer,
  lanAddressProvider = getLanAddresses,
  defaultEagleUserDataPath = defaultEagleUserDataDir,
  tailscaleName,
}: ServerManagerOptions = {}) {
  let viewer: ManagedViewer | null = null;
  // What each viewer's start read about this Mac's Tailscale name, for the panel's reason line.
  const nameReads = new WeakMap<ManagedViewer, TailscaleNameRead>();
  // The settings each viewer was built from. Its Endpoint is what it serves, whatever has
  // been saved since: a saved address takes effect only when a new viewer replaces it.
  const builtFrom = new WeakMap<ManagedViewer, PluginSettings>();
  let stateOverride: ManagerState = "stopped";
  let lastError = "";
  let blocked: StartBlock | null = null;

  async function snapshot(settings: PluginSettings | null = null) {
    const loadedSettings = settings || await settingsStore.load();
    const lanAddresses = lanAddressProvider();
    const served = (viewer && builtFrom.get(viewer)) || loadedSettings;
    const configured = describeExternalUrl(loadedSettings.externalUrl);
    const status = viewer ? viewer.status() : {
      state: stateOverride,
      host: loadedSettings.host,
      port: loadedSettings.port,
      lastError,
    };
    return {
      ...status,
      settings: loadedSettings,
      lanAddresses,
      url: buildAccessUrl({
        customDomain: served.customDomain,
        externalUrl: served.externalUrl,
        host: served.host,
        port: status.port || served.port,
        lanAddresses,
      }),
      lastError: status.lastError || lastError,
      startBlock: viewer ? null : blocked,
      // The running viewer started without the Tailscale address, and why (null otherwise).
      tailscaleName: viewer ? nameReads.get(viewer) ?? null : null,
      // The external origin the running viewer serves ("" for none), null while none runs. The saved
      // address is the configured mode; only this origin is a route.
      activeOrigin: viewer ? activeOriginOf(served) : null,
      // The saved address, canonical: the panel compares it with activeOrigin, and
      // shows the address field and copy commands from it.
      configuredOrigin: configured.origin,
      configuredTailscaleName: configured.tailscaleName,
      configuredServePort: configured.servePort,
      // The built-in HTTPS banner and the hold.
      legacyHttps: legacyHttpsStatus(loadedSettings.legacyHttps, loadedSettings.legacyHttpsNoticeDismissed),
      // Sent back with a save from the form showing these settings (see SettingsStore.save).
      settingsRevision: settingsStore.revisionFor?.(loadedSettings),
    };
  }

  // What the admin or the server did. It happens on this computer, so there is no device or user.
  function logSystemEvent(event: string, details: { fields?: string[]; libraryId?: string; path?: string } = {}) {
    try {
      accessLog.record({ type: "system", event, ip: "this computer", ...details });
    } catch {
      // Starting the server or saving settings never depends on its log entry.
    }
  }

  // Before the upgrade notice, the switch believed any proxy on this computer. It now applies only to the
  // Tailscale address, so a switch left on without one does nothing, and Activity says so once. It
  // is checked whenever settings are loaded here (opening the plugin, a start, a save), so the
  // notice is there before any viewer listens, and also when none can.
  async function noteIgnoredForwardedFor(settings: PluginSettings) {
    if (!settings.trustForwardedFor || externalUrlIsSet(settings.externalUrl)) return;
    try {
      await accessLog.load();
      accessLog.recordOnce({ type: "system", event: FORWARDED_FOR_IGNORED, ip: "this computer" });
    } catch {
      // Starting the server never depends on its log entry.
    }
  }

  // A switch while the plugin was closed sends no event, so each start also notes what is open. It
  // is its own entry so that a slow or unavailable Eagle never holds up the start; without an answer
  // nothing is logged.
  function logOpenLibrary(startedViewer: ManagedViewer) {
    return Promise.resolve(startedViewer.openLibraryId?.())
      .then((libraryId) => {
        if (libraryId) logSystemEvent("library_open", { libraryId });
      })
      .catch(() => {});
  }

  // One queue for everything that writes the settings or starts, stops or changes the listener:
  // init (Auto start), Start, Stop, restart, settings saves (and their restart), block and unblock,
  // the library-change log entry, and the first creation or migration of the settings file. Each
  // takes its place in the order called, before its first await, and runs alone, so:
  // - once Stop returns, no listener from an earlier operation is open, and none opens later;
  // - the running listener always has the block list and settings last committed here, because a
  //   block saved before a start is read by that start, and one saved after it finds the viewer;
  // - two saves never start from the same settings.
  // A library change itself is not queued: it reaches the running, starting and draining viewers when
  // Eagle reports it (see libraryChanged), so a held save can't delay it.
  // Tasks call the internal steps (startNow, stopNow) directly, never the queued entry points.
  let operationChain: Promise<unknown> = Promise.resolve();
  // The viewer a start in the queue has built and not yet published.
  let starting: ManagedViewer | null = null;
  // Viewers that are stopping: they accept no new connections, but requests already admitted run
  // until the drain ends, so they still hear of library switches until then.
  const draining = new Set<ManagedViewer>();

  // Public reads never write: they take the file as it is. Only a file that must first be created
  // or migrated is loaded in the queue, where every other settings write runs.
  async function readSettings(): Promise<PluginSettings> {
    // A store without peek can't promise a read that never writes, so its load runs in the queue.
    if (!settingsStore.peek) return serialized(() => settingsStore.load());
    return (await settingsStore.peek()) ?? serialized(() => settingsStore.load());
  }
  function serialized<T>(task: () => Promise<T>) {
    const run = operationChain.then(() => task());
    operationChain = run.catch(() => {});
    return run;
  }

  function updateBlockedAddresses(event: string, address: string, change: (current: BlockedAddress[]) => BlockedAddress[] | null) {
    return serialized(async () => {
      // Computed from the list in the file under the settings lock, so a block saved by another
      // window in the meantime is kept.
      let changed = false;
      const settings = await settingsStore.save((current) => {
        const next = change(current.blockedAddresses);
        changed = next !== null;
        return next && { blockedAddresses: next };
      });
      if (!changed) return snapshot(settings);
      viewer?.setBlockedAddresses?.(settings.blockedAddresses);
      logSystemEvent(event, { path: address });
      return snapshot(settings);
    });
  }

  /**
   * On the verified path the external origin is this Mac's Tailscale name, read at each start.
   * The saved settings are checked first, so a failed name read never skips the start rules. The read runs outside the settings lock; under the lock the plan is made again
   * from the settings as they are then:
   * - another writer changed the address during the read: the start reads it again from the new
   *   settings, once; a second change refuses the start with a settings conflict. Its address is
   *   never overwritten or restored;
   * - a new name is saved in the same lock (a URL change: the store writes a new session epoch);
   * - an unusable read builds the viewer without the external route, from the settings under the
   *   lock, which keep the configured address;
   * - a path that can't read the name keeps the saved address.
   * Only a saved address that names a Tailscale host is derived.
   */
  async function planStart(loaded: PluginSettings): Promise<{ block: StartBlock; settings: PluginSettings } | { settings: PluginSettings; served: PluginSettings; read: TailscaleNameRead | null }> {
    let settings = loaded;
    for (let attempt = 0; ; attempt += 1) {
      const block = startBlockFor(settings);
      if (block) return { block, settings };
      if (!tailscaleName || !namesTailscaleHost(settings.externalUrl)) return { settings, served: settings, read: null };
      const read = await readTailscaleName();
      const readFor = settings.externalUrl;
      let observed: PluginSettings | null = null;
      let blockedNow: StartBlock | null = null;
      let derived = false;
      const current: PluginSettings = await settingsStore.save((now) => {
        observed = now;
        if (now.externalUrl !== readFor) return null;
        // Fields another writer saved during the read are checked like any start, before anything is
        // written: a refused start leaves the address and the session epoch as they are.
        blockedNow = startBlockFor(now);
        if (blockedNow || read.kind !== "name" || externalOrigin(now.externalUrl) === read.origin) return null;
        derived = true;
        return { externalUrl: read.origin };
      });
      if (!observed || (observed as PluginSettings).externalUrl !== readFor) {
        if (attempt >= 1) throw new SettingsConflictError("Settings changed while the server was starting. Start the server again.");
        settings = current;
        continue;
      }
      if (blockedNow) return { block: blockedNow, settings: current };
      if (derived) logSystemEvent("settings_changed", { fields: ["externalUrl"] });
      // The derived address itself is checked like any start too.
      const after = startBlockFor(current);
      if (after) return { block: after, settings: current };
      return { settings: current, served: read.kind === "unusable" ? { ...current, externalUrl: "" } : current, read };
    }
  }

  /**
   * This Mac's Tailscale name, read now. A name only reaches the settings as a canonical Tailscale
   * origin; anything else is a failed read: no patch, the address and the epoch as they are, the
   * local fallback.
   */
  async function readTailscaleName(): Promise<TailscaleNameRead> {
    const answered: TailscaleNameRead = await tailscaleName!().catch(() => ({ kind: "unusable", reason: "unconfirmed" }) as TailscaleNameRead);
    return answered.kind === "name" && !(typeof answered.origin === "string" && describeExternalUrl(answered.origin).origin === answered.origin && namesTailscaleHost(answered.origin) && describeExternalUrl(answered.origin).servePort === 443)
      ? { kind: "unusable", reason: "unconfirmed" }
      : answered;
  }

  async function startNow() {
    const loaded = await settingsStore.load();
    await noteIgnoredForwardedFor(loaded);
    if (viewer?.status().state === "running") return snapshot(loaded);
    // A viewer that failed to start was built from older settings; it is never started again.
    await discardViewer();
    // Every start (manual, Auto start, a settings save, restart) is checked on the settings just
    // read, before anything is created, and the viewer is built from those same settings.
    let plan: Awaited<ReturnType<typeof planStart>>;
    try {
      plan = await planStart(loaded);
    } catch (error) {
      blocked = null;
      stateOverride = "error";
      lastError = errorMessage(error);
      logSystemEvent("server_start_failed", { path: lastError });
      return snapshot();
    }
    if ("block" in plan) return refuse(plan.block, plan.settings);
    const { settings, served, read: nameRead } = plan;
    // The viewer without its external route listens as the saved settings allow (checked above).
    const block = startBlockFor(served);
    if (block) return refuse(block, settings);
    // A first start creates the session epoch. The viewer reads it; a failure here doesn't hold up
    // the start.
    await settingsStore.ensureEpoch?.().catch(() => {});
    let attempt: ManagedViewer | null = null;
    try {
      attempt = await createViewer(served);
      if (nameRead?.kind === "unusable") nameReads.set(attempt, nameRead);
      // Library switches reported while it starts reach it too (see libraryChanged).
      starting = attempt;
      await attempt.start();
      // Kept only once it listens, so a failed attempt is never reused by the next start.
      viewer = attempt;
      starting = null;
      blocked = null;
      stateOverride = "running";
      lastError = "";
      logSystemEvent("server_start");
      logOpenLibrary(attempt);
    } catch (error) {
      starting = null;
      if (attempt) {
        // A start that failed after listening may have admitted requests; it drains like a Stop.
        draining.add(attempt);
        await attempt.stop().catch(() => {});
        draining.delete(attempt);
      }
      // The viewer's own check on what it was given refuses with the same code.
      if (error instanceof StartBlockedError) {
        const { code, fix } = error as StartBlock;
        return refuse({ code, fix }, settings);
      }
      blocked = null;
      stateOverride = "error";
      lastError = errorMessage(error);
      logSystemEvent("server_start_failed", { path: lastError });
    }
    return snapshot(settings);
  }

  async function stopNow() {
    if (viewer) {
      // A failed close must not leave the old viewer behind, or the next start would reuse it.
      const stopping = viewer;
      viewer = null;
      draining.add(stopping);
      try {
        await stopping.stop();
      } finally {
        draining.delete(stopping);
        stateOverride = "stopped";
        logSystemEvent("server_stop");
        // Eagle may be closing the plugin; the batched write might not get another chance.
        await accessLog.flush();
      }
    }
    stateOverride = "stopped";
    lastError = "";
    blocked = null;
    return snapshot();
  }

  function refuse(block: StartBlock, settings: PluginSettings) {
    blocked = block;
    stateOverride = "blocked";
    lastError = block.fix;
    logSystemEvent("server_start_failed", { path: block.code });
    return snapshot(settings);
  }

  async function discardViewer() {
    const stale = viewer;
    viewer = null;
    await stale?.stop().catch(() => {});
  }

  async function createViewer(settings: PluginSettings) {
    const sessionEpochFile = await settingsStore.epochFile?.();
    const created = viewerServerFactory({
      ...(sessionEpochFile ? { sessionEpochFile } : {}),
      customDomain: settings.customDomain,
      externalUrl: settings.externalUrl,
      host: settings.host,
      httpsEnabled: settings.httpsEnabled,
      port: settings.port,
      sessionMaxAgeSeconds: settings.sessionDurationDays * 24 * 60 * 60,
      sessionSecret: settings.sessionSecret,
      sharedLibraries: sharedLibraryPaths(settings),
      libraryUserRules: libraryUserRules(settings),
      authUsers: settings.authEnabled ? settings.authUsers : [],
      accessLog,
      blockedAddresses: settings.blockedAddresses,
      trustForwardedFor: settings.trustForwardedFor,
      experimentalSort: settings.experimentalSort,
      uploadMaxBytes: settings.uploadMaxSizeMB * BYTES_PER_MB,
      uploadRequestTimeoutMs: settings.uploadTimeoutMinutes * 60 * 1000,
    });
    builtFrom.set(created, settings);
    return created;
  }

  return {
    // Its place is taken before anything is read, so a Stop called after init() runs after its
    // Auto start.
    init: () => serialized(async () => {
      await accessLog.load();
      const settings = await settingsStore.load();
      await noteIgnoredForwardedFor(settings);
      if (settings.autoStart) return startNow();
      return snapshot(settings);
    }),

    start: () => serialized(startNow),

    stop: () => serialized(stopNow),

    restart: () => serialized(async () => {
      await stopNow();
      return startNow();
    }),

    // `revision` is the settingsRevision of the snapshot the form was filled from: the form sends
    // every field, so it is saved only onto the file it was read from.
    saveSettings({ revision, ...input }: SettingsInput & { revision?: unknown }) {
      return serialized(async () => {
        let current: PluginSettings | null = null;
        const settings = await settingsStore.save((before) => {
          current = before;
          return input;
        }, typeof revision === "string" ? { revision } : {});
        if (!current) throw new Error("The settings store didn't report the settings it changed");
        const changedFields = changedSettingFields(current, settings);
        if (changedFields.length) logSystemEvent("settings_changed", { fields: changedFields });
        await noteIgnoredForwardedFor(settings);
        // A save may have written a new session epoch; this viewer refuses the old one at once.
        viewer?.refreshSessionEpoch?.();
        // A connection check started before the save was about the old settings.
        viewer?.discardConnectionCheck?.();
        if (!serverRestartSettingsChanged(current, settings)) return snapshot(settings);
        if (viewer) {
          const wasRunning = viewer.status().state === "running";
          await stopNow();
          if (wasRunning) return startNow();
        } else if (stateOverride !== "stopped") {
          // A failed or refused start was about the old settings; the next start checks the new ones.
          stateOverride = "stopped";
          lastError = "";
          blocked = null;
        }
        return snapshot(settings);
      });
    },

    // A typed address as the manager reads it, so the panel compares drafts in the same canonical
    // form as the saved and running origins. Pure: reads and writes nothing.
    describeAddress: describeExternalUrl,

    // The challenge for one connection check, bound to the viewer running now: it
    // counts only while that same viewer is the running one. Not queued, and it changes nothing
    // the queue orders; a stop, a save or a new viewer discards it.
    // `target` is the address and port being checked: the running viewer must be the one built for
    // that address and listening on that port, or there is no check.
    beginConnectionCheck(target: { origin: string; port: number }) {
      const running = viewer;
      if (!running || running.status().state !== "running" || !running.beginConnectionCheck) return null;
      const served = builtFrom.get(running);
      if (!served || externalOrigin(served.externalUrl) !== target.origin || running.status().port !== target.port) return null;
      const handle = running.beginConnectionCheck();
      if (!handle) return null;
      return {
        challenge: handle.challenge,
        accepted: () => viewer === running && handle.accepted(),
        cancel: () => handle.cancel(),
      };
    },

    // The Tailscale switch's final decision and its one POST run here, in this queue:
    // no save, start or stop through this manager can change the port or the listener between the
    // moment `current()` reads them and the POST's answer. `locked` binds the saved settings too:
    // it re-reads them under the settings lock and holds it until the POST's answer, so the
    // standalone panel and the CLI can't save a new port or address before the POST is sent.
    // The task holds this queue for at most a probe (1 s), the lock wait (2 s) and one LocalAPI
    // request (5 s), and the lock for one file read and that request.
    whileSettled<T>(task: (
      current: () => Promise<{ port: number; listeningPort: number | null; externalUrl: string; withoutRoute: boolean }>,
      locked: <R>(inner: (saved: { port: number; externalUrl: string }) => Promise<R>) => Promise<R>,
    ) => Promise<T>) {
      return serialized(() => task(
        async () => {
          const settings = await settingsStore.load();
          const status = viewer?.status();
          const running = status?.state === "running";
          const served = running && viewer ? builtFrom.get(viewer) : undefined;
          return {
            port: settings.port,
            listeningPort: running ? status!.port : null,
            externalUrl: settings.externalUrl,
            // Running without the saved address as its route: nothing may forward to it until a restart.
            withoutRoute: running && externalUrlIsSet(settings.externalUrl) && (!served || activeOriginOf(served) !== externalOrigin(settings.externalUrl)),
          };
        },
        (inner) => {
          const saved = (settings: PluginSettings) => inner({ port: settings.port, externalUrl: settings.externalUrl });
          // A store without a file (tests) has no lock and no other writer.
          return settingsStore.whileLocked ? settingsStore.whileLocked(saved) : settingsStore.load().then(saved);
        },
      ));
    },

    // Sign out all devices: a new epoch for this settings file. This viewer refuses
    // every earlier token at once; another process's viewer within its read interval.
    // The legacy banner's Set up Tailscale and Use without encryption. It only resolves: under the
    // settings lock it writes the resolution with a new epoch, and the server stays stopped; the
    // next Start is an ordinary start. The certificate files are never read or touched.
    // It applies only to the settings the banner was shown for: `revision` is that snapshot's
    // settingsRevision, and the file must still use built-in HTTPS. Otherwise nothing is written,
    // no epoch changes and the server is left as it is.
    // On the verified path the address confirmed is this Mac's name as legacyTailscaleAddress read
    // it: it is read again here, and a name that differs or can't be read refuses before anything
    // is written.
    resolveLegacyHttps: ({ revision, ...resolution }: LegacyHttpsResolution & { revision?: unknown }) => serialized(async () => {
      if (typeof revision !== "string") throw new SettingsConflictError("Reload settings and choose again.");
      const change = legacyHttpsResolutionChange(resolution);
      const confirmedUrl = "externalUrl" in change ? change.externalUrl : "";
      if (tailscaleName && namesTailscaleHost(confirmedUrl)) {
        const read = await readTailscaleName();
        if (read.kind === "unusable") {
          throw new SettingsConflictError("Tailscale couldn't confirm this Mac's name, so nothing was changed. Settings, Tailscale says why; then choose Set up Tailscale again.");
        }
        // The copy path has no name to compare: the saved address shown is the one confirmed.
        if (read.kind === "name" && read.origin !== externalOrigin(confirmedUrl)) {
          throw new SettingsConflictError(`This Mac's Tailscale address is now ${read.origin}. Nothing was changed. Choose Set up Tailscale again.`);
        }
      }
      let current: PluginSettings | null = null;
      const settings = await settingsStore.save((before) => {
        const refusal = legacyHttpsResolutionRefusal(before.legacyHttps);
        if (refusal) throw new SettingsConflictError(refusal);
        // The settings it would write must pass the start check first: otherwise nothing is written,
        // the epoch stays, and the hold stays with its banner.
        const block = startBlockFor({ ...before, ...change, legacyHttps: "off" });
        if (block) throw new SettingsValidationError(legacyResolutionBlocked(block));
        current = before;
        return change;
      }, { revision, resolveLegacyHttps: true });
      const changedFields = current ? changedSettingFields(current, settings) : [];
      if (changedFields.length) logSystemEvent("settings_changed", { fields: changedFields });
      for (const target of new Set([viewer, starting, ...draining])) target?.refreshSessionEpoch?.();
      // Stopped, without the hold's refusal: ready for an ordinary Start.
      return stopNow();
    }),

    /**
     * The address Set up Tailscale asks to use for a held server: the saved one, or on the verified
     * path this Mac's name read now, which the resolution reads again.
     */
    legacyTailscaleAddress: async (): Promise<string> => {
      const saved = (await settingsStore.load()).externalUrl;
      if (!tailscaleName || !namesTailscaleHost(saved)) return saved;
      const read = await readTailscaleName();
      return read.kind === "name" ? read.origin : saved;
    },

    // The banner's Close: hides this notice only; the hold and the HTTPS fields stay.
    dismissLegacyHttpsNotice: () => serialized(async () => {
      const settings = await settingsStore.save((current) => {
        const notice = legacyHttpsNotice(current.legacyHttps);
        return notice && current.legacyHttpsNoticeDismissed !== notice ? { legacyHttpsNoticeDismissed: notice } : null;
      });
      return snapshot(settings);
    }),

    signOutAllDevices: () => serialized(async () => {
      if (!settingsStore.rotateEpoch) throw new Error("This settings store has no session epoch");
      await settingsStore.rotateEpoch();
      for (const target of new Set([viewer, starting, ...draining])) target?.refreshSessionEpoch?.();
      logSystemEvent("sessions_signed_out");
    }),

    // Logged with or without the server running; the settings hold the secret behind the library id.
    // Takes effect when Eagle reports the switch, not in the queue: the running viewer, one that is
    // starting, and one draining after Stop all drop what they knew about the old library at once,
    // including for requests already in progress. A viewer built later reads the new library anyway. Only the log entry,
    // which reads the settings, waits its turn; the returned promise settles once it is written.
    libraryChanged(libraryPath = "") {
      // Every viewer that can still answer a request: running, starting, or draining after Stop.
      for (const target of new Set([viewer, starting, ...draining])) target?.notifyLibraryChanged?.();
      return serialized(async () => {
        const settings = await settingsStore.load().catch(() => null);
        logSystemEvent("library_changed", { libraryId: settings ? libraryIdFor(libraryPath, settings.sessionSecret) : "" });
      });
    },

    // Asks Eagle to open another library. Eagle reports the switch through onLibraryChanged, which
    // updates the viewer, the log, and the panel the same as a switch made in Eagle itself.
    async switchLibrary(libraryPath: string) {
      await librarySwitcher.switchLibrary(libraryPath);
    },

    // Candidates for the shared-library picker on the admin's own machine: anything already
    // shared, the library open in Eagle, and Eagle's recent libraries that still exist.
    async libraries({ current = null, userDataPath = "" }: LibraryListInput = {}) {
      // Read only; Eagle's library history is read outside the queue.
      const settings = await readSettings();
      const currentPath = String(current?.path || "").trim();
      const historyPaths = await existingPaths(await readEagleLibraryHistory(String(userDataPath || "") || defaultEagleUserDataPath()));
      const sharedKeys = new Set(settings.sharedLibraries.map((library) => libraryPathKey(library.path)));
      const currentKey = libraryPathKey(currentPath);
      // Saved entries go first so the picker shows (and later removes) the exact saved path.
      const candidates = normalizeSharedLibraries([
        ...settings.sharedLibraries,
        ...(currentPath ? [{ path: currentPath, name: current?.name }] : []),
        ...historyPaths,
      ]) as SharedLibrary[];
      return {
        current: currentPath ? { path: currentPath, name: String(current?.name || "") || libraryNameFromPath(currentPath) } : null,
        items: candidates.map((library): LibraryCandidate => {
          const key = libraryPathKey(library.path);
          // `shared` reflects the saved settings, not unsaved edits in the panel.
          return { ...library, id: libraryIdFor(library.path, settings.sessionSecret), current: key === currentKey, shared: settings.libraryProtectionEnabled && sharedKeys.has(key) };
        }),
      };
    },

    async status() {
      return snapshot(await readSettings());
    },

    // The log belongs to the manager, not the viewer, so it stays readable after the server stops.
    async accessLogSummary({ range = "24h", limit = 200, ...query }: { filters?: Array<{ field: "address" | "event" | "libraryId" | "user"; value: string }>; limit?: number; range?: "1h" | "24h" | "7d"; search?: string; searchKeys?: { events: string[]; fields: string[]; libraryNames?: ReadonlyMap<string, string> }; type?: string } = {}) {
      await accessLog.load();
      return { ...accessLog.summary({ range }), recent: accessLog.entries({ ...query, limit }) };
    },

    accessLogConnectedCount() {
      return accessLog.activeClients();
    },

    // Blocking applies to the running server right away and is saved for the next start.
    async blockAddress(address: string) {
      const normalized = normalizeBlockedAddress(address);
      return updateBlockedAddresses("address_blocked", normalized, (current) => current.some((entry) => entry.address === normalized)
        ? null
        : [...current, { address: normalized, addedAt: Date.now() }]);
    },

    async unblockAddress(address: string) {
      return updateBlockedAddresses("address_unblocked", address, (current) => current.filter((entry) => entry.address !== address));
    },

    async exportAccessLog(filePath: string, format: "csv" | "jsonl" = "csv") {
      await accessLog.load();
      const entries = accessLog.entries({ limit: Number.MAX_SAFE_INTEGER }).reverse();
      const body = format === "jsonl" ? entries.map((entry: object) => `${JSON.stringify(entry)}\n`).join("") : accessLogCsv(entries);
      await writeFile(filePath, body, "utf8");
      return { count: entries.length, filePath };
    },

    async clearAccessLog() {
      await accessLog.clear();
      // Stays behind as the first entry, so a cleared log shows that it was cleared.
      logSystemEvent("log_cleared");
    },

    accessLogPath() {
      return accessLog.filePath;
    },
  };
}

module.exports = {
  DEFAULT_SETTINGS,
  SettingsBusyError,
  SettingsConflictError,
  SettingsValidationError,
  buildAccessUrl,
  createServerManager,
  describeExternalUrl,
  createSettingsStore,
  changedSettingFields,
  defaultSettingsPath,
  getLanAddresses,
  hashPassword,
  libraryUserRules,
  normalizeSettings,
  sharedLibraryPaths,
  withLoadableCustomDomain,
};
