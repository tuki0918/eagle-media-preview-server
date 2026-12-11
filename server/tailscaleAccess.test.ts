import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, symlink, unlink, writeFile, rename } from "node:fs/promises";
import { createServer as createNetServer, type Socket } from "node:net";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Duplex } from "node:stream";
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { BUNDLE, DNS, TOKEN, fakeCommands, freePort, makeStateTree, mapping, profile, startFakeLocalApi } from "./fixtures/fakeTailscale";
import { access, createTailscaleForwarding, harness, offerFor } from "./fixtures/tailscaleHarness";

// Step S6a, design §8.0 (verified LocalAPI access) and the §9 S6 "Access" row. The real HTTP client
// talks to a fake LocalAPI on loopback; codesign, plutil and /Library/Tailscale are fakes.

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const { openLocalApi, localApiRequestOptions, SIGNATURE_REQUIREMENT, TAILSCALE_ALLOWLIST } = access;

async function recordingListener() {
  const received: Buffer[] = [];
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("data", (chunk) => received.push(chunk));
    socket.on("error", () => {});
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  cleanups.push(() => new Promise<void>((resolveClose) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolveClose());
  }));
  return { port: (server.address() as { port: number }).port, received, bytes: () => Buffer.concat(received).toString("latin1") };
}

