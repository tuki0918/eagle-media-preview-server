// What the standalone server serves, and where (docs/design/standalone-server.md, "Configuration").
//
// The plugin's settings.json is the base: users, roles, the session secret,
// the block list, library protection, and the default port, host and hostname all come from it, so
// the standalone server answers at the same address, with the same sign-ins, as the plugin.
// standalone.json, next to it, lists servers: each one names its libraries and may change only where
// it listens (port, host, hostname). Users stay those of settings.json, so a
// library opened through Eagle or the standalone server lets in the same people.
import type { PluginSettings } from "./runtime.cjs";
import type { LegacyHttpsValue } from "./legacyHttps.cjs";

const { readFile } = require("fs").promises;
const { homedir } = require("os");
const { isAbsolute, join, resolve } = require("path");
const { randomBytes } = require("crypto");
const { defaultAccessLogPath: accessLogPathFor } = require("./accessLog.cjs");
const { libraryNameFromPath, libraryPathKey } = require("./libraryAccess.cjs");
const { defaultSettingsPath, libraryUserRules, normalizeSettings, sharedLibraryPaths, withLoadableCustomDomain } = require("./runtime.cjs");
const { externalUrlIsSet, normalizeExternalUrl, servedExternalUrl } = require("./externalUrl.cjs");
const { publicNetworkOn, tailscaleSwitchOn } = require("./settingsChange.cjs");
const { legacyHttpsValue } = require("./legacyHttps.cjs");

interface ServedLibrary {
  name: string;
  path: string;
}

interface ServerPlan {
  customDomain: string;
  /** This server's Tailscale HTTPS address as given, or "". Never inherited from settings.json. */
  externalUrl: string;
  host: string;
  /** The removed built-in HTTPS: true holds the server. */
  httpsEnabled: boolean;
  /** The effective httpsEnabled as stored, where it was stored, and how the hold reads it. */
  legacyHttps: LegacyHttpsSource;
  libraries: ServedLibrary[];
  port: number;
  /** The settings file's Tailscale switch, for the panel's server only (it runs from that file). */
  tailscaleEnabled?: boolean;
}

interface LegacyHttpsSource {
  value: LegacyHttpsValue;
  raw: unknown;
  /** The file the value comes from: the server's own entry, else the settings file it inherits. */
  source: string;
}

interface CliOverrides {
  allowAnonymousLan?: boolean;
  configPath?: string;
  externalUrl?: string;
  host?: string;
  libraries?: string[];
  port?: string;
  settingsPath?: string;
  panel?: boolean;
  panelStateDir?: string;
}

// Only where a server listens may differ from settings.json. The built-in HTTPS fields are still
// accepted, so an older standalone.json is held with a message instead of refused as invalid.
const SERVER_FIELDS = ["port", "host", "customDomain", "httpsEnabled", "httpsCertPath", "httpsKeyPath"] as const;

function stateDir() {
  return join(homedir(), ".eagle-media-preview-server");
}

function defaultConfigPath() {
  return join(stateDir(), "standalone.json");
}

function defaultAccessLogPath() {
  return accessLogPathFor("standalone");
}

// JSON has no shell to expand "~", so a leading "~/" is taken as the home folder.
function expandPath(path: string, base = process.cwd()) {
  const trimmed = String(path || "").trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(homedir(), trimmed.slice(2));
  return isAbsolute(trimmed) ? trimmed : resolve(base, trimmed);
}

// This computer only: the opposite of Public Network, as the panel's switch and the mode change read it.
function isLoopback(host: string) {
  return !publicNetworkOn(host);
}

