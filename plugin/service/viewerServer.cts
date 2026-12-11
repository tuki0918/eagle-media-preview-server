const { readFileSync } = require("fs");
const { createServer: createHttpServer } = require("http");
const { createServer: createHttpsServer } = require("https");
const { randomBytes } = require("crypto");
const { createAddressBlockList, normalizeClientAddress } = require("./addressBlockList.cjs");
const { normalizeCustomDomain } = require("./customDomain.cjs");
const { MAX_HEADER_BYTES, admitBeforeExpectations, applyHeaderLimits, classifyRoute, forwardedClientAddress, parseRequest } = require("./requestRoute.cjs");
const { StartBlockedError, planServer, startBlock } = require("./startPlan.cjs");
const { LEGACY_HTTPS_HOLD } = require("./legacyHttps.cjs");
const { externalUrlIsSet, isTailscaleHost, normalizeExternalUrl } = require("./externalUrl.cjs");
const { createSessionEpochReader } = require("./sessionEpoch.cjs");
const { EagleRequestError, createEagleClient, normalizeStringArray, parseRatingFilter } = require("./eagleClient.cjs");
const { createEagleApiBackend } = require("./libraryBackend.cjs");
const { createLibraryAccessPolicy, libraryIdFor } = require("./libraryAccess.cjs");
const { createLibraryIndexManager, parseIndexSort } = require("./libraryIndex.cjs");
const { readInternetShortcutUrl, servedMediaInfo, streamItemMedia } = require("./media.cjs");
const { resolveDefaultPublicDir, securityHeaders, serveStatic } = require("./static.cjs");
const { CONNECTION_CHECK_HEADER, CONNECTION_CHECK_PATH, createConnectionCheckRegistry } = require("./connectionCheck.cjs");
const { MAX_UPLOAD_BYTES, UPLOAD_PATH, UPLOAD_REQUEST_TIMEOUT_MS, UPLOAD_SWEEP_INTERVAL_MS, UploadError, discardUpload, parseUploadRequest, receiveUpload, sweepUploads } = require("./upload.cjs");
const {
  AUTH_SESSION_MAX_AGE_SECONDS,
  authRequired,
  permissionsForUser,
  authSessionTokenFromRequest,
  authStatusResponse,
  authenticatedUser,
  expiredAuthSessionCookies,
  findPasswordUser,
  hasUploadAccess,
  hasMetadataWriteAccess,
  hasRatingWriteAccess,
  isAuthorized,
  isTrustedUnsafeRequest,
  loginAuthSessionCookies,
  parseCookies,
  pruneAuthSessions,
  resolveAuthUsers,
  sha256,
  sessionRouteFor,
  signedAuthSessionToken,
} = require("./auth.cjs");

import type { IncomingMessage, RequestListener, ServerResponse } from "http";
import type { Server as NetServer, Socket } from "net";
import type { ListenerScheme, ParsedRequest, Route } from "./requestRoute.cjs";
import type { SessionRoute } from "./auth.cjs";
import type { EpochState } from "./sessionEpoch.cjs";

interface AccessLogRecorder {
  record(entry: { event: string; ext?: string; fields?: string[]; ip: string; itemId?: string; libraryId?: string; method?: string; path?: string; size?: number; status?: number; type: "auth" | "browse" | "edit" | "view"; user?: string }): unknown;
  touch(ip: string, user?: string): void;
}

interface ViewerServerOptions {
  accessLog?: AccessLogRecorder | null;
  blockedAddresses?: Array<string | { address: string; addedAt?: number }>;
  /** Read the device address from X-Forwarded-For on the Tailscale route only (design §4.7). Off by default. */
  trustForwardedFor?: boolean;
  /** Refuse built-in HTTPS instead of serving it (S7, design §5). Defaults to the release's mode. */
  legacyHttpsHold?: boolean;
  /** How long a connection-check challenge stays valid (design §8.2). */
  connectionCheckLifetimeMs?: number;
  /** Experimental: sort item lists with an in-memory index of the open library, built on first use. */
  experimentalSort?: boolean;
  /** How long a sorted request waits for the index before answering with its progress. */
  sortIndexWaitMs?: number;
  /** How long an index update may go without progress before item types are taken from Eagle. */
  sortIndexStallMs?: number;
  uploadMaxBytes?: number;
  uploadRequestTimeoutMs?: number;
  uploadSweepIntervalMs?: number;
  /** Where uploads wait before Eagle imports them; the system temp folder by default. Tests give
   *  each viewer its own, since every viewer sweeps the folder it uses. */
  uploadDirectory?: string;
  /** How long a request other than an upload may take to send its body. */
  requestBodyTimeoutMs?: number;
  customDomain?: string;
  /**
   * The Tailscale HTTPS address as stored. When set (and accepted by the start check), requests from
   * this computer to that address are served on the external route (design §4.2).
   */
  externalUrl?: string;
  /**
   * The settings file's `.epoch` (settingsLock.cts epochPathFor), read by content on token checks.
   * Without one, the viewer keeps one fixed epoch for its life.
   */
  sessionEpochFile?: string;
  allowMetadataEditing?: boolean;
  authUsers?: AuthUser[];
  basicAuthUsername?: string;
  /** Where the library is read from; defaults to Eagle through `eagleClient`. */
  backend?: LibraryBackend;
  /**
   * Several libraries served at once (the standalone server). Each request is answered by the one
   * its library id names; see selectSession.
   */
  backends?: LibraryBackend[];
  eagleClient?: EagleClient;
  host?: string;
  httpsCertPath?: string;
  httpsEnabled?: boolean;
  httpsKeyPath?: string;
  passwordHash?: string;
  port?: number;
  publicDir?: string;
  sessionMaxAgeSeconds?: number;
  sessionSecret?: string;
  sharedLibraries?: string[] | null;
  /** Shared libraries limited to named users; ignored unless password protection is on. */
  libraryUserRules?: Array<{ path: string; users: string[] }>;
  viewerPassword?: string;
}

type UserRole = "admin" | "editor" | "viewer";

interface AuthUser {
  canUpload?: boolean;
  passwordHash: string;
  role: UserRole;
  username: string;
}

interface AuthSession {
  canUpload?: boolean;
  expiresAt: number;
  role: UserRole;
  username: string;
}

interface LoginFailure {
  count: number;
  firstFailedAt: number;
  lockedUntil: number;
}

interface JsonObject {
  [key: string]: unknown;
}

const INVALID_LOGIN_MESSAGE = "Invalid username or password";
const LOGIN_RATE_LIMIT_MESSAGE = "Too many failed login attempts. Try again later.";
/** The session epoch (design §4.4) is missing or unreadable: no sign-in could be checked later. */
const SETTINGS_UNREADABLE_MESSAGE = "Settings can't be read on this computer.";
const RATING_WRITE_FORBIDDEN_MESSAGE = "Rating editing is not allowed for this viewer";
const METADATA_WRITE_FORBIDDEN_MESSAGE = "Metadata editing is not allowed for this viewer";
const UPLOAD_FORBIDDEN_MESSAGE = "Uploading is not allowed for this viewer";
const LIBRARY_NOT_SHARED_MESSAGE = "The library open in Eagle is not shared";
const READ_ONLY_MESSAGE = "This server can't change the library";
const LIBRARY_FORBIDDEN_MESSAGE = "Your account can't open the library that is open in Eagle";
const LIBRARY_CHANGED_MESSAGE = "The library open in Eagle has changed";
const LIBRARY_REQUIRED_MESSAGE = "A library id is required for library requests";
const UNTAGGED_FOLDER_ID = "__untagged__";
const UNCATEGORIZED_FOLDER_ID = "__uncategorized__";

interface EagleLibraryInfo {
  name?: string;
  path?: string;
}

interface EagleItem {
  annotation?: unknown;
  data?: EagleItem[];
  ext?: string;
  filePath?: string;
  fileURL?: string;
  folders?: unknown;
  id?: string;
  isDeleted?: boolean;
  name?: string;
  star?: number;
  tags?: unknown;
  thumbnailPath?: string;
  thumbnailURL?: string;
  title?: string;
  url?: unknown;
}

interface ItemExtension {
  count: number;
  ext: string;
}

interface FolderScope {
  folderId: string;
  isUnfiled: boolean;
  isUntagged: boolean;
}

interface ItemTypesScan {
  complete: boolean;
  expiresAt: number;
  items: ItemExtension[];
  /** When a request last asked for this scan; a scan nobody asks for any more stops. */
  lastRequestedAt: number;
  /** Set once the scan is dropped or abandoned; it then stops before its next page. */
  stopped: boolean;
  value: Promise<ItemExtension[]>;
}

interface ItemTypesScans {
  libraryPath: string;
  /** Keyed by scope, least recently used first. */
  scans: Map<string, ItemTypesScan>;
}

interface EagleClient {
  appInfo(): Promise<unknown>;
  folders(): Promise<unknown>;
  addItemFromPath(input: { folderId?: string; name: string; path: string; tags?: string[] }): Promise<unknown>;
  itemById(id: string): Promise<EagleItem>;
  itemsByIds(ids: string[]): Promise<unknown[]>;
  /** Advanced Sort's index reads item metadata with this (see sortIndexSource). */
  sortIndexItems?(ids: string[]): Promise<unknown[]>;
  itemExtensions(options?: {
    folderId?: string | null;
    isUnfiled?: boolean;
    isUntagged?: boolean;
    onProgress?: (extensions: ItemExtension[]) => void;
    shouldStop?: () => boolean;
  }): Promise<ItemExtension[]>;
  legacyThumbnailPath(id: string): Promise<unknown>;
  listItems(options: {
    ext?: string | null;
    folderId?: string | null;
    isUntagged?: boolean;
    isUnfiled?: boolean;
    keywords?: string;
    limit?: string | number;
    offset?: string | number;
    rating?: string | null;
    tags?: string[];
  }): Promise<unknown>;
  listTags(options: { limit?: string | number; query?: string }): Promise<unknown>;
  searchItems(options: { limit?: string | number; offset?: string | number; query: string }): Promise<unknown>;
  smartFolderItems(options: { limit?: string | number; offset?: string | number; smartFolderId: string }): Promise<unknown>;
  smartFolders(): Promise<unknown>;
  tagCoverItem(tag: string): Promise<unknown>;
  tagOverview(): Promise<{ groups: unknown[]; starred: unknown[]; tags: unknown[] }>;
  updateItemMetadata(id: string, input: { annotation?: unknown; folders?: unknown; tags?: unknown; url?: unknown }): Promise<EagleItem>;
  updateItemStar(id: string, star: unknown): Promise<EagleItem>;
}

// Where every request reads the library from (libraryBackend.cts). `write` is absent on a read-only
// backend, and every write is then refused.
interface LibraryBackend extends Omit<EagleClient, "addItemFromPath" | "updateItemMetadata" | "updateItemStar"> {
  readonly kind: string;
  clearLibraryInfo?: () => void;
  lastLibraryInfo?: () => unknown;
  libraryInfo(): Promise<EagleLibraryInfo>;
  write?: Pick<EagleClient, "addItemFromPath" | "updateItemMetadata" | "updateItemStar">;
  /** A backend that keeps every item in memory sorts by itself; otherwise Advanced Sort builds an index. */
  sortIndexes?: SortIndexManager;
  /** False for an item whose file must not be served (in the trash, or in a locked folder). */
  isItemServable?(id: string): Promise<boolean>;
  /** The only way this backend's files are found, confined to the library (see media.cts). */
  resolveItemFile?(id: string, kind: "file" | "thumb"): Promise<string>;
  /** The library this backend always reads (a standalone backend); absent for Eagle's open library. */
  readonly libraryPath?: string;
  readonly name?: string;
  /** Starts reading the library; rejects when it can't be read. */
  open?(): Promise<void>;
  /** Where reading the library stands, without waiting for it. */
  state?(): { error: string; loaded: number; status: string; total: number };
}