/** A socket that answers one LocalAPI request from memory and records what was written to it. */
function memorySocket(body = "[]", version = BUNDLE.daemonVersion) {
  const written: Buffer[] = [];
  const socket = new Duplex({
    write(chunk, _encoding, callback) {
      written.push(Buffer.from(chunk));
      if (Buffer.concat(written).includes("\r\n\r\n")) {
        this.push(`HTTP/1.1 200 OK\r\nTailscale-Version: ${version}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
        this.push(null);
      }
      callback();
    },
    read() {},
  });
  return { socket, bytes: () => Buffer.concat(written).toString("latin1") };
}

test("the signature requirement names the standalone app, the Developer ID and Tailscale's team; the G1 candidate allowlists exactly the installed macsys pair", () => {
  assert.match(SIGNATURE_REQUIREMENT, /^anchor apple generic and identifier "io\.tailscale\.ipn\.macsys" and /);
  assert.match(SIGNATURE_REQUIREMENT, /certificate leaf\[subject\.OU\] = "W5364U7YZB"/);
  assert.match(SIGNATURE_REQUIREMENT, /certificate 1\[field\.1\.2\.840\.113635\.100\.6\.2\.6\] exists/);
  // Read from /Applications/Tailscale.app (plutil, codesign) and `tailscale version --daemon` for G1.
  assert.deepEqual(TAILSCALE_ALLOWLIST, [{ bundleShortVersion: "1.106.4", bundleVersion: "101.106.4", daemonVersion: "1.106.4-t88274021a-g0d21e28df" }]);
});

test("app checks: requirement fails, wrong identifier, App Store, Windows, bundle pair off the list → copy path with no LocalAPI request", async () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["requirement fails", { commands: fakeCommands({ codesignCode: 3 }) }, "unconfirmed"],
    ["wrong identifier", { commands: fakeCommands({ identifier: "com.example.tailscale" }) }, "unconfirmed"],
    ["App Store", { commands: fakeCommands({ identifier: "io.tailscale.ipn.macos" }) }, "app_store"],
    ["not installed", { commands: fakeCommands({ identifier: null }) }, "not_installed"],
    // Review s6d-2 finding 3: the bundle is there, its identifier can't be read: a failed read.
    ["identifier unreadable", { commands: fakeCommands({ identifierUnreadable: true }) }, "unconfirmed"],
    ["bundle short version", { commands: fakeCommands({ shortVersion: "1.106.5" }) }, "not_allowlisted"],
    ["bundle version", { commands: fakeCommands({ version: "101.106.5" }) }, "not_allowlisted"],
    ["empty allowlist", { allowlist: [] }, "not_allowlisted"],
  ];
  for (const [name, options, reason] of cases) {
    const { api, forwarding, commands } = await harness(cleanups, { profiles: [profile("a", null)], ...options });
    const view = await forwarding.read();
    assert.equal(view.available, false, name);
    assert.equal(view.reason, reason, name);
    assert.equal(api.requests.length, 0, name);
    assert.match(view.commands.serve, /^tailscale serve --https=443 --set-path=\/ http:\/\/127\.0\.0\.1:\d+$/, name);
    // codesign ran with the pinned requirement, on the fixed bundle path only.
    for (const call of commands.calls.filter((entry) => entry.file === "/usr/bin/codesign")) {
      assert.deepEqual(call.args, ["--verify", "--strict", "--deep", "--all-architectures", `-R=${SIGNATURE_REQUIREMENT}`, "/Applications/Tailscale.app"], name);
    }
  }
  // Windows and Linux: nothing is checked or run at all (owner decision 6).
  for (const platform of ["win32", "linux"]) {
    const { api, forwarding, commands } = await harness(cleanups, { profiles: [profile("a", null)], forwardingOptions: { platform } });
    const view = await forwarding.read();
    assert.equal(view.reason, "not_macos");
    assert.equal(commands.calls.length, 0);
    assert.equal(api.requests.length, 0);
    assert.equal(view.commands.serve.includes("--bg"), false);
  }
});

test("a Tailscale-Version not on the allowlist → copy path after the first answer, no further request", async () => {
  const { api, forwarding } = await harness(cleanups, { profiles: [profile("a", null)] });
  api.version = "1.106.5-tdeadbeef";
  const view = await forwarding.read();
  assert.equal(view.reason, "not_allowlisted");
  assert.equal(api.requests.length, 1);
});

test("credential: wrong owner, group or mode, a symlinked folder, a bad or unreadable token, 401, 403, a token from a previous start → copy path", async () => {
  const run = async (name: string, change: (h: Awaited<ReturnType<typeof harness>>) => Promise<void> | void, reason = "unconfirmed", maxRequests = 0) => {
    const h = await harness(cleanups, { profiles: [profile("a", null)] });
    await change(h);
    const view = await h.forwarding.read();
    assert.equal(view.available, false, name);
    assert.equal(view.reason, reason, name);
    assert.ok(h.api.requests.length <= maxRequests, `${name}: ${h.api.requests.length} requests`);
    assert.equal(JSON.stringify(view).includes(TOKEN), false, name);
    return h;
  };
  // Owner and group are compared with what tailscaled sets (root:admin); the harness passes the
  // test's own ids, so asking for root, or for another group, is the wrong-owner case.
  const wrongOwner = await harness(cleanups, { profiles: [profile("a", null)] });
  const owner = await createTailscaleForwarding({
    platform: "darwin",
    serverState: async () => wrongOwner.server,
    access: { stateDir: wrongOwner.tree.dir, allowlist: [BUNDLE], runCommand: wrongOwner.commands.runCommand, expectedOwnerUid: 0, expectedAdminGid: wrongOwner.tree.gid },
  }).read();
  assert.equal(owner.reason, "unconfirmed");
  const wrongGroup = await createTailscaleForwarding({
    platform: "darwin",
    serverState: async () => wrongOwner.server,
    access: { stateDir: wrongOwner.tree.dir, allowlist: [BUNDLE], runCommand: wrongOwner.commands.runCommand, expectedOwnerUid: process.getuid!(), expectedAdminGid: 80 === wrongOwner.tree.gid ? 81 : 80 },
  }).read();
  assert.equal(wrongGroup.reason, "unconfirmed");
  assert.equal(wrongOwner.api.requests.length, 0);

  await run("folder writable by others", (h) => chmod(h.tree.dir, 0o757));
  await run("folder writable by group", (h) => chmod(h.tree.dir, 0o775));
  await run("token mode 0644", (h) => chmod(h.tree.tokenPath, 0o644));
  await run("token mode 0600", (h) => chmod(h.tree.tokenPath, 0o600));
  await run("symlinked folder", async (h) => {
    const real = `${h.tree.dir}-real`;
    await rename(h.tree.dir, real);
    await symlink(real, h.tree.dir);
  });
  await run("ipnport not a symlink", async (h) => {
    await unlink(join(h.tree.dir, "ipnport"));
    await writeFile(join(h.tree.dir, "ipnport"), String(h.api.port));
  });
  await run("ipnport with a leading zero", async (h) => {
    await unlink(join(h.tree.dir, "ipnport"));
    await symlink(`0${h.api.port}`, join(h.tree.dir, "ipnport"));
  });
  await run("bad token", async (h) => {
    await chmod(h.tree.tokenPath, 0o600);
    await writeFile(h.tree.tokenPath, "not a token!\n");
    await chmod(h.tree.tokenPath, 0o640);
  });
  await run("token longer than 128", async (h) => {
    await chmod(h.tree.tokenPath, 0o600);
    await writeFile(h.tree.tokenPath, "a".repeat(129));
    await chmod(h.tree.tokenPath, 0o640);
  });
  await run("unreadable token (missing)", (h) => unlink(h.tree.tokenPath));
  await run("unreadable folder (not an admin)", (h) => chmod(h.tree.dir, 0o700).then(() => chmod(h.tree.dir, 0o000)), process.getuid!() === 0 ? "unconfirmed" : "not_admin");
  // A token file left for an earlier port: ipnport now names a port with no token file.
  await run("token from a previous start", async (h) => {
    await unlink(join(h.tree.dir, "ipnport"));
    await symlink(String(await freePort()), join(h.tree.dir, "ipnport"));
  });
  // The old token still in the current file: tailscaled answers 401, and nothing more is sent.
  await run("stale token refused (401)", async (h) => {
    await chmod(h.tree.tokenPath, 0o600);
    await writeFile(h.tree.tokenPath, "staleToken0123");
    await chmod(h.tree.tokenPath, 0o640);
  }, "unconfirmed", 1);
  await run("401", (h) => { h.api.refuseWith = 401; }, "unconfirmed", 1);
  await run("403", (h) => { h.api.refuseWith = 403; }, "unconfirmed", 1);
});

test("pinned socket: the request bytes with a dummy token arrive only at the createConnection socket; with agent: false they don't", async () => {
  const elsewhere = await recordingListener();
  const memory = memorySocket();
  const tree = await makeStateTree(elsewhere.port);
  cleanups.push(() => tree.cleanup());
  const api = await openLocalApi({ platform: "darwin", stateDir: tree.dir, allowlist: [BUNDLE], runCommand: fakeCommands().runCommand, expectedOwnerUid: process.getuid!(), expectedAdminGid: tree.gid, connect: () => memory.socket });
  const response = await api.request("profiles");
  assert.equal(response.status, 200);
  const bytes = memory.bytes();
  assert.match(bytes, /^GET \/localapi\/v0\/profiles\/ HTTP\/1\.1\r\n/);
  assert.match(bytes, /\r\nHost: local-tailscaled\.sock\r\n/i);
  assert.ok(bytes.includes(`Authorization: Basic ${Buffer.from(`:${TOKEN}`).toString("base64")}`));
  assert.doesNotMatch(bytes, /\r\n(Origin|Referer):/i);
  await new Promise((settle) => setTimeout(settle, 50));
  assert.equal(elsewhere.received.length, 0);

  // The guard: the same options with `agent: false` added make Node ignore the factory.
  const guard = memorySocket();
  const options = { ...localApiRequestOptions({ port: elsewhere.port, token: TOKEN, endpoint: "profiles", connect: () => guard.socket }), agent: false };
  const request = httpRequest(options);
  request.on("error", () => {});
  request.end();
  await new Promise((settle) => setTimeout(settle, 200));
  request.destroy();
  assert.equal(guard.bytes(), "", "with agent: false the factory isn't used");
  assert.match(elsewhere.bytes(), /^GET \/localapi\/v0\/profiles\/ HTTP\/1\.1/, "with agent: false the bytes go to a socket Node opened itself");
});

test("proxy variables (HTTP_PROXY, HTTPS_PROXY, NODE_USE_ENV_PROXY=1) don't move the bytes off the pinned socket", async () => {
  const proxy = await recordingListener();
  const daemon = await startFakeLocalApi([profile("a", null)]);
  cleanups.push(() => daemon.close());
  const tree = await makeStateTree(daemon.port);
  cleanups.push(() => tree.cleanup());
  const dir = await mkdtemp(join(tmpdir(), "emps-proxy-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "child.cjs");
  await writeFile(script, `
const { Duplex } = require("stream");
const { openLocalApi } = require(${JSON.stringify(resolve("dist/.generated/plugin-service/tailscaleAccess.cjs"))});
const input = JSON.parse(process.env.EMPS_INPUT);
const runCommand = async (file, args) => {
  if (file === "/usr/bin/codesign") return { code: 0, stdout: "" };
  const values = { CFBundleIdentifier: "io.tailscale.ipn.macsys", CFBundleShortVersionString: input.bundle.bundleShortVersion, CFBundleVersion: input.bundle.bundleVersion };
  return { code: 0, stdout: values[args[1]] + "\\n" };
};
let written = "";
const memory = () => new Duplex({
  write(chunk, _e, cb) { written += chunk; if (written.includes("\\r\\n\\r\\n")) { this.push("HTTP/1.1 200 OK\\r\\nTailscale-Version: " + input.bundle.daemonVersion + "\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\n[]"); this.push(null); } cb(); },
  read() {},
});
(async () => {
  const base = { platform: "darwin", stateDir: input.stateDir, allowlist: [input.bundle], runCommand, expectedOwnerUid: input.uid, expectedAdminGid: input.gid };
  const pinned = await (await openLocalApi({ ...base, connect: memory })).request("profiles");
  const real = await (await openLocalApi(base)).request("profiles");
  process.stdout.write(JSON.stringify({ pinned: pinned.status, real: real.status, real_body: real.body.toString(), written }));
})().catch((error) => { process.stdout.write(JSON.stringify({ error: String(error) })); });
`);
  const proxyUrl = `http://127.0.0.1:${proxy.port}`;
  const output = await new Promise<string>((resolveRun, rejectRun) => {
    execFile(process.execPath, [script], {
      env: { ...process.env, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl, NO_PROXY: "", NODE_USE_ENV_PROXY: "1", EMPS_INPUT: JSON.stringify({ stateDir: tree.dir, bundle: BUNDLE, uid: process.getuid!(), gid: tree.gid }) },
      timeout: 15000,
    }, (error, stdout) => (error ? rejectRun(error) : resolveRun(stdout)));
  });
  const result = JSON.parse(output);
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.pinned, 200);
  assert.match(result.written, /^GET \/localapi\/v0\/profiles\/ HTTP\/1\.1/);
  assert.equal(result.real, 200);
  assert.equal(daemon.requests.length, 1, "the real socket went to the credential's port");
  await new Promise((settle) => setTimeout(settle, 50));
  assert.equal(proxy.received.length, 0, "nothing reached the proxy");
});

test("only the listed endpoints are requested, without Origin or Referer, and the token appears in no output", async () => {
  const logs: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
  const { api, forwarding } = await harness(cleanups, { profiles: [profile("a", null)], listening: false });
  const view = await forwarding.read();
  assert.equal(view.forwarding.code, "null_config");
  const result = await forwarding.act(offerFor(view, "turn_on"));
  assert.equal(result.kind, "done");
  const allowed = new Set(["GET /localapi/v0/status?peers=false", "GET /localapi/v0/profiles/", "GET /localapi/v0/profiles/current", "GET /localapi/v0/serve-config", "POST /localapi/v0/serve-config"]);
  for (const request of api.requests) {
    assert.ok(allowed.has(`${request.method} ${request.path}`), `${request.method} ${request.path}`);
    assert.equal(request.headers.origin, undefined);
    assert.equal(request.headers.referer, undefined);
    assert.equal(request.headers.host, "local-tailscaled.sock");
  }
  api.refuseWith = 401;
  const refused = await forwarding.read();
  assert.equal(refused.available, false);
  assert.equal(JSON.stringify([view, result, refused]).includes(TOKEN), false);
  assert.equal(logs.join("\n").includes(TOKEN), false);
});

test("serve-config: an unknown key at any depth, or non-empty Services → no POST, copy path; null is a fixture of its own", async () => {
  const exact = mapping(443, 1);
  const unknown = [
    { ...exact, Unknown: true },
    { ...exact, TCP: { "443": { HTTPS: true, Fancy: 1 } } },
    { ...exact, Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:1" } }, Extra: {} } } },
    { ...exact, Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:1", Weird: "x" } } } } },
    { ...exact, Foreground: { session: { TCP: { "8443": { HTTPS: true, New: true } } } } },
    { ...exact, AllowFunnel: { [`${DNS}:8443`]: "yes" } },
    { ...exact, TCP: { "0443": { HTTPS: true } } },
  ];
  for (const config of unknown) {
    const { api, forwarding, server } = await harness(cleanups, { profiles: [profile("a", config)] });
    exact.Web[`${DNS}:443`].Handlers["/"].Proxy = `http://127.0.0.1:${server.port}`;
    const view = await forwarding.read();
    assert.equal(view.forwarding.code, "unknown_keys", JSON.stringify(config));
    assert.deepEqual(view.forwarding.offers, []);
    assert.equal(view.check, null);
    assert.equal(api.posts().length, 0);
  }
  const { api, forwarding, server } = await harness(cleanups, { profiles: [profile("a", null)] });
  api.profile().config = { ...mapping(443, server.port), Services: { "svc:media": { Tun: true } } };
  const services = await forwarding.read();
  assert.equal(services.forwarding.code, "services");
  assert.deepEqual(services.forwarding.offers, []);
  assert.equal(services.check, null);
  api.profile().config = null;
  const unset = await forwarding.read();
  assert.equal(unset.forwarding.code, "null_config");
  assert.deepEqual(unset.forwarding.offers.map((offer: any) => [offer.action, offer.confirm]), [["turn_on", "D14"]]);
  assert.equal(api.posts().length, 0);
});

test("known entries on other ports and other known settings keep their meaning after each write", async () => {
  const others = {
    TCP: { "22": { TCPForward: "127.0.0.1:22" }, "8443": { HTTPS: true } },
    Web: { [`${DNS}:8443`]: { Handlers: { "/app": { Proxy: "http://127.0.0.1:3000" }, "/static": { Path: "/srv/www" }, "/hi": { Text: "hello" } } }, [`other.example.ts.net:9443`]: { Handlers: { "/": { Redirect: "https://example.com" } } } },
    AllowFunnel: { [`${DNS}:10000`]: true },
  };
  const { api, forwarding, server } = await harness(cleanups, { profiles: [profile("a", structuredClone(others))], listening: false });
  const before = JSON.stringify(others);
  const keep = (config: any) => {
    const copy = structuredClone(config);
    delete copy.TCP["443"];
    delete copy.Web[`${DNS}:443`];
    return copy;
  };
  const on = await forwarding.act(offerFor(await forwarding.read(), "turn_on"));
  assert.equal(on.kind, "done");
  assert.deepEqual(keep(api.profile().config), JSON.parse(before));
  server.port = await freePort();
  server.listeningPort = null;
  const moved = await forwarding.act(offerFor(await forwarding.read(), "move"));
  assert.equal(moved.kind, "done");
  assert.deepEqual(keep(api.profile().config), JSON.parse(before));
  const off = await forwarding.act(offerFor(moved.view, "turn_off"));
  assert.equal(off.kind, "done");
  assert.deepEqual(api.profile().config, JSON.parse(before));
  assert.equal(api.posts().length, 3);
});

test("classifier order: a foreground AllowFunnel key next to an exact background mapping → Funnel settings, and nothing is offered or written", async () => {
  const variants = [
    { session: { AllowFunnel: { [`${DNS}:443`]: true } } },
    { session: { AllowFunnel: { [`${DNS}:443`]: false } } },
    { session: { AllowFunnel: { [`someone-else.ts.net:443`]: true } } },
  ];
  for (const foreground of variants) {
    const h = await harness(cleanups, { profiles: [profile("a", null)] });
    h.api.profile().config = { ...mapping(443, h.server.port), Foreground: foreground };
    const view = await h.forwarding.read();
    assert.equal(view.forwarding.code, "funnel", JSON.stringify(foreground));
    assert.deepEqual(view.forwarding.offers, []);
    assert.equal(view.check, null);
    // A background AllowFunnel key for another host on P counts the same.
    h.api.profile().config = { ...mapping(443, h.server.port), AllowFunnel: { [`other.ts.net:443`]: false } };
    assert.equal((await h.forwarding.read()).forwarding.code, "funnel");
    assert.equal(h.api.posts().length, 0);
  }
  // An offer made before the Funnel key appeared is refused at the click: no POST.
  const h = await harness(cleanups, { profiles: [profile("a", null)] });
  h.api.profile().config = mapping(443, h.server.port);
  const view = await h.forwarding.read();
  const off = offerFor(view, "turn_off");
  const check = view.check;
  assert.ok(off && check);
  h.api.profile().config = { ...mapping(443, h.server.port), Foreground: variants[0] };
  const result = await h.forwarding.act(off);
  assert.equal(result.kind, "stale");
  assert.equal(result.view.forwarding.code, "funnel");
  assert.equal(result.reoffer, null);
  assert.equal((await h.forwarding.checkConnection(check)).outcome, "not_offered");
  assert.equal(h.api.posts().length, 0);
});
