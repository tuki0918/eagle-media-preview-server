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

/**
 * Why a resolution no longer applies to the settings it would change, or null. Read under the
 * settings lock, so an action chosen for other settings (another window resolved first, or the same
 * action twice) changes nothing.
 */
function legacyHttpsResolutionRefusal(value: LegacyHttpsValue) {
  if (value === "off") return "This server no longer uses built-in HTTPS. Reload settings and check how devices connect.";
  return null;
}

/** The CLI lines for a held server. */
function legacyHttpsHoldLines({ index, port, source, value, raw }: {
  index: number;
  port: number;
  /** The file the effective value came from. */
  source: string;
  value: LegacyHttpsValue;
  raw: unknown;
}) {
  const reason = value === "invalid"
    ? `its "httpsEnabled" is ${JSON.stringify(raw)}, which is neither true nor false, and built-in HTTPS was removed.`
    : "it uses the removed built-in HTTPS.";
  return [
    `Server ${index + 1} (port ${port}, from ${source}) was not started:`,
    reason,
    "  For Tailscale: set \"host\": \"127.0.0.1\", add \"externalUrl\": \"https://<name>.ts.net\",",
    "    set \"httpsEnabled\": false, and turn on password protection in the plugin.",
    "  For unencrypted access on this network: set \"httpsEnabled\": false.",
  ];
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
};

export type { LegacyHttpsNotice, LegacyHttpsResolution, LegacyHttpsValue };
