export type ServerState = "error" | "running" | "stopped";
export type SettingsTab = "access" | "connection" | "libraries" | "tailscale";
export type UserRole = "admin" | "editor" | "viewer";

export interface AuthUser {
  /**
   * Panel-only, never saved: identifies this row while it is being edited, so per-library access
   * follows the row rather than whatever name is typed. Defaults to the saved username.
   */
  rowKey?: string;
  /** Editors only: admins can always upload and viewers never can. */
  canUpload?: boolean;
  /** The standalone panel receives this flag instead of the saved hash. */
  hasPassword?: boolean;
  passwordHash?: string;
  role?: UserRole;
  username?: string;
}

export interface SharedLibrary {
  /**
   * "selected" limits the library to `users` (an empty list means only admins); absent means every
   * user. While settings are being edited, `users` holds row keys; they become usernames on save.
   */
  access?: "selected";
  name: string;
  path: string;
  users?: string[];
}

export interface LibraryCandidate extends SharedLibrary {
  current: boolean;
  id: string;
  /** Shared by the saved settings (unsaved checkbox edits do not count). */
  shared: boolean;
}

export interface LibraryList {
  current: SharedLibrary | null;
  items: LibraryCandidate[];
}

export interface BlockedAddress {
  address: string;
  addedAt: number;
}

export interface PluginSettings {
  blockedAddresses?: BlockedAddress[];
  customDomain?: string;
  allowMetadataEditing?: boolean;
  authUsers?: AuthUser[];
  authEnabled?: boolean;
  autoStart?: boolean;
  basicAuthUser?: string;
  host?: string;
  httpsCertPath?: string;
  httpsEnabled?: boolean;
  httpsKeyPath?: string;
  libraryProtectionEnabled?: boolean;
  passwordHash?: string;
  port?: number | string;
  sessionDurationDays?: number | string;
  /** The Tailscale HTTPS address; set means Tailscale mode (design §4.1). */
  externalUrl?: string;
  /** Believe X-Forwarded-For from a proxy on this machine; off by default. */
  trustForwardedFor?: boolean;
  /** Experimental, off by default and only edited by hand: sort item lists with an in-memory library index. */
  experimentalSort?: boolean;
  /** Only edited by hand in settings.json, like trustForwardedFor. */
  uploadMaxSizeMB?: number;
  uploadTimeoutMinutes?: number;
  sharedLibraries?: SharedLibrary[];
}

/** Where the Advanced Sort index of the open library stands; null until the server has started one. */
export interface SortIndexStatus {
  loaded: number;
  status: "building" | "failed" | "ready";
  total: number;
}

export interface PluginStatus {
  lastError?: string;
  port?: number;
  /** Present only while the server runs with Advanced Sort on. */
  sortIndex?: SortIndexStatus | null;
  settings?: PluginSettings;
  /** Why the server can't start, and the fix (design §4.6, §7.5). */
  startBlock?: { code: string; fix: string } | null;
  /** The built-in HTTPS notice (design §5): B2 before S7, B1 and the hold from S7. */
  legacyHttps?: { value: string; held: boolean; notice: "removal_warning" | "removed" | null };
  /** Which saved settings file `settings` came from; a save sends it back (see saveSettings). */
  settingsRevision?: string;
  /** S6d: the running server started without its Tailscale address, and why; null otherwise. */
  tailscaleName?: { kind: string; reason?: string } | null;
  /** The external origin the running viewer serves ("" for none), null while none runs (S6d fix 1). */
  activeOrigin?: string | null;
  /** The saved address as the manager reads it (S6d fix 3): canonical origin ("" unset or invalid). */
  configuredOrigin?: string;
  /** Whether the saved address names a Tailscale host (`*.ts.net`), as the manager reads it. */
  configuredTailscaleName?: boolean;
  /** The saved address's HTTPS port, null when unset or invalid. */
  configuredServePort?: number | null;
  state?: ServerState | string;
  url?: string;
}

export type AccessLogRange = "1h" | "24h" | "7d";
export type AccessLogType = "auth" | "browse" | "edit" | "system" | "view";
export type AccessLogEventFilter = "" | AccessLogType;

/** A chip in Recent events: an exact value of one column. */
export interface AccessLogFilter {
  field: "address" | "event" | "libraryId" | "user";
  value: string;
}

/** Panel labels used to match the event, field, and library values stored in the log. */
export interface AccessLogSearchKeys {
  events: string[];
  fields: string[];
  libraryNames?: ReadonlyMap<string, string>;
}

export interface AccessLogEntry {
  at: number;
  event: string;
  /** File type and size of the original a view served. */
  ext?: string;
  /** Which fields an edit or settings change touched; never their values. */
  fields?: string[];
  ip: string;
  itemId?: string;
  /** The library open in Eagle at the time, as an opaque id. */
  libraryId?: string;
  method?: string;
  path?: string;
  size?: number;
  status?: number;
  type: AccessLogType;
  user?: string;
}

export interface AccessLogBucket {
  auth: number;
  authFailures: number;
  browse: number;
  edit: number;
  end: number;
  start: number;
  view: number;
  /** Edits that were refused or failed: nothing changed. */
  editFailures?: number;
  /** Server and settings events. */
  system?: number;
  /** Failed media fetches: not views. */
  viewFailures?: number;
}

/** One row per address and signed-in user ("" when the requests carried no user). */
export interface AccessLogClient {
  active: boolean;
  authFailures: number;
  ip: string;
  lastSeen: number;
  editFailures?: number;
  edits: number;
  user: string;
  views: number;
}

export interface AccessLogSummary {
  activeClients: number;
  buckets: AccessLogBucket[];
  /** Every device seen in the selected range; `clients` holds only the most recently seen ones. */
  clientCount: number;
  clients: AccessLogClient[];
  range: AccessLogRange;
  recent: AccessLogEntry[];
  /** viewFailures: failed media fetches, listed under Views but not counted as views. */
  totals: { auth: number; authFailures: number; browse: number; edit: number; editFailures?: number; system?: number; view: number; viewFailures?: number };
}
