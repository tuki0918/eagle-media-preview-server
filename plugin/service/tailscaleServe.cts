// The Serve config as the plugin understands it (design §8.0 item 6) and the one classifier of a
// public port P (§8.1). Display, every write and the connection check use classifyPort, so they
// can't disagree about what is on P.
//
// The model is the v1.106.4 types from ipn/serve.go: ServeConfig, TCPPortHandler, WebServerConfig,
// HTTPHandler, plus ServiceConfig only far enough to see that Services are set. Any other key, at
// any depth, makes the config one the plugin never edits.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

/** A config as read: `null` (no Serve settings returned) or an object the model fully represents. */
type ServeConfig = JsonObject | null;

type PortState =
  | "unknown_keys"
  | "services"
  | "funnel"
  | "null_config"
  | "foreground"
  | "on"
  | "other_port"
  | "off"
  | "other_settings";

interface PortClassification {
  state: PortState;
  /** The root target n of the exact structure ("on" and "other_port"), else null. */
  targetPort: number | null;
}

const SERVE_CONFIG_KEYS = ["TCP", "Web", "Services", "AllowFunnel", "Foreground"];
const TCP_HANDLER_KEYS = ["HTTPS", "HTTP", "TCPForward", "TerminateTLS", "ProxyProtocol"];
const WEB_SERVER_KEYS = ["Handlers"];
const HTTP_HANDLER_KEYS = ["Path", "Proxy", "Text", "AcceptAppCaps", "Redirect"];
const SERVICE_CONFIG_KEYS = ["TCP", "Web", "Tun"];

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPortKey(key: string) {
  return /^[1-9][0-9]{0,4}$/.test(key) && Number(key) <= 65535;
}

/**
 * The port of a HostPort key as upstream reads it (`HostPort.Port`: `net.SplitHostPort`, then a
 * decimal uint16, so `host:0443` is port 443). Null when the key has no port that parses: such a
 * key makes the config one the plugin can't represent. Occupancy uses this number; the exact
 * structure still needs the literal `F:P` (§8.1 rule 6).
 */
function hostPortPort(key: string): number | null {
  let host: string;
  let port: string;
  if (key.startsWith("[")) {
    const end = key.indexOf("]");
    if (end < 0 || key[end + 1] !== ":") return null;
    host = key.slice(1, end);
    port = key.slice(end + 2);
  } else {
    const at = key.lastIndexOf(":");
    if (at < 0) return null;
    host = key.slice(0, at);
    if (host.includes(":")) return null;
    port = key.slice(at + 1);
  }
  if (/[\[\]]/.test(host) || !/^[0-9]+$/.test(port)) return null;
  const value = Number(port);
  return value <= 65535 ? value : null;
}

function hasHostPortKeys(value: JsonObject) {
  return Object.keys(value).every((key) => hostPortPort(key) !== null);
}

function onlyKeys(value: JsonObject, allowed: string[]) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isTcpHandler(value: Json) {
  if (!isObject(value) || !onlyKeys(value, TCP_HANDLER_KEYS)) return false;
  for (const key of ["HTTPS", "HTTP"]) if (key in value && typeof value[key] !== "boolean") return false;
  for (const key of ["TCPForward", "TerminateTLS"]) if (key in value && typeof value[key] !== "string") return false;
  if ("ProxyProtocol" in value && !Number.isInteger(value.ProxyProtocol)) return false;
  return true;
}

function isHttpHandler(value: Json) {
  if (!isObject(value) || !onlyKeys(value, HTTP_HANDLER_KEYS)) return false;
  for (const key of ["Path", "Proxy", "Text", "Redirect"]) if (key in value && typeof value[key] !== "string") return false;
  if ("AcceptAppCaps" in value) {
    const caps = value.AcceptAppCaps;
    if (!Array.isArray(caps) || !caps.every((cap) => typeof cap === "string")) return false;
  }
  return true;
}

function isWebServer(value: Json) {
  if (!isObject(value) || !onlyKeys(value, WEB_SERVER_KEYS)) return false;
  if (!("Handlers" in value)) return true;
  const handlers = value.Handlers;
  return isObject(handlers) && Object.values(handlers).every(isHttpHandler);
}

