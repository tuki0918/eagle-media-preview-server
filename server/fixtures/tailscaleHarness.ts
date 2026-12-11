import { createRequire } from "node:module";
import { resolve } from "node:path";
import { BUNDLE, DNS, fakeCommands, freePort, makeStateTree, startFakeLocalApi, type FakeProfile } from "./fakeTailscale";

const require = createRequire(import.meta.url);
const GENERATED = resolve("dist/.generated/plugin-service");
export const { createTailscaleForwarding, probePort, copyCommands, chooseCheckAddress, sendCheckRequest, forwardingServerFromManager } = require(`${GENERATED}/tailscaleForwarding.cjs`);
export const access = require(`${GENERATED}/tailscaleAccess.cjs`);
export const serve = require(`${GENERATED}/tailscaleServe.cjs`);

export interface HarnessOptions {
  profiles: FakeProfile[];
  /** This server's configured port. Default: a free port, so the Turn on probe finds it refused. */
  port?: number;
  listening?: boolean;
  externalUrl?: string;
  allowlist?: unknown[];
  commands?: ReturnType<typeof fakeCommands>;
  probe?: (port: number) => Promise<string>;
  forwardingOptions?: Record<string, unknown>;
  requestDeadlineMs?: number;
}

/** The forwarding manager on the fake LocalAPI, the fake state tree and the fake codesign. */
export async function harness(cleanups: Array<() => unknown>, { profiles, port, listening = true, externalUrl = `https://${DNS}`, allowlist = [BUNDLE], commands = fakeCommands(), probe, forwardingOptions = {}, requestDeadlineMs }: HarnessOptions) {
  const api = await startFakeLocalApi(profiles);
  cleanups.push(() => api.close());
  const tree = await makeStateTree(api.port);
  cleanups.push(() => tree.cleanup());
  const serverPort = port ?? await freePort();
  const server = { port: serverPort, listeningPort: listening ? serverPort : null as number | null, externalUrl };
  const probes: number[] = [];
  const forwarding = createTailscaleForwarding({
    platform: "darwin",
    serverState: async () => ({ ...server }),
    access: { stateDir: tree.dir, allowlist, runCommand: commands.runCommand, appExists: commands.appExists, expectedOwnerUid: process.getuid!(), expectedAdminGid: tree.gid, ...(requestDeadlineMs ? { requestDeadlineMs } : {}) },
    probe: async (target: number) => {
      probes.push(target);
      return probe ? probe(target) : probePort(target);
    },
    ...forwardingOptions,
  });
  return { api, tree, commands, server, forwarding, probes };
}

/** The offer for an action on the main line or an "Also forwarded" entry. */
export function offerFor(view: any, action: string, servePort?: number) {
  if (!view.available) return null;
  if (servePort === undefined || view.forwarding.servePort === servePort) {
    const found = view.forwarding.offers.find((offer: any) => offer.action === action);
    if (found || servePort !== undefined) return found ?? null;
  }
  const also = view.alsoForwarded.find((entry: any) => entry.servePort === servePort);
  return also?.offer?.action === action ? also.offer : null;
}
