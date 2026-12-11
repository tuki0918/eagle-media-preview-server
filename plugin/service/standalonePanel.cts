import { SettingsConflictError, SettingsValidationError } from "./runtime.cjs";
import type { PanelSettings } from "./standaloneSettings.cjs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { access } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";

const { accessLogCsv } = require("./accessLog.cjs");
const { serveStatic, securityHeaders } = require("./static.cjs");
const { SettingsBusyError } = require("./settingsLock.cjs");
const { MAX_HEADER_BYTES, admitBeforeExpectations, applyHeaderLimits, hasProxyHeaders, tooManyHeaderLines } = require("./requestRoute.cjs");

export const DEFAULT_PANEL_PORT = 41531;

const panelDir = resolve(__dirname, "../standalone-panel");
const pluginDir = resolve(__dirname, "../../plugin");
const publicDir = resolve(__dirname, "../../public");
export interface PanelSnapshot {
  activeClients: number;
  blockedAddresses: Array<{ address: string; addedAt: number }>;
  settingsPath: string;
  libraryNames: Array<[string, string]>;
  servers: PanelServer[];
}

export interface PanelServer {
  index: number;
  state: "error" | "running" | "stopped";
  error: string;
  url: string;
  port: number;
  authEnabled: boolean;
  httpsEnabled: boolean;
  publicNetwork: boolean;
  /** B2 before S7, B1 and the hold from S7 (design §5, §7.5). */
  legacyHttps?: { value: unknown; held: boolean; notice: "removal_warning" | "removed" | null };
  libraries: Array<{ name: string; status: string }>;
  /** Advanced Sort progress by library; omitted while sort is off or the viewer is stopped. */
  sortIndexes?: PanelLibrarySortIndex[];
}

export type PanelLibrarySortIndex = { id: string; name: string } & (
  | { status: "waiting" }
  | { status: "building" | "ready"; loaded: number; total: number }
  | { status: "failed" | "unavailable"; reason: string }
);

type ActivityRange = "1h" | "24h" | "7d";
const filterFields = ["address", "event", "libraryId", "user"] as const;

export interface PanelActivityQuery {
  range: ActivityRange;
  type: string;
  search: string;
  searchKeys: { events: string[]; fields: string[] };
  filters: Array<{ field: typeof filterFields[number]; value: string }>;
}

interface PanelControls {
  activity(query: PanelActivityQuery): unknown;
  clearLog(): Promise<void>;
  exportLog(): unknown[];
  getSettings(): Promise<PanelSettings>;
  /** The legacy banner's actions (design §5): `{ action: "tailscale", externalUrl }`, `{ action: "http" }` or `{ action: "dismiss" }`. */
  legacyHttpsAction(payload: Record<string, unknown>): Promise<PanelSnapshot>;
  saveSettings(payload: Record<string, unknown>, switchOnly: boolean): Promise<PanelSettings>;
  setBlockedAddress(address: unknown, blocked: boolean): Promise<void>;
  setPower(index: number, enabled: boolean): Promise<void>;
  snapshot(): PanelSnapshot;
}

function activityQuery(query: URLSearchParams): PanelActivityQuery {
  const range = query.get("range");
  return {
    range: range === "1h" || range === "7d" ? range : "24h",
    type: query.get("type") || "",
    search: query.get("search") || "",
    searchKeys: { events: query.getAll("eventKey"), fields: query.getAll("fieldKey") },
    filters: filterFields.flatMap((field) => query.getAll(field).map((value) => ({ field, value }))),
  };
}

export class PanelRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

async function readPayload(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
    throw new PanelRequestError("Expected application/json", 415);
  }
  const maxBytes = 1024 * 1024;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) throw new PanelRequestError("Settings request is too large", 413);
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // The same error covers invalid JSON and bodies that are not objects.
  }
  throw new PanelRequestError("Expected a JSON object", 400);
}