async function readJsonFile(path: string, { optional }: { optional: boolean }) {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new Error(`Can't read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function normalizeLibraries(value: unknown, base: string, where: string): ServedLibrary[] {
  if (!Array.isArray(value) || !value.length) throw new Error(`${where} needs "libraries": a list of .library folders`);
  return value.map((entry, index) => {
    const record = typeof entry === "string" ? { path: entry } : entry && typeof entry === "object" ? entry as { name?: unknown; path?: unknown } : null;
    if (!record || typeof record.path !== "string" || !record.path.trim()) throw new Error(`${where}, library ${index + 1} needs a "path"`);
    const path = expandPath(record.path, base).replace(/[\\/]+$/, "");
    const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : libraryNameFromPath(path);
    return { path, name };
  });
}

// The same precedence as every other server field: the server's own key, when present, wins over
// the inherited settings.json value, so its `false` turns an inherited `true` off.
function serverFrom(base: Record<string, unknown>, override: Record<string, unknown>, libraries: ServedLibrary[], where: string, externalUrl: string, inherited: LegacyHttpsSource, ownSource = where): ServerPlan {
  const merged: Record<string, unknown> = { ...base };
  for (const field of SERVER_FIELDS) if (override[field] !== undefined) merged[field] = override[field];
  const unknown = Object.keys(override).filter((key) => key !== "libraries" && key !== "name" && key !== "externalUrl" && !(SERVER_FIELDS as readonly string[]).includes(key));
  if (unknown.length) {
    throw new Error(`${where}: ${unknown.map((key) => `"${key}"`).join(", ")} can't be set here. A server may set only ${SERVER_FIELDS.join(", ")} and externalUrl; everything else comes from settings.json.`);
  }
  // Port 0 asks the system for any free port, which the settings format doesn't allow.
  const anyPort = String(merged.port) === "0";
  if (anyPort) merged.port = base.port;
  // normalizeSettings checks the port and hostname the same way the plugin does.
  const checked = normalizeSettings(withLoadableCustomDomain(merged));
  if (externalUrlIsSet(externalUrl) && anyPort) throw new Error(`${where}: a Tailscale address (externalUrl) needs a fixed port, not port 0`);
  return {
    customDomain: checked.customDomain,
    externalUrl,
    host: checked.host,
    httpsEnabled: checked.httpsEnabled,
    legacyHttps: override.httpsEnabled === undefined ? inherited
      : { value: legacyHttpsValue(override.httpsEnabled), raw: override.httpsEnabled, source: ownSource },
    libraries,
    port: anyPort ? 0 : checked.port,
  };
}

/**
 * Reads settings.json (never writes it) and standalone.json, and works out the servers to run.
 * `--library` given on the command line replaces standalone.json's servers with a single server.
 */
async function resolveStandaloneConfig(cli: CliOverrides = {}, proposed?: PluginSettings) {
  const settingsPath = cli.panel && cli.panelStateDir ? join(cli.panelStateDir, "settings.json")
    : cli.settingsPath ? expandPath(cli.settingsPath) : defaultSettingsPath();
  const configPath = cli.configPath ? expandPath(cli.configPath) : defaultConfigPath();
  const rawSettings = proposed ? null : (await readJsonFile(settingsPath, { optional: !cli.settingsPath || Boolean(cli.panel) })) ?? {};
  const settings = proposed ?? normalizeSettings(withLoadableCustomDomain(rawSettings));
  const base: Record<string, unknown> = {};
  for (const field of SERVER_FIELDS) base[field] = settings[field];
  const inherited: LegacyHttpsSource = {
    value: settings.legacyHttps,
    raw: rawSettings && typeof rawSettings === "object" ? (rawSettings as Record<string, unknown>).httpsEnabled : settings.httpsEnabled,
    source: settingsPath,
  };

  let servers: ServerPlan[];
  let source: string;
  if (cli.panel) {
    // The panel's server is the settings file's own, so it uses that file's address while its
    // Tailscale is on.
    servers = [{
      ...serverFrom(base, {}, settings.sharedLibraries.map((library: ServedLibrary) => ({ path: library.path, name: library.name })), settingsPath, servedExternalUrl(settings), inherited),
      tailscaleEnabled: tailscaleSwitchOn(settings),
    }];
    source = `${settingsPath} (shared libraries)`;
  } else if (cli.libraries?.length) {
    const override: Record<string, unknown> = {};
    if (cli.port) override.port = cli.port;
    if (cli.host) override.host = cli.host;
    servers = [serverFrom(base, override, normalizeLibraries(cli.libraries, process.cwd(), "--library"), "--library", cli.externalUrl || "", inherited)];
    source = "command line";
  } else {
    if (cli.port || cli.host || cli.externalUrl) throw new Error("--port, --host and --external-url go with --library; to change where a server in standalone.json listens, edit that file");
    const config = await readJsonFile(configPath, { optional: !cli.configPath });
    const configBase = join(configPath, "..");
    if (config) {
      const entries = config && typeof config === "object" && Array.isArray((config as { servers?: unknown }).servers) ? (config as { servers: unknown[] }).servers : null;
      if (!entries?.length) throw new Error(`${configPath} needs "servers": a list of servers, each with its "libraries"`);
      servers = entries.map((entry, index) => {
        const record = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
        const where = `${configPath}, server ${index + 1}`;
        return serverFrom(base, record, normalizeLibraries(record.libraries, configBase, where), where, storedExternalUrl(record.externalUrl), inherited, configPath);
      });
      source = configPath;
    } else if (settings.libraryProtectionEnabled && settings.sharedLibraries.length) {
      // No standalone.json: the libraries the plugin shares, where the plugin listens.
      servers = [serverFrom(base, {}, settings.sharedLibraries.map((library: ServedLibrary) => ({ path: library.path, name: library.name })), settingsPath, "", inherited)];
      source = `${settingsPath} (shared libraries)`;
    } else {
      throw new Error(
        "Nothing to serve. Pass --library <path>, or list servers in " +
        `${configPath}, for example:\n  { "servers": [{ "libraries": ["~/Pictures/Photos.library"] }] }`,
      );
    }
  }

  const ports = new Map<number, number>();
  servers.forEach((server, index) => {
    if (server.port && ports.has(server.port)) throw new Error(`Servers ${ports.get(server.port)! + 1} and ${index + 1} both use port ${server.port}`);
    ports.set(server.port, index);
  });
  checkExternalUrls(servers, cli.panel ? "" : servedExternalUrl(settings), settingsPath);

  const authUsers = settings.authEnabled ? settings.authUsers : [];
  // Only a network address typed on the command line is refused without sign-in: one in a settings
  // file was chosen there (the plugin's Public Network switch writes it), and is shown as a warning.
  // With a Tailscale address the start check refuses the server with its own code instead.
  if (cli.host && !externalUrlIsSet(cli.externalUrl) && !authUsers.length && !isLoopback(cli.host) && !cli.allowAnonymousLan) {
    throw new Error(
      `Listening on ${cli.host} would let anyone on the network browse without signing in. ` +
      "Turn on password protection in the plugin (settings.json), or pass --allow-anonymous-lan.",
    );
  }

  return {
    settingsPath,
    configPath,
    source,
    servers,
    // Shared by every server, and the plugin's own, so sign-ins and library ids are the same
    // whichever one answers. Without one in settings.json, sign-ins last until this server stops.
    common: {
      authUsers,
      // With --panel, the viewer starts with the CLI only when this is on (shared with the plugin).
      autoStart: settings.autoStart,
      blockedAddresses: settings.blockedAddresses,
      // Advanced Sort is on or off as in the plugin (settings.json's experimentalSort).
      experimentalSort: settings.experimentalSort,
      // The built-in HTTPS notice the admin closed; closing never resolves the hold.
      legacyHttpsNoticeDismissed: settings.legacyHttpsNoticeDismissed,
      libraryUserRules: libraryUserRules(settings),
      sessionMaxAgeSeconds: settings.sessionDurationDays * 24 * 60 * 60,
      sessionSecret: settings.sessionSecret || randomBytes(32).toString("base64url"),
      sharedLibraries: sharedLibraryPaths(settings) as string[] | null,
      trustForwardedFor: settings.trustForwardedFor,
    },
    libraryProtection: settings.libraryProtectionEnabled
      ? new Set<string>(settings.sharedLibraries.map((library: ServedLibrary) => libraryPathKey(library.path)))
      : null,
  };
}