interface LibraryUser {
  role?: string;
  username: string;
}

interface LibraryAccessPolicy {
  /** Pass the signed-in user (or null) to apply per-library users; leave it out to skip them. */
  status(libraryPath: unknown, user?: { role?: string; username: string } | null): "forbidden" | "not_shared" | "shared" | "unrestricted";
}

type SortIndexManager = ReturnType<typeof createLibraryIndexManager>;

interface ApiContext {
  /** The page came through the Tailscale address (design §4.2): the upload screen says Wi-Fi is best (§4.11). */
  viaTailscale?: boolean;
  /** Present only when the experimental sort is on. */
  sortIndexes: SortIndexManager | null;
  /**
   * Called when a request arrives; the returned function reports the open library's index, starting
   * its build if needed, but only while the server still runs and no library switch came in between,
   * so a request answered late never revives an index that stop() or a switch released.
   */
  sortIndexCheck: () => (libraryPath: string) => SortIndexState | null;
  sortIndexStallMs: number;
  sortIndexWaitMs: number;
  /** Bumped whenever Eagle reports a library switch. */
  libraryGeneration: () => number;
  /** Re-reads the open library from Eagle right before a write and throws if it changed. */
  confirmLibraryBeforeWrite: (res: ServerResponse) => Promise<void>;
  uploadMaxBytes: number;
  /** Undefined means the system temp folder (see uploadDirectory in ViewerServerOptions). */
  uploadDirectory?: string;
  getSession: () => LibraryBackend;
  libraryAccess: LibraryAccessPolicy;
  libraryId: (libraryPath: unknown) => string;
}

const defaultPublicDir = resolveDefaultPublicDir();
const MAX_JSON_BODY_BYTES = 1024 * 1024;
// In-flight requests get this long to finish after stop() before their sockets are destroyed.
const STOP_GRACE_MS = 1000;
const DEFAULT_ITEMS_LIMIT = 30;
const MAX_ITEMS_LIMIT = 1000;
const MAX_ITEMS_OFFSET = 1000000;
// The scan reads every item, which is slow for large libraries; new extensions show up after this.
const ITEM_TYPES_CACHE_MS = 10 * 60 * 1000;
// How long a request waits for the scan before answering with the extensions found so far.
const ITEM_TYPES_PROGRESS_WAIT_MS = 1000;
const itemTypesCache = new WeakMap<object, ItemTypesScans>();
// Each folder the viewer opens the type menu in keeps its own scan; the oldest are dropped past this.
const MAX_ITEM_TYPES_SCANS = 32;
// The viewer asks again about every ITEM_TYPES_PROGRESS_WAIT_MS while a scan runs, so a scan nobody
// has asked for in this long was left behind (the viewer moved to another folder) and stops.
const ITEM_TYPES_ABANDONED_MS = 30 * 1000;
// Eagle lists an uploaded item a little after the upload is answered (the viewer checks again for
// about this long), so scans started meanwhile may miss it and are not kept.
const ITEM_TYPES_UPLOAD_SETTLE_MS = 15 * 1000;
// Per client: until when, after an upload, type scans are not kept and sorted lists are not taken as whole.
const itemTypesSettleUntil = new WeakMap<object, number>();
// How long a sorted request waits for the index before answering in Eagle's order with progress.
const SORT_INDEX_WAIT_MS = 1000;
// An index update hears from Eagle every second or so; one that gets nowhere for this long has
// stalled (a NAS listing that hangs, say), so item types are taken from Eagle's scan instead.
const SORT_INDEX_STALL_MS = 15 * 1000;
const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_FAILURE_MAX_ENTRIES = 500;
const LOGIN_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_LOCK_MS = 5 * 60 * 1000;
const BLOCKED_LOG_INTERVAL_MS = 60 * 1000;
// Refused or failing requests tend to repeat, so the same one is logged at most this often.
const REPEATED_FAILURE_LOG_INTERVAL_MS = 60 * 1000;
const MAX_RECENT_FAILURES = 1000;

class HttpError extends Error {
  code: string;
  status: number;

  constructor(status: number, message: string, code = "") {
    super(message);
    this.code = code;
    this.status = status;
  }
}

interface LibraryGuard {
  currentLibraryId(): string;
  stillOpen(): boolean;
  // With library protection on: asks Eagle again which library is open, once, after the answer
  // was read and before it is sent. The cached info can lag a switch by a few seconds, while Eagle
  // already answers from the new library, which this user may not be allowed to open.
  confirmOpen?: () => Promise<unknown>;
}

// Pinned requests remember which library they were admitted for; sendJson and media streaming
// consult this right before responding so a switch during the request never leaks the new library.
const libraryGuards = new WeakMap<ServerResponse, LibraryGuard>();

const REQUEST_BODY_TIMEOUT_MS = 60 * 1000;

// The server's requestTimeout has to cover a whole upload. Everything else sends little or nothing,
// so it doesn't get that long to hold a connection open. Only the body is timed: a slow download
// or a paused video is a finished request.
function dropStalledRequestBody(req: IncomingMessage, res: ServerResponse, timeoutMs: number) {
  // Kept here because req.socket can be null once the request has closed.
  const { socket } = req;
  const timer = setTimeout(() => {
    // The socket, since answering early closes the request while the body is still outstanding.
    if (!req.complete) socket.destroy();
  }, timeoutMs);
  timer.unref?.();
  const stopIfDone = () => {
    if (req.complete || socket.destroyed) clearTimeout(timer);
  };
  req.once("close", stopIfDone);
  res.once("close", stopIfDone);
}