function isTcpMap(value: Json) {
  return isObject(value) && Object.entries(value).every(([key, handler]) => isPortKey(key) && isTcpHandler(handler));
}

function isWebMap(value: Json) {
  return isObject(value) && hasHostPortKeys(value) && Object.values(value).every(isWebServer);
}

function isServiceConfig(value: Json) {
  if (!isObject(value) || !onlyKeys(value, SERVICE_CONFIG_KEYS)) return false;
  if ("TCP" in value && !isTcpMap(value.TCP)) return false;
  if ("Web" in value && !isWebMap(value.Web)) return false;
  if ("Tun" in value && typeof value.Tun !== "boolean") return false;
  return true;
}

/** Whether the model represents every key and value of `value` (§8.0 item 6). */
function isRepresentable(value: Json): boolean {
  if (!isObject(value) || !onlyKeys(value, SERVE_CONFIG_KEYS)) return false;
  if ("TCP" in value && !isTcpMap(value.TCP)) return false;
  if ("Web" in value && !isWebMap(value.Web)) return false;
  if ("Services" in value && !(isObject(value.Services) && Object.values(value.Services).every(isServiceConfig))) return false;
  if ("AllowFunnel" in value && !(isObject(value.AllowFunnel) && hasHostPortKeys(value.AllowFunnel) && Object.values(value.AllowFunnel).every((allowed) => typeof allowed === "boolean"))) return false;
  if ("Foreground" in value && !(isObject(value.Foreground) && Object.values(value.Foreground).every(isRepresentable))) return false;
  return true;
}

type ParsedServeConfig = { ok: true; config: ServeConfig } | { ok: false };

/** Parses a serve-config body. `{ ok: false }` is a body the plugin can't fully represent. */
function parseServeConfig(body: string): ParsedServeConfig {
  let value: Json;
  try {
    value = JSON.parse(body);
  } catch {
    return { ok: false };
  }
  if (value === null) return { ok: true, config: null };
  return isRepresentable(value) ? { ok: true, config: value as JsonObject } : { ok: false };
}

function objectAt(value: JsonObject, key: string): JsonObject {
  const found = value[key];
  return isObject(found) ? found : {};
}

function foregroundConfigs(config: JsonObject): JsonObject[] {
  return Object.values(objectAt(config, "Foreground")).filter(isObject);
}

function hasServices(config: JsonObject): boolean {
  return Object.keys(objectAt(config, "Services")).length > 0 || foregroundConfigs(config).some(hasServices);
}

/** Any AllowFunnel key with port P, any host, any value, in the background or any foreground config. */
function hasFunnelKey(config: JsonObject, port: number): boolean {
  return Object.keys(objectAt(config, "AllowFunnel")).some((key) => hostPortPort(key) === port)
    || foregroundConfigs(config).some((entry) => hasFunnelKey(entry, port));
}

function usesPort(config: JsonObject, port: number) {
  return String(port) in objectAt(config, "TCP") || Object.keys(objectAt(config, "Web")).some((key) => hostPortPort(key) === port);
}

function webKey(host: string, port: number) {
  return `${host}:${port}`;
}

const PROXY_TARGET = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;

function proxyTarget(port: number) {
  return `http://127.0.0.1:${port}`;
}

/** The root target n when P holds exactly the plugin's structure for name F (§8.1 rule 6). */
function exactTarget(config: JsonObject, port: number, host: string): number | null {
  const tcp = objectAt(config, "TCP")[String(port)];
  if (!isObject(tcp) || Object.keys(tcp).length !== 1 || tcp.HTTPS !== true) return null;
  const web = objectAt(config, "Web");
  const keysOnPort = Object.keys(web).filter((key) => hostPortPort(key) === port);
  if (keysOnPort.length !== 1 || keysOnPort[0] !== webKey(host, port)) return null;
  const server = web[keysOnPort[0]];
  if (!isObject(server) || Object.keys(server).length !== 1) return null;
  const handlers = server.Handlers;
  if (!isObject(handlers) || Object.keys(handlers).length !== 1 || !("/" in handlers)) return null;
  const root = handlers["/"];
  if (!isObject(root) || Object.keys(root).length !== 1 || typeof root.Proxy !== "string") return null;
  const match = PROXY_TARGET.exec(root.Proxy);
  if (!match || Number(match[1]) > 65535) return null;
  return Number(match[1]);
}

