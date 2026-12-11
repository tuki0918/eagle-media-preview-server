const { isIP } = require("net");

import type { IncomingMessage, Server, ServerResponse } from "http";

// Every request is parsed and given a route before the block list, sign-in or any handler sees it.
// The URL is never built from the Host header: `new URL(target, "http://" + host)` lets a Host such
// as `a.example/evil`, a `//host` target or an absolute-form target choose the origin.

type ListenerScheme = "http" | "https";

/** The validated Host of a request, in the two forms the checks need. */
interface RequestAuthority {
  scheme: ListenerScheme;
  /** For route matching: lower-case, one trailing dot removed, IPv6 compressed and in brackets. */
  host: string;
  /** The port in Host, or the listener scheme's default when Host has none. */
  port: number;
  /** The port as Host names it, or null when Host has none. */
  sentPort: number | null;
  /** What a same-origin browser sends as Origin: the trailing dot kept, a default port left out. */
  origin: string;
}

interface ParsedRequest {
  /** For routing only: the target parsed against a fixed base, so its origin is never the client's. */
  target: URL;
  authority: RequestAuthority;
  hasProxyHeaders: boolean;
}

type RequestParse = { ok: true; request: ParsedRequest } | { ok: false; status: 400 | 431 };

type Route = "external" | "local" | "lan";

/** The configured Tailscale address (externalUrl.cts): the default port is null. */
interface ExternalAuthority {
  host: string;
  port: number | null;
}

const MAX_HEADER_LINES = 100;
/** Node answers 431 above this. Set explicitly rather than relying on Node's default. */
const MAX_HEADER_BYTES = 16384;
const TARGET_BASE = "http://request.invalid";
const DEFAULT_PORTS: Record<ListenerScheme, number> = { http: 80, https: 443 };
const PROXY_HEADERS = new Set(["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded", "via"]);

/**
 * Header limits for a listener that parses its own requests: no cut-off on the number of lines, so
 * `rawHeaders` holds a duplicate Host however late it comes, and the byte limit stated outright.
 */
function applyHeaderLimits<T extends { maxHeadersCount: number | null }>(server: T): T {
  server.maxHeadersCount = 0;
  return server;
}

/**
 * Node answers a request's `Expect` header before the request callback runs: 100 Continue, or 417
 * for an expectation it doesn't know. `admit` runs first, so a request the server refuses gets that
 * refusal and never an interim 100. `admit` answers the refused requests itself.
 */
function admitBeforeExpectations(server: Server, { admit, expectationFailed }: {
  admit: (req: IncomingMessage, res: ServerResponse) => boolean;
  expectationFailed: (res: ServerResponse) => void;
}) {
  server.on("checkContinue", (req: IncomingMessage, res: ServerResponse) => {
    if (!admit(req, res)) return;
    res.writeContinue();
    server.emit("request", req, res);
  });
  server.on("checkExpectation", (req: IncomingMessage, res: ServerResponse) => {
    if (admit(req, res)) expectationFailed(res);
  });
}

/**
 * The device behind the Tailscale proxy (design §4.7): only for the external route, and only when
 * the admin turned the switch on. Serve and the verified Caddy recipe replace X-Forwarded-For with
 * the one address they saw, so exactly one line holding exactly one IP is believed. Anything else
 * (no line, two lines, a list, a port, brackets, a zone or garbage) is not what those proxies send,
 * and the socket peer is used.
 */
function forwardedClientAddress(req: IncomingMessage, peer: string) {
  const values: string[] = [];
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    if (req.rawHeaders[index].toLowerCase() === "x-forwarded-for") values.push(req.rawHeaders[index + 1]);
  }
  if (values.length !== 1) return peer;
  const value = values[0].trim();
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6 || value.includes("%")) return peer;
  // One spelling per address, so the lockout and the log never see two names for one device.
  const address = new URL(`http://[${value}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (!mapped) return address;
  const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

function tooManyHeaderLines(req: IncomingMessage) {
  return req.rawHeaders.length / 2 > MAX_HEADER_LINES;
}

function parseRequest(req: IncomingMessage, scheme: ListenerScheme): RequestParse {
  if (tooManyHeaderLines(req)) return { ok: false, status: 431 };
  const hostLines: string[] = [];
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    if (req.rawHeaders[index].toLowerCase() === "host") hostLines.push(req.rawHeaders[index + 1]);
  }
  if (hostLines.length !== 1) return { ok: false, status: 400 };
  const authority = parseAuthority(hostLines[0], scheme);
  const target = parseTarget(req.url);
  if (!authority || !target) return { ok: false, status: 400 };
  return { ok: true, request: { target, authority, hasProxyHeaders: hasProxyHeaders(req) } };
}

/** Whether a proxy (Tailscale Serve, a tunnel, a reverse proxy) handled the request on its way here. */
function hasProxyHeaders(req: IncomingMessage) {
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = req.rawHeaders[index].toLowerCase();
    if (PROXY_HEADERS.has(name) || name.startsWith("tailscale-")) return true;
  }
  return false;
}

// reg-name (LDH labels), an IPv4 dotted quad or a bracketed IPv6 address, then an optional port.
function parseAuthority(value: string, scheme: ListenerScheme): RequestAuthority | null {
  const match = /^(\[[0-9A-Fa-f:.]+\]|[0-9A-Za-z.-]+)(?::([0-9]+))?$/.exec(value);
  if (!match) return null;
  const [, rawHost, rawPort] = match;
  let port = DEFAULT_PORTS[scheme];
  let sentPort: number | null = null;
  if (rawPort !== undefined) {
    if (!/^[1-9][0-9]{0,4}$/.test(rawPort) || Number(rawPort) > 65535) return null;
    port = Number(rawPort);
    sentPort = port;
  }
  const sentHost = rawHost.toLowerCase();
  const host = sentHost.startsWith("[") ? canonicalIpv6(sentHost) : canonicalName(sentHost);
  if (!host) return null;
  const originHost = sentHost.startsWith("[") ? host : sentHost;
  const originPort = port === DEFAULT_PORTS[scheme] ? "" : `:${port}`;
  return { scheme, host, port, sentPort, origin: `${scheme}://${originHost}${originPort}` };
}

