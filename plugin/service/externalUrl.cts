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

function normalizeExternalUrl(value: unknown): ExternalUrl {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) throw new ExternalUrlError("Enter the Tailscale HTTPS address");
  if (/[\x00-\x20\x7f\\]/.test(raw)) throw new ExternalUrlError("The address can't contain spaces, control characters or \\");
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

module.exports = { ExternalUrlError, normalizeExternalUrl };

export type { ExternalAuthority, ExternalUrl };
