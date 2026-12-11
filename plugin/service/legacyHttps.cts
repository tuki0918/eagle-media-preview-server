// Built-in HTTPS is being removed (design §5). Release N warns; release N+1 (S7) holds a server that
// still uses it until the admin chooses Tailscale or plain HTTP.

/**
 * Whether a server that still uses built-in HTTPS is held (S7) or only warned about (release N).
 * S7 sets this to true and removes the TLS listener. Everything that decides between the two modes
 * reads it as a default, so tests can run both modes.
 */
const LEGACY_HTTPS_HOLD = false;

/** The settings fields of built-in HTTPS. While held, a save keeps them exactly as they are. */
const LEGACY_HTTPS_FIELDS = ["httpsEnabled", "httpsCertPath", "httpsKeyPath"] as const;

/**
 * The stored `httpsEnabled` as the hold reads it: `true` is "on", absent or `false` is "off", and any
 * other value is "invalid" (a hand edit such as "false", which the settings read as on).
 */
type LegacyHttpsValue = "off" | "on" | "invalid";

/** The notice for a server that uses built-in HTTPS: B2 before S7, B1 from S7 (design §7.5). */
type LegacyHttpsNotice = "removal_warning" | "removed";

/** How a held server is resolved (design §5): Tailscale, or this network over plain HTTP (D6). */
type LegacyHttpsResolution = { to: "tailscale"; externalUrl: string } | { to: "http" };

function legacyHttpsValue(raw: unknown): LegacyHttpsValue {
  if (raw === undefined || raw === false) return "off";
  return raw === true ? "on" : "invalid";
}

function legacyHttpsNotice(value: LegacyHttpsValue, hold: boolean): LegacyHttpsNotice | null {
  if (value === "off") return null;
  return hold ? "removed" : "removal_warning";
}

function isLegacyHttpsNotice(value: unknown): value is LegacyHttpsNotice {
  return value === "removal_warning" || value === "removed";
}

/** What the plugin and the panel show about built-in HTTPS for one server. */
function legacyHttpsStatus(value: LegacyHttpsValue, hold: boolean, dismissed: string) {
  const notice = legacyHttpsNotice(value, hold);
  return {
    value,
    held: hold && value !== "off",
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
  if (resolution.to === "http") return { httpsEnabled: false };
  throw new Error("Choose Tailscale or plain HTTP");
}

/** The CLI lines for a held server (design §5). */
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

/** The CLI's one line in release N for a server that still uses built-in HTTPS (design §5). */
function legacyHttpsWarningLine(index: number) {
  return `Server ${index + 1}: built-in HTTPS will be removed in the next version. Set up Tailscale before you update.`;
}

/** The exit code of the CLI when every server is held (EX_CONFIG): a configuration the admin must change. */
const LEGACY_HTTPS_EXIT_CODE = 78;

module.exports = {
  LEGACY_HTTPS_EXIT_CODE,
  LEGACY_HTTPS_FIELDS,
  LEGACY_HTTPS_HOLD,
  isLegacyHttpsNotice,
  legacyHttpsHoldLines,
  legacyHttpsNotice,
  legacyHttpsResolutionChange,
  legacyHttpsStatus,
  legacyHttpsValue,
  legacyHttpsWarningLine,
};

export type { LegacyHttpsNotice, LegacyHttpsResolution, LegacyHttpsValue };