function createViewerServer({
  accessLog: requestedAccessLog = null,
  blockedAddresses = [],
  customDomain = "",
  externalUrl = "",
  host = "0.0.0.0",
  allowMetadataEditing = false,
  authUsers = [],
  port = 41532,
  publicDir = defaultPublicDir,
  viewerPassword = "",
  passwordHash = "",
  basicAuthUsername = "eagle",
  httpsEnabled = false,
  httpsCertPath = "",
  httpsKeyPath = "",
  sessionMaxAgeSeconds = AUTH_SESSION_MAX_AGE_SECONDS,
  sessionSecret = "",
  sessionEpochFile = "",
  sharedLibraries = null,
  libraryUserRules = [],
  trustForwardedFor = false,
  legacyHttpsHold = LEGACY_HTTPS_HOLD,
  connectionCheckLifetimeMs,
  experimentalSort = false,
  sortIndexWaitMs = SORT_INDEX_WAIT_MS,
  sortIndexStallMs = SORT_INDEX_STALL_MS,
  uploadMaxBytes = MAX_UPLOAD_BYTES,
  uploadRequestTimeoutMs = UPLOAD_REQUEST_TIMEOUT_MS,
  uploadSweepIntervalMs = UPLOAD_SWEEP_INTERVAL_MS,
  uploadDirectory,
  requestBodyTimeoutMs = REQUEST_BODY_TIMEOUT_MS,
  backend,
  backends = [],
  eagleClient = createEagleClient(),
}: ViewerServerOptions = {}) {
  let serverInstance: NetServer | null = null;
  let uploadSweepTimer: ReturnType<typeof setInterval> | null = null;
  let state = "stopped";
  let boundAddress = "";
  let boundPort = 0;
  let lastError = "";
  let requestCount = 0;
  const resolvedAuthUsers = resolveAuthUsers({ allowMetadataEditing, authUsers, basicAuthUsername, passwordHash, viewerPassword });
  // The start check again, on what this viewer was actually given (design §4.6). Callers check
  // first; this keeps a refused combination from ever reaching a listener.
  const refused = startBlock(planServer({ externalUrl, host, httpsEnabled, hasUsers: resolvedAuthUsers.length > 0, legacyHttpsHold }));
  if (refused) throw new StartBlockedError(refused);
  const trustedCustomDomain = normalizeCustomDomain(customDomain);
  // Valid here: the start check above refuses an invalid address.
  const external: { origin: string; authority: { host: string; port: number | null } } | null = externalUrlIsSet(externalUrl) ? normalizeExternalUrl(externalUrl) : null;
  // A Tailscale name needs no switch (S6e, decision 19.7): its route is Tailscale Serve on this
  // computer, which sends one X-Forwarded-For line. Any other address keeps the saved setting.
  const forwardedFor = trustForwardedFor || Boolean(external && isTailscaleHost(external.authority.host));
  const sessionEpoch = createSessionEpochReader({ file: sessionEpochFile });
  // The external route signs and checks sessions only under a settings file's epoch, so Sign out
  // all devices and an address change always reach them. A viewer given no file refuses them there.
  const externalEpoch = sessionEpochFile ? sessionEpoch.current : (): EpochState => ({ status: "missing" });
  const resolvedSessionSecret = String(sessionSecret || "").trim() || randomBytes(32).toString("base64url");
  const authSessions = new Map<string, AuthSession>();
  const revokedAuthSessions = new Set<string>();
  const loginFailures = new Map<string, LoginFailure>();
  // Logging is never allowed to affect a request: a failure here only loses the log entry.
  const accessLog: AccessLogRecorder | null = requestedAccessLog && {
    record(entry) {
      try {
        return requestedAccessLog.record(entry);
      } catch {
        return undefined;
      }
    },
    touch(ip, user) {
      try {
        requestedAccessLog.touch(ip, user);
      } catch {
        // Only the connected count misses it.
      }
    },
  };
  const blockList = createAddressBlockList(blockedAddresses);
  // A blocked client usually retries in a loop, so each address is logged at most once a minute.
  const blockedLogDue = createLogCooldown(BLOCKED_LOG_INTERVAL_MS, LOGIN_FAILURE_MAX_ENTRIES);
  const logBlocked = (ip: string, path = "") => {
    if (!accessLog || !blockedLogDue(ip)) return;
    accessLog.record({ type: "auth", event: "blocked", ip, path, status: 403 });
  };
  // The same for a request to an address this server doesn't serve, per client and Host.
  const misdirectedLogDue = createLogCooldown(BLOCKED_LOG_INTERVAL_MS, LOGIN_FAILURE_MAX_ENTRIES);
  const logMisdirected = (ip: string, host: string, path: string) => {
    if (!accessLog || !misdirectedLogDue(`${ip}\u0000${host}`)) return;
    accessLog.record({ type: "auth", event: "misdirected", ip, path, status: 421 });
  };
  // Per-library users need a signed-in user to check; without password protection they are not applied.
  const libraryAccess: LibraryAccessPolicy = createLibraryAccessPolicy(sharedLibraries, resolvedAuthUsers.length ? libraryUserRules : []);
  const libraryId = (libraryPath: unknown) => libraryIdFor(libraryPath, resolvedSessionSecret);
  // Reads through Eagle unless a backend is given (a test, or later a server that reads the library folder).
  const multiLibrary = backends.length > 0;
  const currentSession: LibraryBackend = multiLibrary ? backends[0] : backend ?? createEagleApiBackend({ client: eagleClient });
  const sessions: LibraryBackend[] = multiLibrary ? backends : [currentSession];
  const sessionIds = new Map(sessions.map((session) => [session, libraryId(session.libraryPath)]));
  // With Advanced Sort on, the index is built in the background when the server starts (and after a
  // library switch) and kept while the server runs, so sorting is ready before anyone asks for it.
  // A backend that keeps every item in memory brings its own index, but it too sorts only with
  // Advanced Sort on: the plugin and the standalone server follow the same setting.
  const sortIndexes: SortIndexManager | null = experimentalSort
    ? currentSession.sortIndexes ?? createLibraryIndexManager({ idleMs: Infinity, sourceFor: () => sortIndexSource(currentSession, () => libraryGeneration) })
    : null;
  const sortIndexesFor = (session: LibraryBackend) => (experimentalSort ? session.sortIndexes ?? sortIndexes : null);
  const sortIndexCheckFor = (manager: SortIndexManager | null) => () => {
    const admittedGeneration = libraryGeneration;
    return (libraryPath: string) => manager && state === "running" && admittedGeneration === libraryGeneration
      ? sortIndexState(manager, libraryPath)
      : null;
  };
  const sortIndexCheck = sortIndexCheckFor(sortIndexes);
  let sortWarmRun = 0;
  const warmSortIndex = async () => {
    if (multiLibrary) {
      // One at a time, in the order given, so the first library is ready soonest. A library asked
      // for meanwhile starts reading at once; one that can't be read is retried when asked for.
      const run = ++sortWarmRun;
      for (const session of sessions) {
        if (run !== sortWarmRun) return;
        await session.open?.().catch(() => {});
      }
      return;
    }
    if (!sortIndexes) return;
    const run = ++sortWarmRun;
    const check = sortIndexCheck();
    const library = await currentSession.libraryInfo().catch(() => null) as EagleLibraryInfo | null;
    if (run !== sortWarmRun || !library?.path) return;
    check(String(library.path));
  };
  // Bumped whenever the plugin reports a library switch.
  let libraryGeneration = 0;
  // What was known when Eagle reported a switch; it stays readable until Eagle is asked again.
  let libraryInfoBeforeSwitch: unknown = null;
  // Asks Eagle which library is open now, per backend. A caller shares a request only with one that
  // started after it asked, so the answer always comes from after the caller's own reads.
  const freshInfoBySession = new WeakMap<LibraryBackend, { asking: Promise<unknown> | null; next: Promise<unknown> | null }>();
  const freshLibraryInfo = (session: LibraryBackend): Promise<unknown> => {
    let fresh = freshInfoBySession.get(session);
    if (!fresh) {
      fresh = { asking: null, next: null };
      freshInfoBySession.set(session, fresh);
    }
    const state = fresh;
    if (!state.asking) {
      session.clearLibraryInfo?.();
      const asking = Promise.resolve(session.libraryInfo());
      state.asking = asking;
      asking.then(() => {}, () => {}).then(() => {
        if (state.asking === asking) state.asking = null;
      });
      return asking;
    }
    state.next ??= state.asking.then(() => {}, () => {}).then(() => {
      state.next = null;
      return freshLibraryInfo(session);
    });
    return state.next;
  };
  const trackLibrary = (res: ServerResponse, session: LibraryBackend, admittedLibraryId: string, admittedGeneration: number, user: LibraryUser | null, confirm: boolean) => {
    // Only the id of a library this user may open is ever reported, even when a request is refused mid-way.
    const currentLibraryId = () => {
      const library = session.lastLibraryInfo?.() as EagleLibraryInfo | null | undefined;
      return library && libraryOpenFor(library.path, user) ? libraryId(library.path) : "";
    };
    libraryGuards.set(res, {
      currentLibraryId,
      stillOpen: () => admittedGeneration === libraryGeneration && currentLibraryId() === admittedLibraryId,
      ...(confirm ? { confirmOpen: () => freshLibraryInfo(session) } : {}),
    });
  };
  // Only Eagle's open library can change under a request; a standalone backend always reads the
  // library it was given, so its answers need no second look.
  const confirmOpenLibrary = (session: LibraryBackend, protectedLibraries: boolean) => protectedLibraries && !session.libraryPath;
  // One snapshot of the open library decides sharing, the id check, and the X-Library-Id header.
  // The switch generation is read before that snapshot, so a switch at any point (between checks,
  // or while Eagle answers) fails closed instead of admitting the new library.
  const libraryOpenFor = (libraryPath: unknown, user: LibraryUser | null) => {
    const status = libraryAccess.status(libraryPath, user);
    return status === "shared" || status === "unrestricted";
  };
  // The backend a request is for. With one library, always that one. With several, the one its
  // library id names; without an id (health, connect, a first visit), or with one that names no
  // library of this server (an id from before a restart), the first one this user may open.
  // Pinned requests with an unknown id get null and are refused as a library change.
  const selectSession = (req: IncomingMessage, url: URL, user: LibraryUser | null): LibraryBackend | null => {
    if (!multiLibrary) return currentSession;
    const requested = String(req.headers["x-library-id"] || url.searchParams.get("library") || "").trim();
    const named = requested ? sessions.find((session) => sessionIds.get(session) === requested) : undefined;
    if (named) return named;
    if (requested && libraryPinFor(url.pathname) !== "none") return null;
    return sessions.find((session) => libraryOpenFor(session.libraryPath, user)) ?? currentSession;
  };
  const admitLibraryRequest = async (req: IncomingMessage, url: URL, res: ServerResponse, user: LibraryUser | null, session: LibraryBackend = currentSession) => {
    const isHealth = url.pathname === "/api/health";
    const pin = libraryPinFor(url.pathname);
    const protectedLibraries = libraryAccess.status(null) !== "unrestricted";
    const admittedGeneration = libraryGeneration;
    let openLibrary: EagleLibraryInfo | null = null;
    try {
      openLibrary = await session.libraryInfo();
    } catch (error) {
      // With protection on, a library that cannot be read is never served; health still answers.
      if (protectedLibraries && !isHealth) throw error;
    }
    const switched = admittedGeneration !== libraryGeneration;
    const status = openLibrary ? libraryAccess.status(openLibrary.path, user) : "not_shared";
    const shared = status !== "not_shared";
    const open = status === "shared" || status === "unrestricted";
    // The id of a library this user may not open is never sent, so it cannot be replayed after a switch.
    const openLibraryId = openLibrary && open && !switched ? libraryId(openLibrary.path) : "";
    if (openLibraryId) res.setHeader("X-Library-Id", openLibraryId);
    if (isHealth) return true;
    if (switched) {
      sendJson(res, 409, { error: LIBRARY_CHANGED_MESSAGE, code: "LIBRARY_CHANGED" });
      return false;
    }
    if (protectedLibraries && !shared) {
      sendLibraryNotShared(res);
      return false;
    }
    // Checked on every request, not only at sign-in: a session outlives a library switch in Eagle.
    if (status === "forbidden") {
      sendLibraryForbidden(res);
      return false;
    }
    if (pin === "none") {
      // /api/connect waits for its body and then reads the library again, so its answer is guarded too.
      if (openLibraryId) trackLibrary(res, session, openLibraryId, admittedGeneration, user, confirmOpenLibrary(session, protectedLibraries));
      return true;
    }
    const expectedLibraryId = String(req.headers["x-library-id"] || url.searchParams.get("library") || "").trim();
    if (!expectedLibraryId) {
      sendJson(res, 400, { error: LIBRARY_REQUIRED_MESSAGE, code: "LIBRARY_REQUIRED" });
      return false;
    }
    if (!openLibraryId) {
      // The open library cannot be confirmed, so a pinned request is never answered.
      sendJson(res, 502, { error: "Unable to reach Eagle API" });
      return false;
    }
    if (expectedLibraryId !== openLibraryId) {
      sendJson(res, 409, { error: LIBRARY_CHANGED_MESSAGE, code: "LIBRARY_CHANGED" });
      return false;
    }
    trackLibrary(res, session, openLibraryId, admittedGeneration, user, confirmOpenLibrary(session, protectedLibraries));
    return true;
  };
  const confirmLibraryBeforeWrite = async (res: ServerResponse, session: LibraryBackend = currentSession) => {
    const guard = libraryGuards.get(res);
    if (!guard) return;
    session.clearLibraryInfo?.();
    await session.libraryInfo();
    if (!guard.stillOpen()) throw new HttpError(409, LIBRARY_CHANGED_MESSAGE, "LIBRARY_CHANGED");
  };

  // The connection check's one pending challenge (design §8.2): this viewer's memory only.
  const connectionChecks = createConnectionCheckRegistry(connectionCheckLifetimeMs ? { lifetimeMs: connectionCheckLifetimeMs } : {});
  const listenerScheme: ListenerScheme = httpsEnabled ? "https" : "http";
  // Before anything else reads the request: only a well-formed request to an address this server
  // serves gets further, whatever its method and whether or not it is signed in. Refused requests
  // are answered here.
  const admitRequest = (req: IncomingMessage, res: ServerResponse): (ParsedRequest & { peer: string; route: Route }) | null => {
    const parsed = parseRequest(req, listenerScheme);
    if (!parsed.ok) {
      refuseRequest(res, parsed.status);
      return null;
    }
    const peer = normalizeClientAddress(clientAddress(req));
    const route = classifyRoute(parsed.request, { customDomain: trustedCustomDomain, external: external?.authority, listenerPort: boundPort, peer });
    if (!route) {
      logMisdirected(peer, parsed.request.authority.host, parsed.request.target.pathname);
      refuseRequest(res, 421);
      return null;
    }
    return { ...parsed.request, peer, route };
  };
  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const admitted = admitRequest(req, res);
      if (!admitted) return;
      const { authority, peer, route, target: url } = admitted;
      if (url.pathname !== UPLOAD_PATH) dropStalledRequestBody(req, res, requestBodyTimeoutMs);
      // The log, the block list and the sign-in lockout all use this address. A direct client is the
      // socket peer, already checked when it connected; X-Forwarded-For counts only on the external
      // route, whose peer is the Tailscale proxy on this computer (design §4.7).
      const requestAddress = route === "external" && forwardedFor ? forwardedClientAddress(req, peer) : peer;
      if (blockList.isBlocked(requestAddress)) {
        logBlocked(requestAddress, url.pathname);
        res.writeHead(403, { ...securityHeaders, "Connection": "close", "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Access from this address is blocked" }));
        return;
      }
      // The connection check (design §8.2): only on the Tailscale route, before sign-in, and never
      // logged with its header. 204 only for the pending challenge, once.
      if (url.pathname === CONNECTION_CHECK_PATH) {
        const accepted = route === "external" && req.method === "GET" && connectionChecks.accept(req.headers[CONNECTION_CHECK_HEADER]);
        res.writeHead(accepted ? 204 : 404, { ...securityHeaders, "Cache-Control": "no-store", "Connection": "close" });
        res.end();
        return;
      }
      // Stays on this computer, so it names the open library even when it isn't shared with this visitor.
      // No extra Eagle lookup for this: left empty when the last known library may no longer be open.
      // The backend this request is for, once known (see selectSession).
      let requestSession = currentSession;
      const logLibraryId = () => {
        const library = requestSession.lastLibraryInfo?.() as EagleLibraryInfo | null | undefined;
        return library && library !== libraryInfoBeforeSwitch ? libraryId(library.path) : "";
      };
      const recordAuth: AuthContext["recordAuth"] = (event, username, status) => {
        try {
          accessLog?.record({ type: "auth", event, ip: requestAddress, libraryId: logLibraryId(), method: req.method, path: url.pathname, status, user: username });
        } catch {
          // A sign-in never depends on its log entry.
        }
      };
      const sessionRoute = sessionRouteFor(route, { externalOrigin: external?.origin, listenerScheme });
      const auth = { authSessions, clientAddress: requestAddress, epoch: route === "external" ? externalEpoch : sessionEpoch.current, loginFailures, recordAuth, revokedAuthSessions, sessionRoute, sessionMaxAgeSeconds, sessionSecret: resolvedSessionSecret, users: resolvedAuthUsers, readOnly: !currentSession.write };
      // A refused upload must not make this server read the rest of a large body before moving on.
      if (url.pathname === UPLOAD_PATH) res.setHeader("Connection", "close");
      // A write through the Tailscale address must come from a page on exactly that origin.
      if (!isTrustedUnsafeRequest(req, route === "external" && external ? external : authority)) {
        sendJson(res, 403, { error: "Cross-origin writes are not allowed" });
        return;
      }
      const countRequest = () => attachRequestCounter(res, ({ status }) => {
        requestCount += 1;
        if (accessLog) logAccess(accessLog, req, res, url, status, authenticatedUser(req, auth)?.username || "", requestAddress, logLibraryId());
      });
      if (url.pathname.startsWith("/api/")) {
        countRequest();
        if (await handleAuthRoutes(req, url, res, auth)) return;
        const selected = selectSession(req, url, authenticatedUser(req, auth));
        if (url.pathname === "/api/library-status") {
          await handleLibraryStatus(req, res, selected ?? currentSession, libraryAccess, authenticatedUser(req, auth));
          return;
        }
        if (!isAuthorized(req, auth)) {
          sendAuthRequired(res);
          return;
        }
        if (url.pathname === "/api/libraries") {
          // The plugin (no standalone backends) lists none: the viewer then shows no library picker.
          handleLibraries(req, res, multiLibrary ? sessions : [], sessionIds, libraryAccess, authenticatedUser(req, auth));
          return;
        }
        if (!selected) {
          sendJson(res, 409, { error: LIBRARY_CHANGED_MESSAGE, code: "LIBRARY_CHANGED" });
          return;
        }
        requestSession = selected;
        if (!(await admitLibraryRequest(req, url, res, authenticatedUser(req, auth), selected))) return;
        const selectedSortIndexes = sortIndexesFor(selected);
        await handleApi(req, url, res, {
          auth,
          confirmLibraryBeforeWrite: (response: ServerResponse) => confirmLibraryBeforeWrite(response, selected),
          getSession: () => selected,
          libraryAccess,
          libraryId,
          sortIndexes: selectedSortIndexes,
          sortIndexCheck: selectedSortIndexes === sortIndexes ? sortIndexCheck : sortIndexCheckFor(selectedSortIndexes),
          sortIndexStallMs,
          sortIndexWaitMs,
          libraryGeneration: () => libraryGeneration,
          uploadDirectory,
          uploadMaxBytes,
          viaTailscale: route === "external",
        });
        return;
      }
      const fileMatch = url.pathname.match(/^\/file\/([^/]+)(?:\/[^/]+)?$/);
      if (fileMatch) {
        countRequest();
        if (!isAuthorized(req, auth)) {
          sendAuthRequired(res);
          return;
        }
        const selected = selectSession(req, url, authenticatedUser(req, auth));
        if (!selected) {
          sendJson(res, 409, { error: LIBRARY_CHANGED_MESSAGE, code: "LIBRARY_CHANGED" });
          return;
        }
        requestSession = selected;
        if (!(await admitLibraryRequest(req, url, res, authenticatedUser(req, auth), selected))) return;
        await streamItemMedia(decodeURIComponent(fileMatch[1]), "file", req, res, selected, () => confirmLibraryStillOpen(res));
        return;
      }
      await serveStatic(url.pathname, res, publicDir);
    } catch (error) {
      const status = error instanceof HttpError || error instanceof EagleRequestError || error instanceof UploadError
        ? (error as { status: number }).status
        : 500;
      const code = error instanceof HttpError && error.code ? { code: error.code } : {};
      sendJson(res, status, { error: errorMessage(error) || "Internal server error", ...code });
    }
  };
  const openSockets = new Set<Socket>();
  // Built on the first start, so the certificate files are read only when the server starts.
  let server: NetServer | null = null;
  const buildServer = () => {
    const built = createProtocolServer({ httpsCertPath, httpsEnabled, httpsKeyPath }, handleRequest);
    admitBeforeExpectations(built, {
      admit: (req: IncomingMessage, res: ServerResponse) => Boolean(admitRequest(req, res)),
      expectationFailed: (res: ServerResponse) => refuseRequest(res, 417),
    });
    (built as NetServer & { requestTimeout?: number }).requestTimeout = uploadRequestTimeoutMs;
    // The raw TCP socket is reported for both HTTP and HTTPS, so destroying it also ends TLS sessions.
    built.on("connection", (socket: Socket) => {
      const remote = socket.remoteAddress || "";
      if (blockList.isBlocked(remote)) {
        logBlocked(normalizeClientAddress(remote));
        socket.destroy();
        return;
      }
      openSockets.add(socket);
      socket.once("close", () => openSockets.delete(socket));
    });
    return built;
  };

  return {
    async start() {
      if (state === "running") return this.status();
      state = "starting";
      void sweepUploads({ directory: uploadDirectory });
      lastError = "";
      try {
        const listening = server ??= buildServer();
        await new Promise<void>((resolveStart, rejectStart) => {
          listening.once("error", rejectStart);
          listening.listen(port, host, () => {
            listening.off("error", rejectStart);
            resolveStart();
          });
        });
        serverInstance = listening;
        const address = listening.address();
        boundAddress = typeof address === "object" && address ? address.address : host;
        boundPort = typeof address === "object" && address ? address.port : port;
        state = "running";
        uploadSweepTimer = setInterval(() => void sweepUploads({ directory: uploadDirectory }), uploadSweepIntervalMs);
        uploadSweepTimer.unref?.();
        void warmSortIndex();
        return this.status();
      } catch (error) {
        state = "error";
        lastError = errorMessage(error);
        throw error;
      }
    },

    async stop() {
      connectionChecks.discard();
      sortWarmRun += 1;
      sortIndexes?.release();
      for (const session of sessions) if (session.sortIndexes && session.sortIndexes !== sortIndexes) session.sortIndexes.release();
      if (uploadSweepTimer) clearInterval(uploadSweepTimer);
      uploadSweepTimer = null;
      if (!serverInstance || state === "stopped") {
        state = "stopped";
        return this.status();
      }
      state = "stopping";
      const closingServer = serverInstance;
      // close() only stops accepting; it waits for every open socket, so keep-alive connections
      // and long media streams would keep stop() pending until the browser lets go.
      const closed = new Promise<void>((resolveStop, rejectStop) => {
        closingServer.close((error?: Error) => {
          if (error) rejectStop(error);
          else resolveStop();
        });
      });
      closeIdleSockets(closingServer);
      const forceTimer = setTimeout(() => {
        for (const socket of openSockets) socket.destroy();
      }, STOP_GRACE_MS);
      try {
        await closed;
      } finally {
        clearTimeout(forceTimer);
      }
      serverInstance = null;
      boundAddress = "";
      boundPort = 0;
      state = "stopped";
      return this.status();
    },

    status() {
      pruneAuthSessions(authSessions);
      return {
        state,
        host,
        port: boundPort || port,
        boundAddress,
        boundPort,
        lastError,
        activeSessions: authSessions.size,
        requestCount,
        ...(sortIndexes ? { sortIndex: loadedSortIndexState(sortIndexes) } : {}),
      };
    },

    // Takes effect for the next request; open connections from a newly blocked address are closed.
    setBlockedAddresses(next: Array<string | { address: string; addedAt?: number }>) {
      blockList.replace(next);
      for (const socket of openSockets) {
        if (blockList.isBlocked(socket.remoteAddress || "")) socket.destroy();
      }
    },

    // Asks Eagle which library is open, for the access log when the server starts.
    async openLibraryId() {
      const library = await currentSession.libraryInfo();
      return libraryId(library?.path);
    },

    // One connection check (design §8.2). A new one, stop() or discardConnectionCheck() ends it.
    beginConnectionCheck() {
      return state === "running" ? connectionChecks.begin() : null;
    },

    discardConnectionCheck() {
      connectionChecks.discard();
    },

    // The plugin has just written a new session epoch itself: read it now, not within the interval.
    refreshSessionEpoch() {
      sessionEpoch.refresh();
    },

    // Called when Eagle reports a library switch so no request is answered from stale library info,
    // including requests that are already in progress.
    notifyLibraryChanged() {
      libraryGeneration += 1;
      sortIndexes?.release();
      // Scans still running read the newly opened library now, so none of them may be kept.
      dropItemTypeScans(currentSession);
      libraryInfoBeforeSwitch = currentSession.lastLibraryInfo?.();
      currentSession.clearLibraryInfo?.();
      void warmSortIndex();
    },

    server,
  };
}

