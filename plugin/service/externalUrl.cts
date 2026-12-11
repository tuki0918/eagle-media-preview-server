const { domainToASCII } = require("url");
const { isIP } = require("net");

// The Tailscale HTTPS address (design §4.1). Settings keep what was typed; this is the only reading
// of it, so every check and the start plan agree on what it means.

interface ExternalAuthority {
  /** Lower-case ASCII, one trailing dot removed. */
  host: string;
  /** null for the default port (absent or 443). */
  port: number | null;
}

interface ExternalUrl {
  /** `https://host` or `https://host:port`, the default port left out. */
  origin: string;
  authority: ExternalAuthority;
}

class ExternalUrlError extends Error {}

// Only ASCII spaces around the address are padding. Anything else (a tab, a newline) is part of the
// value, so an address of only such characters is set, and invalid, rather than off.
function withoutPadding(value: string) {
  return value.replace(/^ +| +$/g, "");
}

/**
 * Whether remote access is configured: the one presence rule for every check (the start plan, the
 * CLI and standalone.json rules). A set but invalid value is refused by the start check.
 */
function externalUrlIsSet(value: unknown): boolean {
  if (value == null) return false;
  return withoutPadding(typeof value === "string" ? value : String(value)) !== "";
}

function normalizeExternalUrl(value: unknown): ExternalUrl {
  const typed = typeof value === "string" ? value : "";
  // Controls are refused anywhere, the ends included; only ordinary spaces around it are padding.
  if (/[\x00-\x1f\x7f]/.test(typed)) throw new ExternalUrlError("The address can't contain control characters");
  const raw = withoutPadding(typed);
  if (!raw) throw new ExternalUrlError("Enter the Tailscale HTTPS address");
  if (/[ \\]/.test(raw)) throw new ExternalUrlError("The address can't contain spaces or \\");
  const match = /^https:\/\/([^/?#]*)\/?$/i.exec(raw);
  if (!match) {
    if (!/^https:\/\//i.test(raw)) throw new ExternalUrlError("The address must start with https://");
    throw new ExternalUrlError("The address can't have a path, query or fragment");
  }
  const authority = match[1];
  if (authority.includes("@")) throw new ExternalUrlError("The address can't contain a user name or password");
  if (authority.startsWith("[")) throw new ExternalUrlError("The address must be a name, not an IP address");
  const portMatch = /^(.*?)(?::([^:]*))?$/.exec(authority)!;
  const [, rawHost, rawPort] = portMatch;
  let port: number | null = null;
  if (rawPort !== undefined) {
    if (!/^[1-9][0-9]{0,4}$/.test(rawPort) || Number(rawPort) > 65535) throw new ExternalUrlError("The port must be a number from 1 to 65535, without leading zeros");
    port = Number(rawPort) === 443 ? null : Number(rawPort);
  }
  const host = canonicalHost(rawHost);
  return { origin: `https://${host}${port === null ? "" : `:${port}`}`, authority: { host, port } };
}

function canonicalHost(rawHost: string) {
  if (!rawHost) throw new ExternalUrlError("The address needs a host name");
  // The host as typed: letters, digits, hyphens and dots, or non-ASCII letters for an
  // internationalized name. No percent escapes or other symbols that IDN conversion would rewrite.
  if (/[\x00-\x2c\x2f\x3a-\x40\x5b-\x60\x7b-\x7f]/.test(rawHost)) throw new ExternalUrlError("The host name isn't valid");
  const ascii = String(domainToASCII(rawHost) || "").toLowerCase();
  const host = ascii.endsWith(".") ? ascii.slice(0, -1) : ascii;
  if (!host || host.length > 253) throw new ExternalUrlError("The host name isn't valid");
  if (isIP(host)) throw new ExternalUrlError("The address must be a name, not an IP address");
  const labels = host.split(".");
  if (!labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw new ExternalUrlError("The host name isn't valid");
  // A last label that is a number makes browsers read the name as an IPv4 address.
  if (/^(?:[0-9]+|0x[0-9a-f]*)$/.test(labels[labels.length - 1])) throw new ExternalUrlError("The address must be a name, not an IP address");
  return host;
}

/** A Tailscale MagicDNS name (`*.ts.net`), canonical host as normalizeExternalUrl gives it. */
function isTailscaleHost(host: string) {
  return /\.ts\.net$/.test(host);
}

/**
 * The canonical origin of this Mac's name as Tailscale reported it, or null when the name isn't a
 * valid host name in the address grammar above, or isn't a Tailscale name (review s6d-3 finding 3).
 * Every name read from Tailscale passes here before it can reach the settings or the panel.
 */
function tailscaleNameOrigin(name: string): string | null {
  try {
    const { origin, authority } = normalizeExternalUrl(`https://${name}`);
    return authority.port === null && authority.host === name && isTailscaleHost(authority.host) ? origin : null;
  } catch {
    return null;
  }
}

module.exports = { ExternalUrlError, externalUrlIsSet, isTailscaleHost, normalizeExternalUrl, tailscaleNameOrigin };

export type { ExternalAuthority, ExternalUrl };
