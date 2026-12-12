// Built-in HTTPS was removed. A server whose settings still turn it on is held (no listener, no
// certificate read) until the admin chooses Tailscale or plain HTTP on this network.

/** The settings fields of built-in HTTPS. A save keeps them exactly as they are until resolved. */
const LEGACY_HTTPS_FIELDS = ["httpsEnabled", "httpsCertPath", "httpsKeyPath"] as const;

/**
 * The stored `httpsEnabled` as the hold reads it: `true` is "on", absent or `false` is "off", and any
 * other value is "invalid" (a hand edit such as "false", which the settings read as on).
 */
type LegacyHttpsValue = "off" | "on" | "invalid";

/** The notice for a server that uses built-in HTTPS. */
type LegacyHttpsNotice = "removed";

/** How a held server is resolved: Tailscale, or this network over plain HTTP. */
type LegacyHttpsResolution = { to: "tailscale"; externalUrl: string } | { to: "http" };

function legacyHttpsValue(raw: unknown): LegacyHttpsValue {
  if (raw === undefined || raw === false) return "off";
  return raw === true ? "on" : "invalid";
}

function legacyHttpsNotice(value: LegacyHttpsValue): LegacyHttpsNotice | null {
  return value === "off" ? null : "removed";
}

function isLegacyHttpsNotice(value: unknown): value is LegacyHttpsNotice {
  return value === "removed";
}

/** What the plugin and the panel show about built-in HTTPS for one server. */
function legacyHttpsStatus(value: LegacyHttpsValue, dismissed: string) {
  const notice = legacyHttpsNotice(value);
  return {
    value,
    held: value !== "off",
    // Closing the banner hides it; it never resolves the hold.
    notice: notice && dismissed !== notice ? notice : null,
  };
}

/** The settings a resolution writes. The certificate and key paths stay; their files are never touched. */
function legacyHttpsResolutionChange(resolution: LegacyHttpsResolution) {
  if (resolution.to === "tailscale") {
    const externalUrl = String(resolution.externalUrl ?? "").trim();
    if (!externalUrl) throw new Error("Enter the Tailscale address (https://<name>.ts.net)");
    return { httpsEnabled: false, externalUrl, host: "127.0.0.1" };
  }
  // This network over plain HTTP. A saved Tailscale address goes too, or the server would still
  // answer on the Tailscale route; where it listens stays as chosen.
  if (resolution.to === "http") return { httpsEnabled: false, externalUrl: "" };
  throw new Error("Choose Tailscale or plain HTTP");
}

/** A resolution refused by the start check: nothing was written, the old settings stay. */
function legacyResolutionBlocked(block: { code: string; fix: string }) {
  const reason = block.code === "remote_requires_password"
    ? "Add a user with a password in Settings → Access, and turn on Password protection."
    : block.fix;
  return `Nothing was changed. ${reason}`;
}

/**
 * Why a resolution no longer applies to the settings it would change, or null. Read under the
 * settings lock, so an action chosen for other settings (another window resolved first, or the same
 * action twice) changes nothing.
 */
function legacyHttpsResolutionRefusal(value: LegacyHttpsValue) {
  if (value === "off") return "This server no longer uses built-in HTTPS. Reload settings and check how devices connect.";
  return null;
}

/**
 * Where a held server's address and host are set, by how the CLI was launched: `--library` (the
 * command line), a server entry in standalone.json, or the plugin's shared libraries in the settings
 * file, which take no address there.
 */
type LegacyHttpsLaunch = (
  | { kind: "library" }
  | { kind: "entry"; configPath: string }
  | { kind: "shared"; configPath: string }
) & {
  settingsPath: string;
  /**
   * The full path of settings named with --settings, or null for the plugin's: users and password
   * protection come from that file, not the plugin's.
   */
  customSettingsFile: string | null;
};

/** A path as one argument of a shell command: quoted when it has anything a shell would split or expand. */
function shellArgument(path: string) {
  if (/^[\w@%+=:,./-]+$/.test(path)) return path;
  // Windows paths can't contain a double quote.
  if (process.platform === "win32") return `"${path}"`;
  return `'${path.replace(/'/g, "'\\''")}'`;
}

/** The CLI lines for a held server: why, then what to change and where. */
function legacyHttpsHoldLines({ index, port, source, value, raw, launch }: {
  index: number;
  port: number;
  /** The file the effective value came from. */
  source: string;
  value: LegacyHttpsValue;
  raw: unknown;
  launch: LegacyHttpsLaunch;
}) {
  const reason = value === "invalid"
    ? `its "httpsEnabled" is ${JSON.stringify(raw)}, which is neither true nor false, and built-in HTTPS was removed.`
    : "it uses the removed built-in HTTPS.";
  const lines = [`Server ${index + 1} (port ${port}, from ${source}) was not started:`, reason];
  const off = `set "httpsEnabled": false in ${launch.settingsPath}`;
  const password = launch.customSettingsFile
    ? `turn on password protection in ${launch.settingsPath} (open it with --panel --settings ${shellArgument(launch.customSettingsFile)})`
    : "turn on password protection in the plugin";
  if (launch.kind === "library") {
    lines.push(
      `  For Tailscale: ${off}, ${password},`,
      "    and add --host 127.0.0.1 --external-url https://<name>.ts.net to this command.",
      `  For unencrypted access on this network: ${off}, and leave out --external-url.`,
    );
  } else if (launch.kind === "entry") {
    const entry = `server ${index + 1} of ${launch.configPath}`;
    lines.push(
      `  For Tailscale: in ${entry}, set "httpsEnabled": false and "host": "127.0.0.1",`,
      `    add "externalUrl": "https://<name>.ts.net", and ${password}.`,
      `  For unencrypted access on this network: in ${entry}, set "httpsEnabled": false and remove "externalUrl".`,
    );
    // The entry's own false changes this server only; the others that inherit true stay held.
    if (source !== launch.configPath) lines.push(`  Other servers that take "httpsEnabled" from ${source} stay held.`);
  } else {
    lines.push(
      `  For Tailscale: ${off}, ${password}, and run with`,
      "    --library <path> --host 127.0.0.1 --external-url https://<name>.ts.net,",
      `    or list the server with its "externalUrl" in ${launch.configPath}. The shared libraries take no address.`,
      `  For unencrypted access on this network: ${off}.`,
    );
  }
  return lines;
}

/** The exit code of the CLI when every server is held (EX_CONFIG): a configuration the admin must change. */
const LEGACY_HTTPS_EXIT_CODE = 78;

module.exports = {
  LEGACY_HTTPS_EXIT_CODE,
  LEGACY_HTTPS_FIELDS,
  isLegacyHttpsNotice,
  legacyHttpsHoldLines,
  legacyHttpsNotice,
  legacyHttpsResolutionChange,
  legacyHttpsResolutionRefusal,
  legacyHttpsStatus,
  legacyHttpsValue,
  legacyResolutionBlocked,
};

export type { LegacyHttpsLaunch, LegacyHttpsNotice, LegacyHttpsResolution, LegacyHttpsValue };