// The libraries this server serves that this user may open, for the viewer's library picker. Only
// ids and names are sent: paths reveal the host's directory layout. `status` says whether the
// library has been read yet ("ready"), is being read ("building"), or can't be read ("failed").
function handleLibraries(req: IncomingMessage, res: ServerResponse, sessions: LibraryBackend[], sessionIds: Map<LibraryBackend, string>, libraryAccess: LibraryAccessPolicy, user: LibraryUser | null) {
  if (req.method !== "GET") {
    sendMethodNotAllowed(res, ["GET"]);
    return;
  }
  const libraries = sessions
    .filter((session) => {
      const status = libraryAccess.status(session.libraryPath, user);
      return status === "shared" || status === "unrestricted";
    })
    .map((session) => {
      const state = session.state?.();
      const status = !state || state.status === "ready" ? "ready" : state.status === "failed" ? "failed" : "building";
      return {
        id: sessionIds.get(session) || "",
        name: String(session.name || ""),
        status,
        ...(state && status === "building" ? { loaded: state.loaded, total: state.total } : {}),
      };
    });
  sendJson(res, 200, { libraries });
}

// Public so the viewer can show the offline page before sign-in. It never names the library,
// and with protection off it answers without asking Eagle.
// A visitor who is not signed in never learns who may open the library; "forbidden" is only
// reported to a signed-in user the library is not shared with.
async function handleLibraryStatus(req: IncomingMessage, res: ServerResponse, session: LibraryBackend, libraryAccess: LibraryAccessPolicy, user: LibraryUser | null) {
  if (req.method !== "GET") {
    sendMethodNotAllowed(res, ["GET"]);
    return;
  }
  let libraryStatus: "forbidden" | "not_shared" | "shared" | null = "shared";
  if (libraryAccess.status(null) !== "unrestricted") {
    const library = await session.libraryInfo().catch(() => null);
    const status = library ? libraryAccess.status(library.path, user ?? undefined) : null;
    libraryStatus = status === null ? null : status === "not_shared" ? "not_shared" : status === "forbidden" ? "forbidden" : "shared";
  }
  sendJson(res, 200, { libraryStatus });
}

type LibraryPin = "none" | "required";

// Viewers send the library id they connected to, as the X-Library-Id header on fetches or a
// `library` query parameter on media URLs (media elements cannot send headers).
// Every request that reads or changes library data must name the library it expects, because an
// item or folder id alone could match whichever library Eagle has open. `/api/connect` and
// `/api/health` hand out the id, so they are never pinned (auth routes and /api/library-status are
// answered before this check).
function libraryPinFor(pathname: string): LibraryPin {
  if (pathname === "/api/connect" || pathname === "/api/health") return "none";
  return "required";
}

// Node 18.2+ can drop keep-alive sockets that have no request in flight right away.
function closeIdleSockets(server: NetServer) {
  (server as NetServer & { closeIdleConnections?: () => void }).closeIdleConnections?.();
}

const REFUSAL_MESSAGES = {
  400: "Bad request",
  417: "Expectation failed",
  421: "This address isn't served here.",
  431: "Too many request headers",
};

