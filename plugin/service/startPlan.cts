const { externalUrlIsSet, normalizeExternalUrl } = require("./externalUrl.cjs");

import type { ExternalUrl } from "./externalUrl.cjs";

// The start plan and start check (design §4.6). Every start path builds a plan from the settings it
// just read and checks it before any certificate read, listener, socket or timer, so a server never
// starts in a combination the design doesn't support. The check itself is pure.

type StartBlockCode =
  | "remote_requires_password"
  | "remote_url_invalid"
  | "remote_requires_loopback_bind"
  | "remote_with_builtin_https"
  | "remote_and_lan";

/** What the start check needs to know about one server, frozen when it is built. */
interface ServerPlan {
  /** The Tailscale HTTPS address as stored, or "" when remote access is off. */
  externalUrlRaw: string;
  /** The parsed address, or null when it is absent or invalid. */
  externalUrl: ExternalUrl | null;
  /** The address the listener binds. */
  host: string;
  httpsEnabled: boolean;
  /** Whether sign-in is required (password protection on, with users). */
  hasUsers: boolean;
}

interface StartBlock {
  code: StartBlockCode;
  fix: string;
}

const FIXES: Record<StartBlockCode, string> = {
  remote_requires_password: "Turn on password protection, or clear the Tailscale address.",
  remote_url_invalid: "Correct the Tailscale address (https://<name>.ts.net), or clear it.",
  remote_requires_loopback_bind: "With a Tailscale address, the server must listen on 127.0.0.1 only.",
  remote_with_builtin_https: "Turn off built-in HTTPS: Tailscale provides HTTPS.",
  remote_and_lan: "Use either Tailscale or Same network, not both. Turn one of them off.",
};

// "Same network" is the switch that makes the server listen on every address.
const SAME_NETWORK_HOST = "0.0.0.0";

function planServer({ externalUrl, host, httpsEnabled, hasUsers }: {
  externalUrl: unknown;
  host: string;
  httpsEnabled: boolean;
  hasUsers: boolean;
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
  return Object.freeze({ externalUrlRaw, externalUrl: parsed, host, httpsEnabled, hasUsers });
}

function startBlock(plan: Readonly<ServerPlan>): StartBlock | null {
  if (!externalUrlIsSet(plan.externalUrlRaw)) return null;
  const block = (code: StartBlockCode) => ({ code, fix: FIXES[code] });
  if (!plan.hasUsers) return block("remote_requires_password");
  if (!plan.externalUrl) return block("remote_url_invalid");
  if (plan.host === SAME_NETWORK_HOST) return block("remote_and_lan");
  if (plan.host !== "127.0.0.1") return block("remote_requires_loopback_bind");
  if (plan.httpsEnabled) return block("remote_with_builtin_https");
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