export async function startStandalonePanel(controls: PanelControls, {
  assets = panelDir,
  port = DEFAULT_PANEL_PORT,
}: { assets?: string; port?: number } = {}) {
  const staticFiles = new Map([
    ["/", assets],
    ["/app.js", assets],
    ["/styles.css", publicDir],
    ["/assets/icon_on.svg", pluginDir],
    ["/assets/icon_off.svg", pluginDir],
  ]);
  try {
    await Promise.all([access(resolve(assets, "index.html")), access(resolve(assets, "app.js"))]);
  } catch {
    throw new Error("The management panel isn't built yet. Run `npm run build` first.");
  }

  const host = "127.0.0.1";
  const token = randomBytes(32).toString("base64url");
  const authorization = Buffer.from(`Bearer ${token}`);
  let authority: string;
  let origin: string;

  function json(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  }

  // Answers a refused request itself.
  function admit(req: IncomingMessage, res: ServerResponse) {
    for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value as string);
    res.setHeader("Cache-Control", "no-store");
    if (tooManyHeaderLines(req)) {
      res.setHeader("Connection", "close");
      json(res, 431, { error: "Too many request headers" });
      return false;
    }
    // The panel is never put behind a proxy: only the viewer port is (design §4.10). A request a
    // proxy relayed is refused even with the right Host, Origin and token.
    if (hasProxyHeaders(req)) {
      json(res, 403, { error: "The management panel can't be opened through a proxy. Open the 127.0.0.1 URL printed by the CLI on this computer." });
      return false;
    }
    return true;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!admit(req, res)) return;
    if (req.headers.host !== authority) {
      return json(res, 403, { error: "Open the 127.0.0.1 management panel URL printed by the CLI." });
    }
    if (req.headers.origin && req.headers.origin !== origin) {
      return json(res, 403, { error: "Forbidden" });
    }

    const [path, query] = (req.url || "/").split("?", 2);
    const assetDir = staticFiles.get(path);
    if (req.method === "GET" && assetDir) return serveStatic(path, res, assetDir);

    const supplied = Buffer.from(req.headers.authorization || "");
    if (supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)) {
      return json(res, 401, { error: "Open the management panel using the URL printed by the CLI." });
    }
    if (req.method === "GET" && path === "/api/settings") return json(res, 200, await controls.getSettings());
    if (req.method === "GET" && path === "/api/status") return json(res, 200, controls.snapshot());
    if (req.method === "GET" && path === "/api/activity") {
      return json(res, 200, controls.activity(activityQuery(new URLSearchParams(query))));
    }
    if (req.method === "GET" && path === "/api/activity/export") {
      const entries = controls.exportLog();
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      res.writeHead(200, {
        "Content-Disposition": `attachment; filename="standalone-access-log-${stamp}.csv"`,
        "Content-Type": "text/csv; charset=utf-8",
      });
      return res.end(accessLogCsv(entries));
    }
    if (req.method === "POST") {
      if (req.headers.origin !== origin) return json(res, 403, { error: "Forbidden" });
      if (path === "/api/settings" || path === "/api/settings/switch") {
        const form = await controls.saveSettings(await readPayload(req), path.endsWith("/switch"));
        return json(res, 200, { form, snapshot: controls.snapshot() });
      }
      if (path === "/api/settings/block" || path === "/api/settings/unblock") {
        const { address } = await readPayload(req);
        await controls.setBlockedAddress(address, path.endsWith("/block"));
        return json(res, 200, controls.snapshot());
      }
      if (path === "/api/settings/legacy-https") return json(res, 200, await controls.legacyHttpsAction(await readPayload(req)));
      if (path === "/api/activity/clear") {
        await controls.clearLog();
        return json(res, 200, {});
      }
      const power = /^\/api\/servers\/(\d+)\/(start|stop)$/.exec(path);
      if (power) {
        await controls.setPower(Number(power[1]), power[2] === "start");
        return json(res, 200, controls.snapshot());
      }
    }
    return json(res, 404, { error: "Not found" });
  }

  const server = applyHeaderLimits(createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (res.headersSent) res.destroy();
      else {
        const status = error instanceof PanelRequestError ? error.status
          : error instanceof SettingsConflictError || error instanceof SettingsBusyError ? 409
          : error instanceof SettingsValidationError ? 400
          : 500;
        json(res, status, {
          error: error instanceof Error ? error.message : String(error),
          code: error instanceof PanelRequestError ? error.code : undefined,
        });
      }
    });
  }));
  admitBeforeExpectations(server, {
    admit,
    expectationFailed: (res: ServerResponse) => {
      res.setHeader("Connection", "close");
      json(res, 417, { error: "Expectation failed" });
    },
  });
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(port, host, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      throw new Error(`Management panel port ${port} is already in use. Choose another port with --panel-port.`, { cause: error });
    }
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Unable to determine the management panel's address");
  authority = `${host}:${address.port}`;
  origin = `http://${authority}`;

  return {
    port: address.port,
    url: `${origin}/#${token}`,
    stop: () => new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections();
    }),
  };
}