function canonicalIpv6(bracketed: string) {
  const address = bracketed.slice(1, -1);
  if (isIP(address) !== 6) return "";
  return new URL(`http://[${address}]`).hostname;
}

// A name whose last label is a number is read as an IPv4 address by browsers ("127.1", "0x7f000001";
// WHATWG "ends in a number"), so a decimal one must be a plain dotted quad here, without leading
// zeros or a trailing dot, and a hexadecimal one is refused.
function canonicalName(sent: string) {
  const name = sent.endsWith(".") ? sent.slice(0, -1) : sent;
  if (!name || name.length > 253) return "";
  const labels = name.split(".");
  if (!labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return "";
  const last = labels[labels.length - 1];
  if (/^0x[0-9a-f]*$/.test(last)) return "";
  if (!/^[0-9]+$/.test(last)) return name;
  const dottedQuad = labels.length === 4 && labels.every((label) => /^(?:0|[1-9][0-9]{0,2})$/.test(label) && Number(label) <= 255);
  return dottedQuad && name === sent ? name : "";
}

// Origin-form only: no absolute-form, no `//` or `\` that a URL parser reads as another host,
// no fragment, no space or control byte.
function parseTarget(raw: string | undefined) {
  const target = raw ?? "";
  if (!target.startsWith("/") || target.startsWith("//") || /[\\#\x00-\x20\x7f]/.test(target)) return null;
  const url = new URL(target, TARGET_BASE);
  return url.origin === TARGET_BASE ? url : null;
}

function isLoopbackPeer(address: string) {
  return address === "::1" || (isIP(address) === 4 && address.startsWith("127."));
}

function isIpLiteral(host: string) {
  return host.startsWith("[") || isIP(host) === 4;
}

function isLoopbackName(host: string) {
  return host === "localhost" || host === "[::1]" || (isIP(host) === 4 && host.startsWith("127."));
}

// The Tailscale address as the browser names it in Host: no port for https's default (443), which
// Serve passes on unchanged. The listener's own default port (80) plays no part here.
function isExternalAuthority(authority: RequestAuthority, external: ExternalAuthority) {
  const sentPort = authority.sentPort === 443 ? null : authority.sentPort;
  return authority.host === external.host && sentPort === external.port;
}

/**
 * Which kind of client this request comes from, or null when this server doesn't serve the address
 * it was sent to (answered with 421).
 * - external: a device through Tailscale Serve (or another proxy on this computer) by the configured
 *   Tailscale address. Only with remote mode on, whatever port the listener has.
 * - local: this computer's browser, by a loopback name or the configured Hostname, with no proxy headers.
 * - lan: another device on the network, by an IP address or the configured Hostname.
 * In local and lan the port must be the one this server listens on.
 */
function classifyRoute(request: ParsedRequest, { customDomain, external = null, listenerPort, peer }: {
  customDomain: string;
  /** The configured Tailscale address; null when remote mode is off. */
  external?: ExternalAuthority | null;
  listenerPort: number;
  /** The socket peer, normalized (IPv4-mapped IPv6 as IPv4). */
  peer: string;
}): Route | null {
  const { authority } = request;
  if (external && isLoopbackPeer(peer) && isExternalAuthority(authority, external)) return "external";
  if (authority.port !== listenerPort) return null;
  const configuredName = Boolean(customDomain) && authority.host === customDomain;
  if (isLoopbackPeer(peer)) {
    return !request.hasProxyHeaders && (isLoopbackName(authority.host) || configuredName) ? "local" : null;
  }
  return isIpLiteral(authority.host) || configuredName ? "lan" : null;
}

module.exports = {
  MAX_HEADER_BYTES,
  MAX_HEADER_LINES,
  admitBeforeExpectations,
  applyHeaderLimits,
  classifyRoute,
  forwardedClientAddress,
  hasProxyHeaders,
  parseRequest,
  tooManyHeaderLines,
};

export type { ExternalAuthority, ListenerScheme, ParsedRequest, RequestAuthority, RequestParse, Route };
