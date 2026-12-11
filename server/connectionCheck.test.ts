import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { connect as tlsConnect, createServer as createTlsServer, type ConnectionOptions } from "node:tls";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { BUNDLE, DNS, fakeCommands, freePort, makeStateTree, mapping, profile, startFakeLocalApi } from "./fixtures/fakeTailscale";
import { chooseCheckAddress, createTailscaleForwarding, forwardingServerFromManager } from "./fixtures/tailscaleHarness";

// Step S6a, design §8.2 (the connection check) and the §9 S6 "Check" row. A local TLS frontend
// stands in for Tailscale Serve in front of the real viewer; the check connects to the chosen
// Tailscale IP, which the test's connect function sends to 127.0.0.1 and records.

const require = createRequire(import.meta.url);
const GENERATED = resolve("dist/.generated/plugin-service");
const { createServerManager, createSettingsStore, hashPassword } = require(`${GENERATED}/runtime.cjs`);
const { createConnectionCheckRegistry } = require(`${GENERATED}/connectionCheck.cjs`);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function hasOpenssl() {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const tlsTest = test.skipIf(!hasOpenssl());

const certificates = new Map<string, { cert: string; key: string }>();
async function certificateFor(name: string) {
  const cached = certificates.get(name);
  if (cached) return cached;
  const dir = await mkdtemp(join(tmpdir(), "emps-check-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=emps-check", "-addext", `subjectAltName=DNS:${name}`, "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  const made = { cert: await readFile(join(dir, "cert.pem"), "utf8"), key: await readFile(join(dir, "key.pem"), "utf8") };
  await rm(dir, { recursive: true, force: true });
  certificates.set(name, made);
  return made;
}

/** Tailscale Serve's stand-in: TLS ends here, origin-form HTTP to the viewer, Host kept, XFF set. */
async function frontend(backendPort: () => number) {
  const { cert, key } = await certificateFor(DNS);
  const seen: IncomingHttpHeaders[] = [];
  const server = createHttpsServer({ cert, key }, (req, res) => {
    seen.push(req.headers);
    const headers: IncomingHttpHeaders = { ...req.headers, "x-forwarded-for": "100.101.102.103" };
    delete headers.connection;
    const upstream = httpRequest({ host: "127.0.0.1", port: backendPort(), method: req.method, path: req.url, headers, agent: false }, (response) => {
      res.writeHead(response.statusCode || 502, { "cache-control": String(response.headers["cache-control"] ?? "") });
      response.pipe(res);
    });
    upstream.once("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  return listen(server, seen);
}

async function listen<T extends { listen: Function; close: Function; address: Function }>(server: T, seen: unknown[] = []) {
  await new Promise<void>((resolveListen) => (server as any).listen(0, "127.0.0.1", resolveListen));
  const sockets = new Set<Socket>();
  (server as any).on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  cleanups.push(() => new Promise<void>((resolveClose) => {
    for (const socket of sockets) socket.destroy();
    (server as any).close(() => resolveClose());
  }));
  return { port: ((server as any).address() as { port: number }).port, seen, sockets };
}

/** A TLS listener that records the decrypted bytes and, optionally, answers with a fixed response. */
async function recordingTls(name: string, answer: string | null) {
  const { cert, key } = await certificateFor(name);
  const received: Buffer[] = [];
  let handshakes = 0;
  const server = createTlsServer({ cert, key }, (socket) => {
    handshakes += 1;
    socket.on("data", (chunk) => {
      received.push(chunk);
      if (answer !== null && Buffer.concat(received).includes("\r\n\r\n")) socket.end(answer);
    });
    socket.on("error", () => {});
  });
  const listening = await listen(server);
  return { ...listening, received, bytes: () => Buffer.concat(received).toString("latin1"), handshakes: () => handshakes };
}

async function setup({ servePort, ips = ["100.101.102.103", "fd7a:115c:a1e0::1234"], deadlineMs = 2000 }: { servePort?: number; ips?: string[]; deadlineMs?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "emps-check-settings-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "settings.json");
  const port = await freePort();
  const front = servePort ? { port: servePort } : await frontend(() => port);
  const records: unknown[] = [];
  await writeFile(filePath, JSON.stringify({
    settingsVersion: 2, sessionSecret: "s".repeat(64), host: "127.0.0.1", port, authEnabled: true,
    authUsers: [{ username: "admin", passwordHash: hashPassword("correct horse"), role: "admin" }],
    externalUrl: `https://${DNS}:${front.port}`, trustForwardedFor: true,
  }));
  const manager = createServerManager({
    accessLog: { load: async () => {}, record(entry: unknown) { records.push(entry); }, recordOnce() {}, flush: async () => {}, filePath: `${filePath}.log` },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
  });
  cleanups.push(() => manager.stop());
  const api = await startFakeLocalApi([profile("a", mapping(front.port, port), { ips })]);
  cleanups.push(() => api.close());
  const tree = await makeStateTree(api.port);
  cleanups.push(() => tree.cleanup());
  const { cert } = await certificateFor(DNS);
  const connected: string[] = [];
  const challenges: string[] = [];
  const forwarding = createTailscaleForwarding({
    platform: "darwin",
    ...forwardingServerFromManager(manager),
    access: { stateDir: tree.dir, allowlist: [BUNDLE], runCommand: fakeCommands().runCommand, expectedOwnerUid: process.getuid!(), expectedAdminGid: tree.gid },
    beginCheck: (target: { origin: string; port: number }) => {
      const handle = manager.beginConnectionCheck(target);
      if (handle) challenges.push(handle.challenge);
      return handle;
    },
    checkCa: cert,
    checkDeadlineMs: deadlineMs,
    checkConnect: (options: ConnectionOptions) => {
      connected.push(String(options.host));
      return tlsConnect({ ...options, host: "127.0.0.1" });
    },
  });
  assert.equal((await manager.start()).state, "running");
  return { api, manager, forwarding, port, front, connected, challenges, records };
}

tlsTest("succeeds only with this viewer's acceptance; the challenge arrives after the handshake and never in logs", async () => {
  const { forwarding, front, connected, challenges, records } = await setup();
  const view = await forwarding.read();
  assert.equal(view.forwarding.code, "on");
  assert.ok(view.check);
  assert.equal(view.check.bound.address, "100.101.102.103");
  const result = await forwarding.checkConnection(view.check);
  assert.equal(result.outcome, "ok");
  assert.deepEqual(connected, ["100.101.102.103"]);
  const [headers] = (front as any).seen as IncomingHttpHeaders[];
  assert.equal(headers["x-emps-check"], challenges[0]);
  assert.equal(headers.host, `${DNS}:${front.port}`);
  assert.equal(JSON.stringify(records).includes(challenges[0]), false);
  // Its offer can be used again (a new click), with a new challenge.
  assert.equal((await forwarding.checkConnection(view.check)).outcome, "ok");
  assert.notEqual(challenges[0], challenges[1]);
});

tlsTest("another server's 204 at the address → another server answered; a 421 → address mismatch", async () => {
  const other = await recordingTls(DNS, "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
  const { forwarding } = await setup({ servePort: other.port });
  const view = await forwarding.read();
  assert.equal((await forwarding.checkConnection(view.check)).outcome, "another_server");
  assert.match(other.bytes(), /^GET \/api\/connection-check HTTP\/1\.1\r\n/);
  const mismatch = await recordingTls(DNS, "HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\n\r\n");
  const second = await setup({ servePort: mismatch.port });
  assert.equal((await second.forwarding.checkConnection((await second.forwarding.read()).check)).outcome, "address_mismatch");
});

/** The address and port the running viewer serves: what a check is bound to. */
async function checkTarget(manager: { status(): Promise<{ url: string; port: number }> }) {
  const status = await manager.status();
  return { origin: status.url, port: status.port };
}

tlsTest("the viewer accepts a challenge once, before it expires, for the latest check, on the same viewer", async () => {
  const { manager, front } = await setup();
  const send = (challenge: string) => new Promise<number>((resolveSend, rejectSend) => {
    const socket = tlsConnect({ host: "127.0.0.1", port: front.port, servername: DNS, ca: certificates.get(DNS)!.cert });
    socket.once("secureConnect", () => socket.write(`GET /api/connection-check HTTP/1.1\r\nHost: ${DNS}:${front.port}\r\nX-EMPS-Check: ${challenge}\r\nConnection: close\r\n\r\n`));
    let text = "";
    socket.on("data", (chunk) => { text += chunk; });
    socket.once("end", () => resolveSend(Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0)));
    socket.once("error", rejectSend);
  });
  // Reused.
  const first = manager.beginConnectionCheck(await checkTarget(manager));
  assert.equal(await send(first.challenge), 204);
  assert.equal(first.accepted(), true);
  assert.equal(await send(first.challenge), 404);
  // Parallel: a newer check discards the older one.
  const a = manager.beginConnectionCheck(await checkTarget(manager));
  const b = manager.beginConnectionCheck(await checkTarget(manager));
  assert.equal(await send(a.challenge), 404);
  assert.equal(a.accepted(), false);
  assert.equal(await send(b.challenge), 204);
  // Viewer swap: a restart gives a new viewer that never saw the challenge.
  const swapped = manager.beginConnectionCheck(await checkTarget(manager));
  await manager.restart();
  assert.equal(await send(swapped.challenge), 404);
  assert.equal(swapped.accepted(), false);
  // A settings save discards it too.
  const saved = manager.beginConnectionCheck(await checkTarget(manager));
  await manager.saveSettings({ autoStart: true, revision: (await manager.status()).settingsRevision });
  assert.equal(await send(saved.challenge), 404);
  // Not on the local route: the same request straight to the viewer is refused.
  const local = manager.beginConnectionCheck(await checkTarget(manager));
  const status = (await manager.status()).port;
  const localStatus = await new Promise<number>((resolveLocal, rejectLocal) => {
    const request = httpRequest({ host: "127.0.0.1", port: status, path: "/api/connection-check", headers: { "X-EMPS-Check": local.challenge }, agent: false }, (response) => {
      response.resume();
      resolveLocal(response.statusCode || 0);
    });
    request.once("error", rejectLocal);
    request.end();
  });
  assert.equal(localStatus, 404);
  assert.equal(local.accepted(), false);
  // Stopped: nothing to begin.
  await manager.stop();
  assert.equal(manager.beginConnectionCheck(await checkTarget(manager)), null);
});

test("an expired challenge is refused", () => {
  let now = 1000;
  const registry = createConnectionCheckRegistry({ lifetimeMs: 100, now: () => now });
  const handle = registry.begin();
  now += 101;
  assert.equal(registry.accept(handle.challenge), false);
  assert.equal(handle.accepted(), false);
  const fresh = registry.begin();
  assert.equal(registry.accept("x"), false);
  assert.equal(registry.accept(fresh.challenge.toUpperCase()), false);
  assert.equal(registry.accept(fresh.challenge), true);
  assert.equal(fresh.accepted(), true);
  fresh.cancel();
  assert.equal(fresh.accepted(), false);
});

test("the IP: CGNAT IPv4 when present, the Tailscale IPv6 when only that; none, loopback or LAN → not offered", async () => {
  assert.equal(chooseCheckAddress(["fd7a:115c:a1e0::1", "100.64.0.1"]), "100.64.0.1");
  assert.equal(chooseCheckAddress(["fd7a:115c:a1e0:ab12:4843:cd96:6258:b240"]), "fd7a:115c:a1e0:ab12:4843:cd96:6258:b240");
  for (const ips of [[], ["127.0.0.1"], ["::1"], ["192.168.1.20"], ["100.128.0.1"], ["100.63.255.255"], ["fd00::1"], "100.64.0.1", null]) {
    assert.equal(chooseCheckAddress(ips), null, JSON.stringify(ips));
  }
  for (const ips of [[], ["127.0.0.1"], ["192.168.1.20"]]) {
    const { forwarding } = await setup({ servePort: 443, ips });
    const view = await forwarding.read();
    assert.equal(view.forwarding.code, "on");
    assert.equal(view.check, null);
  }
  const { forwarding, connected } = await setup({ servePort: 443, ips: ["fd7a:115c:a1e0::99"] });
  const view = await forwarding.read();
  assert.equal(view.check.bound.address, "fd7a:115c:a1e0::99");
  void connected;
});

tlsTest("a wrong certificate name, a refused connection or a stalled handshake: no request bytes reach the listener", async () => {
  const wrong = await recordingTls("someone-else.example", "HTTP/1.1 204 No Content\r\n\r\n");
  const a = await setup({ servePort: wrong.port });
  assert.equal((await a.forwarding.checkConnection((await a.forwarding.read()).check)).outcome, "certificate");
  await new Promise((settle) => setTimeout(settle, 50));
  assert.equal(wrong.bytes(), "");

  const b = await setup({ servePort: await freePort() });
  assert.equal((await b.forwarding.checkConnection((await b.forwarding.read()).check)).outcome, "no_answer");

  const raw: Buffer[] = [];
  const stall = await listen(createNetServer((socket) => socket.on("data", (chunk) => raw.push(chunk))));
  const c = await setup({ servePort: stall.port, deadlineMs: 300 });
  assert.equal((await c.forwarding.checkConnection((await c.forwarding.read()).check)).outcome, "no_answer");
  const seen = Buffer.concat(raw).toString("latin1");
  assert.equal(seen.includes("connection-check"), false);
  assert.equal(c.challenges.some((challenge) => seen.includes(challenge)), false);
  await new Promise((settle) => setTimeout(settle, 50));
  assert.equal([...stall.sockets].every((socket) => socket.destroyed || socket.readableEnded), true, "the deadline destroyed the socket");
});

tlsTest("proxy variables set → the bytes arrive only at the chosen IP; eligible but no answer → No answer, socket destroyed", async () => {
  const proxyBytes: Buffer[] = [];
  const proxy = await listen(createNetServer((socket) => socket.on("data", (chunk) => proxyBytes.push(chunk))));
  const saved = { ...process.env };
  cleanups.push(() => {
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NODE_USE_ENV_PROXY", "ALL_PROXY"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  const url = `http://127.0.0.1:${proxy.port}`;
  Object.assign(process.env, { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, ALL_PROXY: url, NODE_USE_ENV_PROXY: "1" });
  const { forwarding, connected } = await setup();
  assert.equal((await forwarding.checkConnection((await forwarding.read()).check)).outcome, "ok");
  assert.deepEqual(connected, ["100.101.102.103"]);
  assert.equal(proxyBytes.length, 0);

  const silent = await recordingTls(DNS, null);
  const quiet = await setup({ servePort: silent.port, deadlineMs: 300 });
  assert.equal((await quiet.forwarding.checkConnection((await quiet.forwarding.read()).check)).outcome, "no_answer");
  assert.match(silent.bytes(), /^GET \/api\/connection-check HTTP\/1\.1\r\n/);
  await new Promise((settle) => setTimeout(settle, 50));
  assert.equal([...silent.sockets].every((socket) => socket.destroyed), true);
});

tlsTest("not offered: forwarding off, the server stopped, or the forwarding gone at the click", async () => {
  const { api, manager, forwarding, front, port } = await setup();
  const view = await forwarding.read();
  api.profile().config = {};
  assert.equal((await forwarding.checkConnection(view.check)).outcome, "not_offered");
  api.profile().config = mapping(front.port, port);
  const again = await forwarding.read();
  await manager.stop();
  assert.equal((await forwarding.checkConnection(again.check)).outcome, "not_offered");
  assert.equal((await forwarding.read()).check, null);
});