/** F as the plugin compares it: lowercase, without the trailing dot. */
function normalizeDnsName(name: string) {
  const lower = name.toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

/**
 * The §8.1 classifier of port P for this Mac's name F and this server's port. The first rule that
 * matches decides. `config` is what parseServeConfig returned; `representable: false` is rule 1.
 */
function classifyPort(parsed: ParsedServeConfig, port: number, host: string, serverPort: number): PortClassification {
  const result = (state: PortState, targetPort: number | null = null) => ({ state, targetPort });
  if (!parsed.ok) return result("unknown_keys");
  const config = parsed.config;
  if (config === null) return result("null_config");
  if (hasServices(config)) return result("services");
  if (hasFunnelKey(config, port)) return result("funnel");
  if (foregroundConfigs(config).some((entry) => usesPort(entry, port))) return result("foreground");
  const target = exactTarget(config, port, normalizeDnsName(host));
  if (target !== null) return result(target === serverPort ? "on" : "other_port", target);
  if (!usesPort(config, port)) return result("off");
  return result("other_settings");
}

/** Every public port the background config mentions, besides P (for "Also forwarded"). */
function otherServePorts(config: ServeConfig, port: number): number[] {
  if (!config) return [];
  const ports = new Set<number>();
  for (const key of Object.keys(objectAt(config, "TCP"))) ports.add(Number(key));
  for (const key of Object.keys(objectAt(config, "Web"))) {
    const found = hostPortPort(key);
    if (found !== null) ports.add(found);
  }
  ports.delete(port);
  return [...ports].sort((a, b) => a - b);
}

function clone<T extends Json>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function dropIfEmpty(config: JsonObject, key: string) {
  if (isObject(config[key]) && Object.keys(config[key] as JsonObject).length === 0) delete config[key];
}

/** `tailscale serve --bg --https=P --set-path=/ http://127.0.0.1:<port>` as a config change (§8.3). */
function withMapping(config: ServeConfig, port: number, host: string, targetPort: number): JsonObject {
  const next: JsonObject = config ? clone(config) : {};
  next.TCP = { ...objectAt(next, "TCP"), [String(port)]: { HTTPS: true } };
  next.Web = { ...objectAt(next, "Web"), [webKey(normalizeDnsName(host), port)]: { Handlers: { "/": { Proxy: proxyTarget(targetPort) } } } };
  return next;
}

/** The mapping removed: `TCP[P]` and `Web["F:P"]`, nothing else. */
function withoutMapping(config: JsonObject, port: number, host: string): JsonObject {
  const next = clone(config);
  const tcp = objectAt(next, "TCP");
  delete tcp[String(port)];
  const web = objectAt(next, "Web");
  delete web[webKey(normalizeDnsName(host), port)];
  dropIfEmpty(next, "TCP");
  dropIfEmpty(next, "Web");
  return next;
}

/** Move: only `Web["F:P"].Handlers["/"].Proxy` changes. */
function withTarget(config: JsonObject, port: number, host: string, targetPort: number): JsonObject {
  const next = clone(config);
  const server = objectAt(next, "Web")[webKey(normalizeDnsName(host), port)] as JsonObject;
  const root = (server.Handlers as JsonObject)["/"] as JsonObject;
  root.Proxy = proxyTarget(targetPort);
  return next;
}

function canonicalJson(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

/** Deep equality of two configs, key order ignored (the after-check, §8.0 item 6). */
function sameServeConfig(a: ServeConfig, b: ServeConfig) {
  return canonicalJson(a) === canonicalJson(b);
}

module.exports = {
  canonicalJson,
  classifyPort,
  normalizeDnsName,
  otherServePorts,
  parseServeConfig,
  proxyTarget,
  sameServeConfig,
  withMapping,
  withTarget,
  withoutMapping,
};

export type { Json, JsonObject, ParsedServeConfig, PortClassification, PortState, ServeConfig };