function storedExternalUrl(value: unknown) {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

// One Tailscale address per server, and one port per host name within one
// configuration (settings.json and its standalone.json). Cookies don't tell ports apart, so two
// servers on one name with different ports would sign each other out. An invalid address is left
// to the start check, which refuses only that server.
function checkExternalUrls(servers: ServerPlan[], settingsExternalUrl: string, settingsPath: string) {
  const seen: Array<{ authority: string; host: string; where: string }> = [];
  const parse = (value: string) => {
    try {
      return externalUrlIsSet(value) ? normalizeExternalUrl(value) : null;
    } catch {
      return null;
    }
  };
  const plugin = parse(settingsExternalUrl);
  if (plugin) seen.push({ authority: plugin.origin, host: plugin.authority.host, where: `${settingsPath} (the plugin)` });
  servers.forEach((server, index) => {
    const parsed = parse(server.externalUrl);
    if (!parsed) return;
    const where = `server ${index + 1}`;
    for (const other of seen) {
      // The plugin and a standalone server may answer the same address on purpose: they share
      // sign-ins, and only one of them can hold the port at a time.
      if (other.authority === parsed.origin && other.where.endsWith("(the plugin)")) continue;
      if (other.authority === parsed.origin) throw new Error(`Servers ${other.where.replace("server ", "")} and ${index + 1} both use the Tailscale address ${parsed.origin}`);
      if (other.host === parsed.authority.host) {
        throw new Error(`${where} uses ${parsed.origin}, but ${other.where} uses ${other.authority}: one host name can have only one Tailscale address (port) in one configuration`);
      }
    }
    seen.push({ authority: parsed.origin, host: parsed.authority.host, where });
  });
}

module.exports = { SERVER_FIELDS, defaultAccessLogPath, defaultConfigPath, expandPath, isLoopback, resolveStandaloneConfig, stateDir };
