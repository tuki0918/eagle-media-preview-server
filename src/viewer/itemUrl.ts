// An item's source URL: a web link, or an app link such as eagle://item/ID.
// Keep in step with isItemUrl in plugin/service/viewerServer.cts, which checks saved values.

// The `scheme://` must be spelled out: `https:example.org` parses as absolute here, but an
// HTTPS page reads it as a relative link.
const SCHEME_URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;
// Schemes that run code or reach local or in-page content instead of opening a page or an app.
const BLOCKED_PROTOCOLS = new Set(["about:", "blob:", "data:", "file:", "filesystem:", "javascript:", "vbscript:"]);

/** The parsed URL a link should open, or null when the value isn't a URL the viewer links to. */
export function parseItemUrl(value: string): URL | null {
  if (!SCHEME_URL_PATTERN.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (BLOCKED_PROTOCOLS.has(parsed.protocol)) return null;
  if (isWebUrl(parsed) && !parsed.host) return null;
  return parsed;
}

export function isWebUrl(url: URL) {
  return url.protocol === "http:" || url.protocol === "https:";
}