// Sent before sign-in, so it names nothing about this server or the library.
function refuseRequest(res: ServerResponse, status: keyof typeof REFUSAL_MESSAGES) {
  res.writeHead(status, { ...securityHeaders, "Connection": "close", "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: REFUSAL_MESSAGES[status] }));
}

// Whether a repeating event is due to be logged again for this key: at most once per interval. When
// the map is full, keys whose interval has passed make room; if none has, a new key isn't logged
// until one does, so a key logged recently is never logged again early.
function createLogCooldown(intervalMs: number, maxEntries: number) {
  const loggedAt = new Map<string, number>();
  return (key: string) => {
    const at = Date.now();
    const last = loggedAt.get(key);
    if (last !== undefined && at - last < intervalMs) return false;
    if (last === undefined && loggedAt.size >= maxEntries) {
      for (const [entry, time] of loggedAt) if (at - time >= intervalMs) loggedAt.delete(entry);
      if (loggedAt.size >= maxEntries) return false;
    }
    loggedAt.set(key, at);
    return true;
  };
}

function createProtocolServer({ httpsCertPath = "", httpsEnabled = false, httpsKeyPath = "" }: {
  httpsCertPath?: string;
  httpsEnabled?: boolean;
  httpsKeyPath?: string;
}, handler: RequestListener): NetServer {
  if (!httpsEnabled) return applyHeaderLimits(createHttpServer({ maxHeaderSize: MAX_HEADER_BYTES }, handler));
  const keyPath = String(httpsKeyPath || "").trim();
  const certPath = String(httpsCertPath || "").trim();
  if (!keyPath || !certPath) {
    throw new Error("HTTPS requires both certificate and key paths");
  }
  return applyHeaderLimits(createHttpsServer({
    cert: readFileSync(certPath),
    key: readFileSync(keyPath),
    maxHeaderSize: MAX_HEADER_BYTES,
  }, handler));
}

// Item metadata for Advanced Sort's index, from Eagle. An index belongs to one library, and Eagle
// answers for whichever library is open, so an answer is refused once Eagle reports a switch (the
// index is released then anyway).
function sortIndexSource(client: Pick<LibraryBackend, "sortIndexItems">, libraryGeneration: () => number) {
  const generation = libraryGeneration();
  return {
    async fetchItems(ids: string[]) {
      if (!client.sortIndexItems) throw new Error("This Eagle client can't list items for the sort index");
      if (libraryGeneration() !== generation) throw new Error(LIBRARY_CHANGED_MESSAGE);
      const items = await client.sortIndexItems(ids);
      if (libraryGeneration() !== generation) throw new Error(LIBRARY_CHANGED_MESSAGE);
      return items;
    },
  };
}

// Stops every type scan of this client and forgets their results: after a library switch, an edit
// that changes which items a folder (or the unfiled or untagged items) holds, or once Advanced
// Sort's index answers instead.
function dropItemTypeScans(client: object) {
  for (const scan of itemTypesCache.get(client)?.scans.values() ?? []) scan.stopped = true;
  itemTypesCache.delete(client);
}

// After an upload, also keeps no scan for a while, until Eagle lists the new item.
function dropItemTypeScansAfterUpload(client: object) {
  dropItemTypeScans(client);
  itemTypesSettleUntil.set(client, Date.now() + ITEM_TYPES_UPLOAD_SETTLE_MS);
}

// True while an upload settles: Eagle may list the new item before mtime.json (and so the index) does.
function uploadSettling(client: object) {
  return Date.now() < (itemTypesSettleUntil.get(client) ?? 0);
}

// Whether a new type scan of Eagle must start: none, a stopped one, or one whose result expired.
function needsItemTypeScan(scan: ItemTypesScan | undefined) {
  return !scan || scan.stopped || (scan.complete && scan.expiresAt <= Date.now());
}

// Whether a type scan of Eagle for this scope can answer: still running, or finished and not expired.
function usableItemTypeScan(client: object, libraryPath: string, scope: FolderScope) {
  const cache = itemTypesCache.get(client);
  const scan = cache?.libraryPath === libraryPath ? cache.scans.get(itemTypesScanKey(scope)) : undefined;
  return Boolean(scan && !scan.stopped && (!scan.complete || scan.expiresAt > Date.now()));
}

function itemTypesScanKey(scope: FolderScope) {
  return JSON.stringify([scope.folderId, scope.isUnfiled, scope.isUntagged]);
}

// The folder (or the unfiled or untagged items) a request's folderId names.
function folderScope(folderId: string | null): FolderScope {
  const id = String(folderId || "").trim();
  return {
    folderId: id === UNTAGGED_FOLDER_ID || id === UNCATEGORIZED_FOLDER_ID ? "" : id,
    isUnfiled: id === UNCATEGORIZED_FOLDER_ID,
    isUntagged: id === UNTAGGED_FOLDER_ID,
  };
}

// The extensions of the items in one folder (or the whole library), ignoring every other filter, so
// the type menu offers what the folder holds. With Advanced Sort's index ready they are counted from
// it at once; otherwise Eagle is scanned page by page. Eagle answers for whichever library is open,
// so nothing read across a library switch is kept or returned.
async function cachedItemTypes(
  session: LibraryBackend,
  scope: FolderScope,
  sortIndexes: SortIndexManager | null,
  libraryGeneration: () => number,
  sortIndexStallMs: number,
) {
  const admittedGeneration = libraryGeneration();
  const switched = () => libraryGeneration() !== admittedGeneration;
  const library = await session.libraryInfo().catch(() => null);
  if (switched()) throw new HttpError(409, LIBRARY_CHANGED_MESSAGE, "LIBRARY_CHANGED");
  const libraryPath = String((library as { path?: unknown } | null)?.path || "");
  const index = sortIndexes && libraryPath ? sortIndexes.loaded(libraryPath) : null;
  // Right after an upload, Eagle lists the new item before it records it in mtime.json, so the index
  // can still count the library without it; Eagle is scanned (and the scan not kept) meanwhile.
  let settling = uploadSettling(session);
  if (index?.status === "ready" && !settling) {
    const counts = await index.extensionCounts(scope);
    // The count checks the library first, which can take a moment. Meanwhile Eagle may have opened
    // another library, or an upload may have finished (and another request started a scan of Eagle
    // to include the new item): the count is then out of date, and that scan must not be stopped.
    if (switched()) throw new HttpError(409, LIBRARY_CHANGED_MESSAGE, "LIBRARY_CHANGED");
    settling = uploadSettling(session);
    // While an update is read, the counts from before it stand in, and the viewer asks again until
    // it ends, so Eagle isn't scanned for nothing. Eagle is scanned after all when there are no such
    // counts (this folder wasn't counted before; a bulk update can take minutes) or the update has
    // stalled. A scan of Eagle already running or finished (and not expired) answers instead too: it
    // is newer than those counts, and keeps what a viewer already shows from it.
    if (!settling && counts.status === "refreshing" && counts.items && counts.stalledForMs < sortIndexStallMs && !usableItemTypeScan(session, libraryPath, scope)) {
      return { complete: false, items: counts.items };
    }
    // If the update finished but metadata is still missing, use Eagle instead.
    if (!settling && counts.status === "complete") {
      // A scan of Eagle started before the index was ready (or while it was incomplete) would only
      // keep paging through Eagle until abandoned; the index answers for every folder now. Scans
      // are shared by every viewer of this server, so theirs stop too and they get the index next.
      dropItemTypeScans(session);
      return { complete: true, items: counts.items };
    }
  }
  const key = itemTypesScanKey(scope);
  // The library info above may be a few seconds old, and Eagle can switch without the plugin hearing
  // of it yet: what a scan reads is kept only once Eagle confirms it still has this library open.
  const libraryStillOpen = async () => {
    if (switched()) return false;
    if (session.libraryPath) return true;
    session.clearLibraryInfo?.();
    const info = await Promise.resolve(session.libraryInfo()).catch(() => null);
    return !switched() && String((info as { path?: unknown } | null)?.path || "") === libraryPath;
  };
  const cached = itemTypesCache.get(session);
  const reusable = cached?.libraryPath === libraryPath ? cached.scans.get(key) : undefined;
  if (needsItemTypeScan(reusable) && !(await libraryStillOpen())) {
    throw new HttpError(409, LIBRARY_CHANGED_MESSAGE, "LIBRARY_CHANGED");
  }
  let cache = itemTypesCache.get(session);
  if (!cache || cache.libraryPath !== libraryPath) {
    for (const stale of cache?.scans.values() ?? []) stale.stopped = true;
    cache = { libraryPath, scans: new Map() };
    itemTypesCache.set(session, cache);
  }
  const { scans } = cache;
  let scan = scans.get(key);
  if (!scan || needsItemTypeScan(scan)) {
    const nextScan: ItemTypesScan = {
      complete: false,
      expiresAt: Infinity,
      items: [],
      lastRequestedAt: Date.now(),
      stopped: false,
      value: Promise.resolve([]),
    };
    const forget = () => {
      if (scans.get(key) === nextScan) scans.delete(key);
    };
    // Read from another library: nothing it found is kept or shown, running or finished.
    const discard = () => {
      Object.assign(nextScan, { complete: false, items: [], stopped: true });
      forget();
    };
    // Every check of the library runs after the one before it, and one that fails fails all after it:
    // a quick check can't vouch for pages an earlier, slower check found were read from another library.
    let checks: Promise<boolean> = Promise.resolve(true);
    const confirmInOrder = () => {
      checks = checks.then((open) => open && !nextScan.stopped && libraryStillOpen());
      return checks;
    };
    // Progress is shown only once Eagle confirms the library it was read from; one check at a time,
    // each covering the pages read before it.
    let pendingItems: ItemExtension[] | null = null;
    let confirming = false;
    const publishProgress = () => {
      if (confirming || !pendingItems) return;
      const seen = pendingItems;
      pendingItems = null;
      confirming = true;
      void confirmInOrder().then((open) => {
        confirming = false;
        if (!open) {
          discard();
          return;
        }
        if (!nextScan.complete && !nextScan.stopped) nextScan.items = seen;
        publishProgress();
      });
    };
    nextScan.value = session.itemExtensions({
      ...scope,
      onProgress: (items) => {
        if (nextScan.complete || nextScan.stopped || switched()) return;
        pendingItems = items;
        publishProgress();
      },
      shouldStop: () => {
        if (switched() || Date.now() - nextScan.lastRequestedAt > ITEM_TYPES_ABANDONED_MS) nextScan.stopped = true;
        return nextScan.stopped;
      },
    }).then(async (items) => {
      // The last pages may have come from the library opened since; drop the result, also when any
      // progress check before this one failed. A scan dropped after an edit was already replaced.
      if (nextScan.stopped || !(await confirmInOrder()) || nextScan.stopped) {
        discard();
        return [];
      }
      // Answered once either way; a scan started while an upload settles is scanned again next time.
      Object.assign(nextScan, { complete: true, expiresAt: settling ? 0 : Date.now() + ITEM_TYPES_CACHE_MS, items });
      return items;
    });
    nextScan.value.catch(forget);
    scan = nextScan;
  }
  scan.lastRequestedAt = Date.now();
  // Most recently used last, so the oldest scope is the one dropped (and its scan, if still running, stopped).
  scans.delete(key);
  scans.set(key, scan);
  while (scans.size > MAX_ITEM_TYPES_SCANS) {
    const oldestKey = scans.keys().next().value!;
    scans.get(oldestKey)!.stopped = true;
    scans.delete(oldestKey);
  }
  // Large folders take many pages to scan, so answer with what has been found so far and let
  // the viewer ask again until the scan is complete.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      scan.value,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ITEM_TYPES_PROGRESS_WAIT_MS);
      }),
    ]);
  } catch (error) {
    // A scan stopped by a library switch rejects; that is answered as the switch below. One dropped
    // after an edit answers as unfinished, so the viewer asks again and a new scan starts.
    if (!switched() && !scan.stopped) throw error;
  } finally {
    clearTimeout(timer);
  }
  if (switched()) throw new HttpError(409, LIBRARY_CHANGED_MESSAGE, "LIBRARY_CHANGED");
  return { complete: scan.complete && !scan.stopped, items: scan.items };
}

