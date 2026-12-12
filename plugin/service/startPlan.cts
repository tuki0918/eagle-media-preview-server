const { externalUrlIsSet, normalizeExternalUrl } = require("./externalUrl.cjs");
const { publicNetworkOn } = require("./settingsChange.cjs");

import type { ExternalUrl } from "./externalUrl.cjs";
import type { LegacyHttpsValue } from "./legacyHttps.cjs";

// The start plan and start check. Every start path builds a plan from the settings it just read and
// checks it before any listener, socket or timer, so a server never starts in a combination that is
// not supported. The check itself is pure.

type StartBlockCode =
  | "remote_requires_password"
  | "remote_url_invalid"
  | "remote_requires_loopback_bind"
  | "remote_and_lan"
  | "legacy_https_unresolved"
  | "legacy_https_invalid";

/** What the start check needs to know about one server, frozen when it is built. */
interface ServerPlan {
  /** The Tailscale HTTPS address as stored, or "" when remote access is off. */
  externalUrlRaw: string;
  /** The parsed address, or null when it is absent or invalid. */
  externalUrl: ExternalUrl | null;
  /** The address the listener binds. */
  host: string;
  /** Whether sign-in is required (password protection on, with users). */
  hasUsers: boolean;
  /** The stored httpsEnabled as the hold reads it. */
  legacyHttps: LegacyHttpsValue;
  /** Tailscale on as a settings file's switch reads it; false for an address given on the command line. */
  tailscaleEnabled: boolean;
}

interface StartBlock {
  code: StartBlockCode;
  fix: string;
}

const FIXES: Record<StartBlockCode, string> = {
  remote_requires_password: "Turn on password protection, or clear the Tailscale address.",
  remote_url_invalid: "Correct the Tailscale address (https://<name>.ts.net), or clear it.",
  remote_requires_loopback_bind: "With a Tailscale address, the server must listen on 127.0.0.1 only.",
  remote_and_lan: "Use either Tailscale or Public Network, not both. Turn one of them off.",
  legacy_https_unresolved: "Built-in HTTPS was removed. Set up Tailscale, or use this server without encryption.",
  legacy_https_invalid: "\"httpsEnabled\" is neither true nor false, and built-in HTTPS was removed. Set up Tailscale, or use this server without encryption.",
};

// "Public Network" is the switch that makes the server listen on every address.
const SAME_NETWORK_HOST = "0.0.0.0";

function planServer({ externalUrl, host, httpsEnabled, hasUsers, legacyHttps, tailscaleEnabled = false }: {
  externalUrl: unknown;
  host: string;
  httpsEnabled: boolean;
  hasUsers: boolean;
  /** Read from the stored value; without it, the effective boolean decides. */
  legacyHttps?: LegacyHttpsValue;
  /**
   * The settings file's Tailscale switch (tailscaleSwitchOn), for the servers that run from it: the
   * plugin's and the standalone panel's. The same mode pair the settings write checks.
   */
  tailscaleEnabled?: boolean;
}): Readonly<ServerPlan> {
  const externalUrlRaw = typeof externalUrl === "string" ? externalUrl : externalUrl == null ? "" : String(externalUrl);
  let parsed: ExternalUrl | null = null;
  if (externalUrlIsSet(externalUrlRaw)) {
    try {
      parsed = normalizeExternalUrl(externalUrlRaw);
    } catch {
      parsed = null;
    }
  }
  return Object.freeze({
    externalUrlRaw,
    externalUrl: parsed,
    host,
    hasUsers,
    legacyHttps: legacyHttps ?? (httpsEnabled ? "on" : "off"),
    tailscaleEnabled,
  });
}

function startBlock(plan: Readonly<ServerPlan>): StartBlock | null {
  const block = (code: StartBlockCode) => ({ code, fix: FIXES[code] });
  // Held before anything else: no listener and no certificate is read until it is resolved.
  if (plan.legacyHttps === "on") return block("legacy_https_unresolved");
  if (plan.legacyHttps === "invalid") return block("legacy_https_invalid");
  // Tailscale and Public Network both on (only a file edited by hand): refused also before an
  // address is saved. With the switch on and this computer's bind, a first run starts without one.
  if (plan.tailscaleEnabled && publicNetworkOn(plan.host)) return block("remote_and_lan");
  if (!externalUrlIsSet(plan.externalUrlRaw)) return null;
  if (!plan.hasUsers) return block("remote_requires_password");
  if (!plan.externalUrl) return block("remote_url_invalid");
  if (plan.host === SAME_NETWORK_HOST) return block("remote_and_lan");
  if (plan.host !== "127.0.0.1") return block("remote_requires_loopback_bind");
  return null;
}

class StartBlockedError extends Error {
  code: StartBlockCode;
  fix: string;
  server: string;

  constructor({ code, fix }: StartBlock, server = "") {
    super(`${code}: ${fix}`);
    this.name = "StartBlockedError";
    this.code = code;
    this.fix = fix;
    this.server = server;
  }
}

module.exports = { SAME_NETWORK_HOST, StartBlockedError, planServer, startBlock };

export type { ServerPlan, StartBlock, StartBlockCode };