async function handleApi(req: IncomingMessage, url: URL, res: ServerResponse, { auth, confirmLibraryBeforeWrite, getSession, libraryAccess, libraryGeneration, libraryId, sortIndexes, sortIndexCheck, sortIndexStallMs, sortIndexWaitMs, uploadDirectory, uploadMaxBytes, viaTailscale = false }: ApiContext & { auth: AuthContext }) {
  const session = getSession();

  if (url.pathname === "/api/connect") {
    if (req.method !== "POST") {
      sendMethodNotAllowed(res, ["POST"]);
      return;
    }
    await handleConnect(req, res, session, libraryId, libraryAccess, authenticatedUser(req, auth), hasUploadAccess(req, auth) ? uploadMaxBytes : undefined, sortIndexes ? sortIndexCheck() : null, viaTailscale);
    return;
  }

  if (url.pathname === "/api/health") {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, ["GET"]);
      return;
    }
    const checkSortIndex = sortIndexCheck();
    const [app, library] = await Promise.allSettled([
      session.appInfo(),
      session.libraryInfo(),
    ]);
    const libraryInfo = library.status === "fulfilled" ? library.value : null;
    const accessStatus = libraryInfo ? libraryAccess.status(libraryInfo.path, authenticatedUser(req, auth)) : null;
    const libraryStatus = accessStatus === null ? null : accessStatus === "not_shared" ? "not_shared" : accessStatus === "forbidden" ? "forbidden" : "shared";
    sendJson(res, 200, {
      app: app.status === "fulfilled" ? app.value : null,
      library: libraryStatus === "shared" ? publicLibraryInfo(libraryInfo, libraryId) : null,
      libraryStatus,
      error: app.status === "rejected" ? app.reason.message : null,
      ...(session.write ? {} : { readOnly: true }),
      // Changing the upload permission keeps sessions valid, so open viewers learn about it here.
      permissions: permissionsForUser(authenticatedUser(req, auth), { authenticated: true, readOnly: auth.readOnly }),
      uploadMaxBytes: hasUploadAccess(req, auth) ? uploadMaxBytes : undefined,
      // Lets open viewers enable sorting once the background index is ready. Asking also restarts
      // a failed build and follows a library switch.
      ...sortIndexField(libraryStatus === "shared" && libraryInfo?.path ? checkSortIndex(String(libraryInfo.path)) : null),
    });
    return;
  }

  if (url.pathname === "/api/folders") {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, ["GET"]);
      return;
    }
    sendJson(res, 200, await session.folders());
    return;
  }

  if (url.pathname === "/api/smart-folders") {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, ["GET"]);
      return;
    }
    sendJson(res, 200, await session.smartFolders());
    return;
  }

  if (url.pathname === "/api/items") {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, ["GET"]);
      return;
    }
    const query = url.searchParams.get("q")?.trim();
    const offset = boundedInteger(url.searchParams.get("offset"), 0, 0, MAX_ITEMS_OFFSET);
    const limit = boundedInteger(url.searchParams.get("limit"), DEFAULT_ITEMS_LIMIT, 1, MAX_ITEMS_LIMIT);
    const smartFolderId = url.searchParams.get("smartFolderId")?.trim();
    const tags = [...url.searchParams.getAll("tags"), ...url.searchParams.getAll("tag")]
      .map((tag) => tag.trim())
      .filter(Boolean);
    const hasStructuredFilters = Boolean(
      url.searchParams.get("folderId") || url.searchParams.get("ext") || url.searchParams.get("rating") || tags.length,
    );
    const folderId = url.searchParams.get("folderId");
    // Smart folders keep Eagle's order; their rules are evaluated only by Eagle.
    const sort = sortIndexes && !smartFolderId ? parseIndexSort(url.searchParams.get("sort"), url.searchParams.get("order")) : null;
    let sortStatus: { loaded?: number; status: string; total?: number } | undefined;
    if (sort && sortIndexes) {
      const library = await session.libraryInfo();
      const index = sortIndexes.forLibrary(String(library?.path || ""));
      if (library?.path && await index.whenReady(sortIndexWaitMs)) {
        const page = await index.query({
          ...folderScope(folderId),
          ext: url.searchParams.get("ext"),
          keywords: query,
          ratings: parseRatingFilter(url.searchParams.get("rating")),
          tags,
        }, sort, offset, limit);
        const items = await session.itemsByIds(page.ids);
        // An index missing items, or still reading an update, gives a short or stale list; say so, so
        // the viewer doesn't take it as whole. Judged when the page was made, not after fetching its
        // items. Right after an upload the index may not hold the new item yet either.
        const sortState = page.complete && !uploadSettling(session) ? { status: "ready" } : { status: "ready", complete: false };
        sendJson(res, 200, { items, total: page.total, offset, limit, sort: sortState });
        return;
      }
      // Not ready yet: answer in Eagle's order and say how far the index has got, so the viewer can ask again.
      sortStatus = { status: index.status === "failed" ? "failed" : "indexing", ...index.progress() };
    }
    const result = smartFolderId
      ? await session.smartFolderItems({ smartFolderId, offset, limit })
      : query && !hasStructuredFilters
      ? await session.searchItems({ query, offset, limit })
      : await session.listItems({
          offset,
          limit,
          keywords: query,
          ...folderScope(folderId),
          ext: url.searchParams.get("ext"),
          rating: url.searchParams.get("rating"),
          tags,
        });
    sendJson(res, 200, sortStatus ? { ...(result as object), sort: sortStatus } : result);
    return;
  }

  if (url.pathname === "/api/item-types") {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, ["GET"]);
      return;
    }
    const scope = folderScope(url.searchParams.get("folderId"));
    // A backend with its own index holds every item in memory and follows the library's changes, so
    // its counts are always current and cheap: taken from it each time, whether or not Advanced
    // Sort is on, and never through the cache below, which is for scans of Eagle.
    if (session.sortIndexes) {
      sendJson(res, 200, { complete: true, items: await session.itemExtensions({ folderId: scope.folderId || null, isUnfiled: scope.isUnfiled, isUntagged: scope.isUntagged }) });
      return;
    }
    sendJson(res, 200, await cachedItemTypes(session, scope, sortIndexes, libraryGeneration, sortIndexStallMs));
    return;
  }

  if (url.pathname === "/api/tags") {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, ["GET"]);
      return;
    }
    const query = url.searchParams.get("q") || "";
    const limit = url.searchParams.get("limit") || 20;
    const result = await session.listTags({ query, limit });
    sendJson(res, 200, result);
    return;
  }

  if (url.pathname === "/api/tag-overview") {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, ["GET"]);
      return;
    }
    sendJson(res, 200, await session.tagOverview());
    return;
  }

  if (url.pathname === "/api/tag-cover") {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, ["GET"]);
      return;
    }
    const tag = url.searchParams.get("tag")?.trim();
    if (!tag) {
      sendJson(res, 400, { error: "tag is required" });
      return;
    }
    sendJson(res, 200, { item: await session.tagCoverItem(tag) });
    return;
  }

  const starMatch = url.pathname.match(/^\/api\/items\/([^/]+)\/star$/);
  if (starMatch) {
    if (req.method !== "POST") {
      sendMethodNotAllowed(res, ["POST"]);
      return;
    }
    const write = writableBackend(session, res);
    if (!write) return;
    if (!hasRatingWriteAccess(req, auth)) {
      sendJson(res, 403, { error: RATING_WRITE_FORBIDDEN_MESSAGE });
      return;
    }
    const itemId = decodeURIComponent(starMatch[1]);
    const body = await readJson(req);
    const star = normalizeStar(body.star);
    editedItems.set(res, { fields: ["rating"] });
    await confirmLibraryBeforeWrite(res);
    // Taken before the write: if Eagle switches libraries meanwhile, this index is already dropped
    // and the edit must not land in the next library's index.
    const sortIndex = sortIndexFor(session, sortIndexes);
    const item = await write.updateItemStar(itemId, star);
    sortIndex?.noteItem({ id: itemId, star: item.star ?? star });
    sendJson(res, 200, { id: item.id || itemId, star: item.star ?? star });
    return;
  }

  const metadataMatch = url.pathname.match(/^\/api\/items\/([^/]+)\/metadata$/);
  if (metadataMatch) {
    if (req.method !== "POST") {
      sendMethodNotAllowed(res, ["POST"]);
      return;
    }
    const write = writableBackend(session, res);
    if (!write) return;
    if (!hasMetadataWriteAccess(req, auth)) {
      sendJson(res, 403, { error: METADATA_WRITE_FORBIDDEN_MESSAGE });
      return;
    }
    const itemId = decodeURIComponent(metadataMatch[1]);
    const body = await readJson(req);
    const metadataPatch = normalizeMetadataPatch(body);
    // Named from the request: no await may separate the library check below from the write.
    editedItems.set(res, { fields: METADATA_FIELDS.filter((field) => metadataPatch[field] !== undefined) });
    await confirmLibraryBeforeWrite(res);
    const sortIndex = sortIndexFor(session, sortIndexes);
    const item = await write.updateItemMetadata(itemId, metadataPatch);
    const updated = {
      id: item.id || itemId,
      tags: Array.isArray(item.tags) ? item.tags : metadataPatch.tags,
      folders: Array.isArray(item.folders) ? item.folders : metadataPatch.folders,
      annotation: typeof item.annotation === "string" ? item.annotation : metadataPatch.annotation,
      url: typeof item.url === "string" ? item.url : metadataPatch.url,
    };
    sortIndex?.noteItem({ ...updated, id: itemId });
    dropItemTypeScans(session);
    sendJson(res, 200, updated);
    return;
  }

  if (url.pathname === UPLOAD_PATH) {
    if (req.method !== "POST") {
      sendMethodNotAllowed(res, ["POST"]);
      return;
    }
    const write = writableBackend(session, res);
    if (!write) return;
    if (!hasUploadAccess(req, auth)) {
      sendJson(res, 403, { error: UPLOAD_FORBIDDEN_MESSAGE });
      return;
    }
    const upload = parseUploadRequest(req, url, uploadMaxBytes);
    editedItems.set(res, { ext: upload.extension.slice(1), size: upload.size });
    void sweepUploads({ directory: uploadDirectory });
    const filePath = await receiveUpload(req, { directory: uploadDirectory, extension: upload.extension });
    try {
      // A library switch during a long upload must not put the file in the other library.
      await confirmLibraryBeforeWrite(res);
      const sortIndex = sortIndexFor(session, sortIndexes);
      const added = await write.addItemFromPath({ path: filePath, name: upload.name, folderId: upload.folderId, tags: upload.tags });
      editedItems.set(res, { ext: upload.extension.slice(1), itemId: addedItemId(added), size: upload.size });
      // Eagle records the new item in mtime.json shortly; look for it on the next sorted request.
      sortIndex?.markStale();
      dropItemTypeScansAfterUpload(session);
    } catch (error) {
      await discardUpload(filePath);
      throw error;
    }
    sendJson(res, 201, { name: upload.name });
    return;
  }

  const urlPreviewMatch = url.pathname.match(/^\/api\/items\/([^/]+)\/url-preview$/);
  if (urlPreviewMatch) {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, ["GET"]);
      return;
    }
    const shortcutUrl = await readInternetShortcutUrl(decodeURIComponent(urlPreviewMatch[1]), session);
    if (!shortcutUrl) {
      sendJson(res, 404, { error: "URL preview is unavailable" });
      return;
    }
    sendJson(res, 200, { url: shortcutUrl });
    return;
  }

  const mediaMatch = url.pathname.match(/^\/api\/items\/([^/]+)\/(thumb|file)$/);
  if (mediaMatch) {
    await streamItemMedia(decodeURIComponent(mediaMatch[1]), mediaMatch[2], req, res, session, () => confirmLibraryStillOpen(res));
    return;
  }

  sendJson(res, 404, { error: "Not found" });
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number) {
  const rawValue = String(value ?? "").trim();
  const parsed = /^-?\d+$/.test(rawValue) ? Number(rawValue) : NaN;
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

interface AuthContext {
  authSessions: Map<string, AuthSession>;
  /** The client as the log and block list see it, so a trusted proxy's clients are locked out one by one. */
  clientAddress?: string;
  loginFailures: Map<string, LoginFailure>;
  epoch: () => EpochState;
  revokedAuthSessions: Set<string>;
  sessionRoute: SessionRoute;
  sessionMaxAgeSeconds: number;
  /** Writes login and logout outcomes to the access log; never given the password. */
  recordAuth?: (event: "login_failure" | "login_locked" | "login_success" | "logout", username: string, status: number) => void;
  sessionSecret: string;
  users: AuthUser[];
  /** The backend can't change the library: nobody gets write permissions. */
  readOnly?: boolean;
}

async function handleAuthRoutes(req: IncomingMessage, url: URL, res: ServerResponse, auth: AuthContext) {
  if (url.pathname === "/api/auth/status") {
    if (req.method !== "GET") {
      sendMethodNotAllowed(res, ["GET"]);
      return true;
    }
    pruneAuthSessions(auth.authSessions);
    const user = authenticatedUser(req, auth);
    const authenticated = !authRequired(auth) || Boolean(user);
    sendJson(res, 200, authStatusResponse(auth, user, { authenticated }));
    return true;
  }

  if (url.pathname === "/api/auth/login") {
    if (req.method !== "POST") {
      sendMethodNotAllowed(res, ["POST"]);
      return true;
    }
    if (!authRequired(auth)) {
      sendJson(res, 200, authStatusResponse(auth, null, { authenticated: true }));
      return true;
    }
    const body = await readJson(req);
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    const loginKey = loginFailureKey(auth.clientAddress || clientAddress(req), username);
    const activeLockSeconds = activeLoginLockSeconds(auth.loginFailures, loginKey);
    if (activeLockSeconds > 0) {
      auth.recordAuth?.("login_locked", username, 429);
      sendLoginRateLimited(res, activeLockSeconds);
      return true;
    }
    // Checked before the password, so a sign-in that can't be kept tells nothing about it.
    if (auth.epoch().status !== "ok") {
      sendJson(res, 503, { error: SETTINGS_UNREADABLE_MESSAGE });
      return true;
    }
    const user = findPasswordUser(username, password, auth);
    if (!user) {
      const retryAfterSeconds = recordFailedLogin(auth.loginFailures, loginKey);
      if (retryAfterSeconds > 0) {
        auth.recordAuth?.("login_locked", username, 429);
        sendLoginRateLimited(res, retryAfterSeconds);
        return true;
      }
      auth.recordAuth?.("login_failure", username, 401);
      sendJson(res, 401, { error: INVALID_LOGIN_MESSAGE });
      return true;
    }
    auth.recordAuth?.("login_success", user.username, 200);
    auth.loginFailures.delete(loginKey);
    pruneAuthSessions(auth.authSessions);
    const session = {
      expiresAt: Date.now() + auth.sessionMaxAgeSeconds * 1000,
      role: user.role,
      username: user.username,
    };
    const token = signedAuthSessionToken(session, auth);
    if (!token) {
      sendJson(res, 503, { error: SETTINGS_UNREADABLE_MESSAGE });
      return true;
    }
    auth.authSessions.set(token, session);
    res.writeHead(200, {
      ...securityHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Set-Cookie": loginAuthSessionCookies(token, auth.sessionRoute, auth.sessionMaxAgeSeconds),
    });
    res.end(JSON.stringify(authStatusResponse(auth, user, { authenticated: true })));
    return true;
  }

  if (url.pathname === "/api/auth/logout") {
    if (req.method !== "POST") {
      sendMethodNotAllowed(res, ["POST"]);
      return true;
    }
    const token = authSessionTokenFromRequest(req, auth.sessionRoute);
    const signedInUser = authenticatedUser(req, auth);
    if (signedInUser) auth.recordAuth?.("logout", signedInUser.username, 200);
    if (token) {
      auth.authSessions.delete(token);
      auth.revokedAuthSessions.add(token);
    }
    res.writeHead(200, {
      ...securityHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Set-Cookie": expiredAuthSessionCookies(auth.sessionRoute),
    });
    res.end(JSON.stringify(authStatusResponse(auth, null, { authenticated: !authRequired(auth) })));
    return true;
  }

  return false;
}

function loginFailureKey(address: string, username: string) {
  return `${address}:${username.toLowerCase()}`;
}

function clientAddress(req: IncomingMessage) {
  return req.socket?.remoteAddress || "unknown";
}

// Status polls and thumbnails only mark the client as connected; everything else becomes an entry.
const PRESENCE_ONLY_PATHS = new Set(["/api/auth/status", "/api/connect", "/api/health", "/api/library-status"]);

const recentFailures = new WeakMap<AccessLogRecorder, Map<string, number>>();

function isRepeatedFailure(accessLog: AccessLogRecorder, key: string) {
  let failures = recentFailures.get(accessLog);
  if (!failures) {
    failures = new Map();
    recentFailures.set(accessLog, failures);
  }
  const now = Date.now();
  const last = failures.get(key);
  if (last !== undefined && now - last < REPEATED_FAILURE_LOG_INTERVAL_MS) return true;
  // Re-inserted so the Map stays oldest first; past the cap, the oldest failure is forgotten.
  failures.delete(key);
  failures.set(key, now);
  if (failures.size > MAX_RECENT_FAILURES) {
    const oldest = failures.keys().next().value;
    if (oldest !== undefined) failures.delete(oldest);
  }
  return false;
}

function logAccess(accessLog: AccessLogRecorder, req: IncomingMessage, res: ServerResponse, url: URL, status: number, user: string, ip: string, libraryId: string) {
  const pathname = url.pathname;
  // Login and logout write their own entries with the outcome.
  if (pathname.startsWith("/api/auth/") && pathname !== "/api/auth/status") return;
  if (libraryForbiddenResponses.has(res)) {
    // Signed in, but not one of the users the open library is limited to (Connect included).
    if (!isRepeatedFailure(accessLog, `library_denied\u0000${ip}\u0000${user}\u0000${libraryId}`)) {
      accessLog.record({ type: "auth", event: "library_denied", ip, libraryId, method: req.method, path: pathname, status: 403, user });
    }
    return;
  }
  if (PRESENCE_ONLY_PATHS.has(pathname) || /^\/api\/items\/[^/]+\/thumb$/.test(pathname)) {
    if (status < 400) {
      accessLog.touch(ip, user);
      return;
    }
    // Only a failed Connect is worth keeping: it is why someone can't get into the viewer.
    if (pathname !== "/api/connect" || isRepeatedFailure(accessLog, `${ip}\u0000${pathname}\u0000${status}`)) return;
    accessLog.record({ ip, libraryId, method: req.method, status, user, type: "browse", event: "connect", path: pathname });
    return;
  }
  const base = { ip, libraryId, method: req.method, status, user };
  const media = pathname.match(/^\/file\/([^/]+)/) || pathname.match(/^\/api\/items\/([^/]+)\/file$/);
  if (media) {
    // A failed fetch stays in the history (under Views); the summary leaves it out of the view counts.
    if (status >= 400) {
      // A player may keep retrying a file it can't get.
      if (!isRepeatedFailure(accessLog, `${ip}\u0000${pathname}\u0000${status}`)) {
        accessLog.record({ ...base, type: "view", event: "view_failed", itemId: safeDecode(media[1]), path: pathname });
      }
      return;
    }
    // A video plays as many range requests, and players probe first: HEAD, or Safari's
    // "bytes=0-1". Only the request that starts reading the file counts as a view.
    const range = String(req.headers.range || "").trim();
    if (req.method === "HEAD" || (range && (!/^bytes=0-/.test(range) || /^bytes=0-[01]$/.test(range)))) {
      accessLog.touch(ip, user);
      return;
    }
    const served = servedMediaInfo(res);
    accessLog.record({ ...base, type: "view", event: "view", ext: served?.ext, itemId: safeDecode(media[1]), path: pathname, size: served?.size });
    return;
  }
  const urlPreview = pathname.match(/^\/api\/items\/([^/]+)\/url-preview$/);
  if (urlPreview) {
    if (status < 400 || !isRepeatedFailure(accessLog, `${ip}\u0000${pathname}\u0000${status}`)) {
      accessLog.record({ ...base, type: "view", event: status >= 400 ? "view_failed" : "url_preview", itemId: safeDecode(urlPreview[1]), path: pathname });
    }
    return;
  }
  if (pathname === UPLOAD_PATH) {
    const noted = editedItems.get(res);
    accessLog.record({ ...base, type: "edit", event: "upload", ext: noted?.ext || undefined, itemId: noted?.itemId, path: pathname, size: noted?.size });
    return;
  }
  const edit = pathname.match(/^\/api\/items\/([^/]+)\/(star|metadata)$/);
  if (edit) {
    const noted = editedItems.get(res);
    accessLog.record({ ...base, type: "edit", event: edit[2], fields: noted?.fields, itemId: safeDecode(edit[1]), path: pathname });
    return;
  }
  // Browsing itself isn't kept, only that this device is connected. A failure is kept for working
  // out why something didn't load, such as Eagle not answering.
  if (status < 400) {
    accessLog.touch(ip, user);
    return;
  }
  if (isRepeatedFailure(accessLog, `${ip}\u0000${pathname}\u0000${status}`)) return;
  accessLog.record({ ...base, type: "browse", event: pathname.replace(/^\/api\//, "") || "api", path: pathname });
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function activeLoginLockSeconds(loginFailures: Map<string, LoginFailure>, key: string) {
  const now = Date.now();
  pruneLoginFailures(loginFailures, now);
  const entry = loginFailures.get(key);
  if (!entry) {
    return loginFailures.size >= LOGIN_FAILURE_MAX_ENTRIES
      ? loginFailureCapacityRetryAfterSeconds(loginFailures, now)
      : 0;
  }
  if (entry.lockedUntil > now) return Math.ceil((entry.lockedUntil - now) / 1000);
  return 0;
}

function recordFailedLogin(loginFailures: Map<string, LoginFailure>, key: string) {
  const now = Date.now();
  pruneLoginFailures(loginFailures, now);
  const current = loginFailures.get(key);
  if (!current && loginFailures.size >= LOGIN_FAILURE_MAX_ENTRIES) {
    return loginFailureCapacityRetryAfterSeconds(loginFailures, now);
  }
  const entry = current && now - current.firstFailedAt <= LOGIN_FAILURE_WINDOW_MS
    ? current
    : { count: 0, firstFailedAt: now, lockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= LOGIN_FAILURE_LIMIT) {
    entry.lockedUntil = now + LOGIN_LOCK_MS;
  }
  loginFailures.set(key, entry);
  return entry.lockedUntil > now ? Math.ceil((entry.lockedUntil - now) / 1000) : 0;
}

function pruneLoginFailures(loginFailures: Map<string, LoginFailure>, now = Date.now()) {
  for (const [key, entry] of loginFailures) {
    if (entry.lockedUntil <= now && now - entry.firstFailedAt > LOGIN_FAILURE_WINDOW_MS) {
      loginFailures.delete(key);
    }
  }
}

function loginFailureCapacityRetryAfterSeconds(loginFailures: Map<string, LoginFailure>, now: number) {
  let earliestExpiry = Number.POSITIVE_INFINITY;
  for (const entry of loginFailures.values()) {
    const expiresAt = Math.max(
      entry.lockedUntil,
      entry.firstFailedAt + LOGIN_FAILURE_WINDOW_MS + 1,
    );
    earliestExpiry = Math.min(earliestExpiry, expiresAt);
  }
  const retryAt = Number.isFinite(earliestExpiry) ? earliestExpiry : now + LOGIN_FAILURE_WINDOW_MS;
  return Math.max(1, Math.ceil((retryAt - now) / 1000));
}

function sendLoginRateLimited(res: ServerResponse, retryAfterSeconds: number) {
  res.writeHead(429, {
    ...securityHeaders,
    "Content-Type": "application/json; charset=utf-8",
    "Retry-After": String(Math.max(1, retryAfterSeconds)),
  });
  res.end(JSON.stringify({ error: LOGIN_RATE_LIMIT_MESSAGE }));
}

// The Eagle API connection is fixed server-side; viewer clients can only check it, never repoint it.
async function handleConnect(req: IncomingMessage, res: ServerResponse, session: LibraryBackend, libraryId: ApiContext["libraryId"], libraryAccess: LibraryAccessPolicy, user: LibraryUser | null, uploadMaxBytes?: number, checkSortIndex: ReturnType<ApiContext["sortIndexCheck"]> | null = null, viaTailscale = false) {
  await readJson(req);
  try {
    const [app, library] = await Promise.all([
      session.appInfo(),
      session.libraryInfo(),
    ]);
    // The library is read again after the body arrives; it may no longer be the shared one.
    const status = library ? libraryAccess.status(library.path, user) : null;
    if (status === "not_shared") {
      sendLibraryNotShared(res);
      return;
    }
    if (status === "forbidden") {
      sendLibraryForbidden(res);
      return;
    }
    sendJson(res, 200, {
      app,
      library: publicLibraryInfo(library, libraryId),
      // Nothing can be changed through this server, whatever the user's role (the standalone server).
      ...(session.write ? {} : { readOnly: true }),
      uploadMaxBytes,
      ...(viaTailscale ? { viaTailscale: true } : {}),
      ...(checkSortIndex ? { features: { sort: true }, ...sortIndexField(library?.path ? checkSortIndex(String(library.path)) : null) } : {}),
    });
  } catch (error) {
    sendJson(res, 502, { error: `Unable to connect to Eagle API: ${errorMessage(error)}` });
  }
}

interface SortIndexState {
  loaded: number;
  status: "building" | "failed" | "ready";
  total: number;
}

function describeSortIndex(index: { progress(): { loaded: number; total: number }; status: string }): SortIndexState {
  return { status: index.status === "ready" ? "ready" : index.status === "failed" ? "failed" : "building", ...index.progress() };
}

// Makes sure the library's index exists, building it in the background if needed (a failed build
// is retried at most every 30 seconds), and says where it stands.
function sortIndexState(sortIndexes: SortIndexManager, libraryPath: string): SortIndexState {
  const index = sortIndexes.forLibrary(libraryPath);
  void index.whenReady(0);
  return describeSortIndex(index);
}

function sortIndexField(state: SortIndexState | null) {
  return state ? { sortIndex: state } : {};
}

// For the plugin panel: never starts a build.
function loadedSortIndexState(sortIndexes: SortIndexManager): SortIndexState | null {
  const index = sortIndexes.loaded();
  return index ? describeSortIndex(index) : null;
}

// The backend's writes, or null after answering 403 when it is read-only. Checked before the
// request body is read, so a refused upload isn't received first.
function writableBackend(session: LibraryBackend, res: ServerResponse) {
  if (session.write) return session.write;
  sendJson(res, 403, { error: READ_ONLY_MESSAGE, code: "read_only" });
  return null;
}

// The loaded sort index, only if it belongs to the library just confirmed open for this request.
function sortIndexFor(session: LibraryBackend, sortIndexes: SortIndexManager | null) {
  if (!sortIndexes) return null;
  const library = session.lastLibraryInfo?.() as EagleLibraryInfo | null | undefined;
  return library?.path ? sortIndexes.loaded(String(library.path)) : null;
}

function addedItemId(added: unknown) {
  const id = (added as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" && id ? id : undefined;
}

// Library paths reveal the host's directory layout, so clients only get the display name.
function publicLibraryInfo(library: EagleLibraryInfo | null | undefined, libraryId: ApiContext["libraryId"]) {
  return library ? { id: libraryId(library.path), name: String(library.name || "") } : null;
}

// Responses whose answer waits for Eagle to confirm the open library; nothing else is sent on them.
const confirmingResponses = new WeakSet<ServerResponse>();

// Whether the library a request was admitted for is still open, asking Eagle again first when the
// guard calls for it. Media streaming awaits this before sending a file.
async function confirmLibraryStillOpen(res: ServerResponse) {
  const guard = libraryGuards.get(res);
  if (!guard) return true;
  if (guard.confirmOpen) {
    const confirmOpen = guard.confirmOpen;
    guard.confirmOpen = undefined;
    await confirmOpen();
  }
  if (guard.stillOpen()) return true;
  reportOpenLibrary(res, guard);
  return false;
}

// After a switch: names the library open now, or none when this user may not open it.
function reportOpenLibrary(res: ServerResponse, guard: LibraryGuard) {
  const currentLibraryId = guard.currentLibraryId();
  if (currentLibraryId) res.setHeader("X-Library-Id", currentLibraryId);
  else res.removeHeader("X-Library-Id");
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  if (confirmingResponses.has(res) || res.headersSent) return;
  const guard = libraryGuards.get(res);
  // Errors are confirmed too: their message or status may come from reading the new library.
  if (guard?.confirmOpen && !isLibraryChanged(status, body)) {
    confirmingResponses.add(res);
    void confirmLibraryStillOpen(res).then(
      () => writeJson(res, status, body),
      () => writeJson(res, 502, { error: "Unable to reach Eagle API" }),
    );
    return;
  }
  writeJson(res, status, body);
}

function isLibraryChanged(status: number, body: unknown) {
  return status === 409 && (body as { code?: unknown } | null)?.code === "LIBRARY_CHANGED";
}

function writeJson(res: ServerResponse, status: number, body: unknown) {
  const guard = libraryGuards.get(res);
  if (guard && !guard.stillOpen()) {
    // Eagle switched libraries while this request was in progress: report the new id (or none, when
    // this user may not open it) and send nothing that may come from the new library, success or error.
    reportOpenLibrary(res, guard);
    status = 409;
    body = { error: LIBRARY_CHANGED_MESSAGE, code: "LIBRARY_CHANGED" };
  }
  res.writeHead(status, {
    ...securityHeaders,
    "Content-Type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(body));
}

function sendMethodNotAllowed(res: ServerResponse, methods: string[]) {
  res.writeHead(405, {
    ...securityHeaders,
    "Allow": methods.join(", "),
    "Content-Type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify({ error: "Method not allowed" }));
}

const METADATA_FIELDS = ["tags", "folders", "annotation", "url"] as const;
const MAX_ANNOTATION_LENGTH = 10_000;
const MAX_URL_LENGTH = 2_048;

function normalizeMetadataPatch(body: JsonObject) {
  // Fields the request leaves out stay out, so Eagle keeps their current values.
  const patch: { annotation?: string; folders?: string[]; tags?: string[]; url?: string } = {};
  if (body.tags !== undefined) patch.tags = normalizeStringArray(body.tags, "tags");
  if (body.folders !== undefined) patch.folders = normalizeStringArray(body.folders, "folders");
  if (body.annotation !== undefined) patch.annotation = normalizeAnnotation(body.annotation);
  if (body.url !== undefined) patch.url = normalizeItemUrl(body.url);
  if (METADATA_FIELDS.every((field) => patch[field] === undefined)) {
    throw new HttpError(400, "tags, folders, annotation, or url is required");
  }
  return patch;
}

// An empty string clears the note in Eagle.
function normalizeAnnotation(value: unknown) {
  if (typeof value !== "string") throw new HttpError(400, "annotation must be a string");
  const annotation = value.replace(/\r\n?/g, "\n").trim();
  if (annotation.length > MAX_ANNOTATION_LENGTH) {
    throw new HttpError(400, `annotation must be at most ${MAX_ANNOTATION_LENGTH.toLocaleString("en-US")} characters`);
  }
  return annotation;
}

// The viewer opens the URL as a link, so only web links and app links (eagle://, say) are kept.
// An empty string clears it.
function normalizeItemUrl(value: unknown) {
  if (typeof value !== "string") throw new HttpError(400, "url must be a string");
  const url = value.trim();
  if (!url) return "";
  if (url.length > MAX_URL_LENGTH || !isItemUrl(url)) {
    throw new HttpError(400, ITEM_URL_INVALID_MESSAGE);
  }
  return url;
}

const ITEM_URL_INVALID_MESSAGE = "url must be a scheme:// URL, such as https:// or eagle://, and not javascript:, data:, file:, or similar";
// The `scheme://` must be spelled out: `https:example.org` parses as an absolute URL here, but a
// page served over HTTPS reads it as a relative link.
const ITEM_URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;
// Schemes that run code or reach local or in-page content instead of opening a page or an app.
const BLOCKED_URL_PROTOCOLS = new Set(["about:", "blob:", "data:", "file:", "filesystem:", "javascript:", "vbscript:"]);

// Keep in step with parseItemUrl in src/viewer/itemUrl.ts, which decides what the viewer links.
function isItemUrl(value: string) {
  if (!ITEM_URL_PATTERN.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (BLOCKED_URL_PROTOCOLS.has(parsed.protocol)) return false;
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? Boolean(parsed.host) : true;
  } catch {
    return false;
  }
}

function normalizeStar(value: unknown) {
  const star = Number(value);
  if (!Number.isInteger(star) || star < 0 || star > 5) {
    throw new HttpError(400, "star must be an integer from 0-5");
  }
  return star;
}

// What an edit request changed, for the access log: the field names, never their values.
const editedItems = new WeakMap<ServerResponse, { ext?: string; fields?: string[]; itemId?: string; size?: number }>();

function sendLibraryNotShared(res: ServerResponse) {
  sendJson(res, 503, { error: LIBRARY_NOT_SHARED_MESSAGE, code: "LIBRARY_NOT_SHARED" });
}

// Responses refused because the signed-in user may not open the library; the access log names them.
const libraryForbiddenResponses = new WeakSet<ServerResponse>();

function sendLibraryForbidden(res: ServerResponse) {
  libraryForbiddenResponses.add(res);
  sendJson(res, 403, { error: LIBRARY_FORBIDDEN_MESSAGE, code: "LIBRARY_FORBIDDEN" });
}

function sendAuthRequired(res: ServerResponse) {
  res.writeHead(401, {
    ...securityHeaders,
    "Content-Type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify({ error: "Authentication required" }));
}

// Reports when the response starts, because many never finish: a video or audio player drops its
// connection partway through, and a long stream would otherwise show up only once it ended.
// `res.end()` and `res.write()` go through writeHead too, so every response is seen once.
function attachRequestCounter(res: ServerResponse, onStart: (stats: { status: number }) => void) {
  const writeHead = res.writeHead;
  res.writeHead = function reportingWriteHead(this: ServerResponse, ...args: Parameters<ServerResponse["writeHead"]>) {
    const result = writeHead.apply(this, args);
    res.writeHead = writeHead;
    try {
      onStart({ status: res.statusCode });
    } catch {
      // The response is already on its way; a counting or logging failure stays out of it.
    }
    return result;
  } as ServerResponse["writeHead"];
}

async function readJson(req: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_JSON_BODY_BYTES) {
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
module.exports = { createLogCooldown, createViewerServer, resolveDefaultPublicDir, sha256 };
