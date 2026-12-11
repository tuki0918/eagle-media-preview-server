import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { CookieJar } from "tough-cookie";

// Step S3 (design §4.2 external, §4.3, §4.4, §4.5): the external route behind a TLS frontend that
// stands in for Tailscale Serve (TLS ends there; origin-form HTTP to the loopback viewer with Host
// kept and X-Forwarded-For set), session cookies in a real cookie jar, and the session epoch.

const require = createRequire(import.meta.url);
const GENERATED = resolve("dist/.generated/plugin-service");
const { createViewerServer } = require(`${GENERATED}/viewerServer.cjs`);
const { buildAccessUrl, createServerManager, createSettingsStore, hashPassword } = require(`${GENERATED}/runtime.cjs`);
const { externalSessionCookieName } = require(`${GENERATED}/auth.cjs`);
const { epochPathFor, resolveSettingsPath } = require(`${GENERATED}/settingsLock.cjs`);
const { classifyRoute, parseRequest } = require(`${GENERATED}/requestRoute.cjs`);
const { runStandalone } = require(`${GENERATED}/standalone.cjs`);
const WRITER = resolve("server/fixtures/settingsWriter.cjs");

const NAMES = ["viewer.emps-test.ts.net", "a.emps-test.ts.net", "b.emps-test.ts.net", "other.emps-test.ts.net"];
const PASSWORD = "correct horse";
const UNREADABLE = "Settings can't be read on this computer.";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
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

let certificate: { cert: string; key: string } | null = null;
// A test-only certificate for the Tailscale-like names, made at test time (nothing stored in the repo).
async function testCertificate() {
  if (certificate) return certificate;
  const dir = await mkdtemp(join(tmpdir(), "emps-tls-"));
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=emps-test",
    "-addext", `subjectAltName=${NAMES.map((name) => `DNS:${name}`).join(",")}`,
    "-keyout", keyPath, "-out", certPath,
  ], { stdio: "ignore" });
  certificate = { cert: await readFile(certPath, "utf8"), key: await readFile(keyPath, "utf8") };
  await rm(dir, { recursive: true, force: true });
  return certificate;
}

async function freePort() {
  const reservation = createNetServer();
  await new Promise<void>((resolveListen) => reservation.listen(0, "127.0.0.1", resolveListen));
  const { port } = reservation.address() as { port: number };
  await new Promise<void>((resolveClose) => reservation.close(() => resolveClose()));
  return port;
}

// Like Tailscale Serve: TLS ends here, and the request goes on as origin-form HTTP/1.1 to the
// viewer on loopback, Host kept, X-Forwarded-For overwritten with the client it saw.
// `forwardedFor` stands for the device it saw: fixed, or chosen per request by the test.
async function startFrontend(backendPort: () => number, { forwardedFor }: { forwardedFor?: string | (() => string) } = {}) {
  const { cert, key } = await testCertificate();
  const server = createHttpsServer({ cert, key }, (req, res) => {
    const seen = typeof forwardedFor === "function" ? forwardedFor() : forwardedFor;
    const headers: IncomingHttpHeaders = { ...req.headers, "x-forwarded-for": seen ?? req.socket.remoteAddress };
    delete headers.connection;
    const upstream = httpRequest({ host: "127.0.0.1", port: backendPort(), method: req.method, path: req.url, headers, agent: false }, (response) => {
      const out = { ...response.headers };
      delete out.connection;
      delete out["keep-alive"];
      delete out["transfer-encoding"];
      res.writeHead(response.statusCode || 502, out);
      response.pipe(res);
    });
    upstream.once("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  cleanups.push(() => new Promise((resolveClose) => server.close(resolveClose)));
  server.unref();
  return (server.address() as { port: number }).port;
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  json(): Record<string, unknown>;
}

// A browser stand-in: every name resolves to this computer, the certificate is checked against the
// test certificate, and cookies go through a real jar (prefix, Secure, host-only rules applied).
async function browser(jar = new CookieJar()) {
  const { cert } = await testCertificate();
  const lookup = (_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options?.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
    else callback(null, "127.0.0.1", 4);
  };
  const send = (url: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
    const cookie = jar.getCookieStringSync(url);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<Reply>((resolveReply, rejectReply) => {
      const request = httpsRequest(new URL(url), {
        method,
        ca: cert,
        agent: false,
        lookup: lookup as never,
        headers: { ...(cookie ? { Cookie: cookie } : {}), ...(payload ? { "Content-Type": "application/json" } : {}), ...headers },
      }, async (response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(chunk as Buffer);
        for (const line of response.headers["set-cookie"] ?? []) jar.setCookieSync(line, url);
        const data = Buffer.concat(chunks);
        resolveReply({ status: response.statusCode || 0, headers: response.headers, body: data, json: () => JSON.parse(data.toString("utf8")) });
      });
      request.once("error", rejectReply);
      request.end(payload);
    });
  };
  return { jar, send };
}

// A plain HTTP request on the viewer's own port (the local route), with exactly the headers given.
function direct(url: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise<Reply>((resolveReply, rejectReply) => {
    const request = httpRequest(new URL(url), { method, agent: false, headers: { ...(payload ? { "Content-Type": "application/json" } : {}), ...headers } }, async (response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(chunk as Buffer);
      const data = Buffer.concat(chunks);
      resolveReply({ status: response.statusCode || 0, headers: response.headers, body: data, json: () => JSON.parse(data.toString("utf8")) });
    });
    request.once("error", rejectReply);
    request.end(payload);
  });
}

// The built-in HTTPS listener on 127.0.0.1 (the test certificate names no IP, so it isn't checked).
function directHttps(url: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise<Reply>((resolveReply, rejectReply) => {
    const request = httpsRequest(new URL(url), { method, agent: false, rejectUnauthorized: false, headers: { ...(payload ? { "Content-Type": "application/json" } : {}), ...headers } }, async (response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(chunk as Buffer);
      const data = Buffer.concat(chunks);
      resolveReply({ status: response.statusCode || 0, headers: response.headers, body: data, json: () => JSON.parse(data.toString("utf8")) });
    });
    request.once("error", rejectReply);
    request.end(payload);
  });
}

function cookieValue(setCookie: string[] | undefined, name: string) {
  const line = (setCookie ?? []).find((entry) => entry.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).split(";")[0] : "";
}

async function signIn(send: Awaited<ReturnType<typeof browser>>["send"], origin: string, username: string) {
  const reply = await send(`${origin}/api/auth/login`, { method: "POST", headers: { Origin: origin }, body: { username, password: PASSWORD } });
  assert.equal(reply.status, 200, reply.body.toString());
  return reply;
}

async function signedIn(send: Awaited<ReturnType<typeof browser>>["send"], origin: string) {
  const reply = await send(`${origin}/api/auth/status`);
  assert.equal(reply.status, 200);
  return reply.json().authenticated === true;
}

async function directSignIn(origin: string, cookieName = "viewer_session_http") {
  const reply = await direct(`${origin}/api/auth/login`, { method: "POST", headers: { Origin: origin }, body: { username: "admin", password: PASSWORD } });
  assert.equal(reply.status, 200, reply.body.toString());
  const token = cookieValue(reply.headers["set-cookie"], cookieName);
  assert.ok(token);
  return token;
}

async function directSignedIn(origin: string, cookie: string) {
  return (await direct(`${origin}/api/auth/status`, { headers: { Cookie: cookie } })).json().authenticated === true;
}

const USERS = [
  { username: "admin", passwordHash: hashPassword(PASSWORD), role: "admin" },
  { username: "editor", passwordHash: hashPassword(PASSWORD), role: "editor" },
  { username: "viewer", passwordHash: hashPassword(PASSWORD), role: "viewer" },
  { username: "bob", passwordHash: hashPassword(PASSWORD), role: "viewer" },
];
const SECRET = "external-route-test-secret-0123456789abcdef";

async function settingsDir() {
  const dir = await mkdtemp(join(tmpdir(), "emps-s3-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeSettings(filePath: string, settings: Record<string, unknown> = {}) {
  await writeFile(filePath, JSON.stringify({
    settingsVersion: 2,
    sessionSecret: SECRET,
    host: "127.0.0.1",
    authEnabled: true,
    authUsers: USERS,
    ...settings,
  }, null, 2));
}

// A store that has created the settings file and its epoch, and the `.epoch` path a viewer reads.
async function epochStore(filePath: string, settings: Record<string, unknown> = {}) {
  await writeSettings(filePath, settings);
  const store = createSettingsStore({ filePath });
  await store.load();
  await store.ensureEpoch();
  const epochFile: string = epochPathFor(await resolveSettingsPath(filePath));
  assert.equal(await store.epochFile(), epochFile);
  return { store, epochFile };
}

async function startViewer(options: Record<string, unknown>) {
  const viewer = createViewerServer({ host: "127.0.0.1", port: 0, authUsers: USERS, sessionSecret: SECRET, ...options });
  await viewer.start();
  cleanups.push(() => viewer.stop());
  return viewer;
}

async function mediaFixture() {
  const dir = await settingsDir();
  const filePath = join(dir, "clip.mp4");
  const thumbnailPath = join(dir, "clip_thumbnail.png");
  await writeFile(filePath, Buffer.alloc(4096, 7));
  await writeFile(thumbnailPath, "thumb");
  const libraryPath = join(dir, "Family.library");
  const stars: Array<[string, unknown]> = [];
  const eagleClient = {
    async appInfo() {
      return { version: "1.0.0" };
    },
    async libraryInfo() {
      return { path: libraryPath, name: "Family" };
    },
    async folders() {
      return { items: [], total: 0, offset: 0, limit: 1 };
    },
    async itemById(id: string) {
      return { data: [{ id, name: "clip", ext: "mp4", filePath, thumbnailPath }] };
    },
    async updateItemStar(id: string, star: unknown) {
      stars.push([id, star]);
      return { id, star };
    },
  };
  return { eagleClient, libraryPath, stars };
}

tlsTest("through a TLS frontend: sign-in, reads without Origin, writes by role, library limits, foreign Origin and wrong Host", async () => {
  const { eagleClient, libraryPath, stars } = await mediaFixture();
  let backendPort = 0;
  // The frontend says which device it saw; with the switch on, that address is used (design §4.7).
  const frontendPort = await startFrontend(() => backendPort, { forwardedFor: "203.0.113.7" });
  const externalOrigin = `https://viewer.emps-test.ts.net:${frontendPort}`;
  const entries: Array<Record<string, unknown>> = [];
  const { epochFile } = await epochStore(join(await settingsDir(), "settings.json"));
  const viewer = await startViewer({
    eagleClient,
    sessionEpochFile: epochFile,
    externalUrl: `${externalOrigin}/`,
    trustForwardedFor: true,
    sharedLibraries: [libraryPath],
    libraryUserRules: [{ path: libraryPath, users: ["admin", "editor", "viewer"] }],
    accessLog: { record: (entry: Record<string, unknown>) => entries.push(entry), touch() {} },
  });
  backendPort = viewer.status().port;
  const { jar, send } = await browser();

  assert.equal(await signedIn(send, externalOrigin), false);
  assert.equal((await send(`${externalOrigin}/api/folders`)).status, 401);

  // Sign-in: the cookie the jar keeps is the origin's own __Host- cookie.
  const login = await signIn(send, externalOrigin, "admin");
  const cookieName = externalSessionCookieName(externalOrigin);
  assert.match(cookieName, /^__Host-emps_[A-Za-z0-9_-]{12}$/);
  const setCookie = login.headers["set-cookie"] ?? [];
  assert.equal(setCookie.length, 1);
  assert.match(setCookie[0], new RegExp(`^${cookieName}=[^;]+; HttpOnly; SameSite=Lax; Path=/; Max-Age=\\d+; Secure$`));
  const [stored] = jar.getCookiesSync(externalOrigin);
  assert.equal(stored.key, cookieName);
  assert.equal(stored.secure, true);
  assert.equal(stored.httpOnly, true);
  assert.equal(stored.sameSite, "lax");
  assert.equal(stored.path, "/");
  assert.equal(stored.hostOnly, true);
  assert.equal(stored.domain, "viewer.emps-test.ts.net");

  // Reads without Origin: status, health, thumbnail, and a byte range.
  assert.equal(await signedIn(send, externalOrigin), true);
  const health = await send(`${externalOrigin}/api/health`);
  assert.equal(health.status, 200);
  const library = `?library=${encodeURIComponent(String((health.json().library as { id: string }).id))}`;
  const thumb = await send(`${externalOrigin}/api/items/ITEM1/thumb${library}`);
  assert.equal(thumb.status, 200);
  assert.equal(thumb.body.toString(), "thumb");
  const range = await send(`${externalOrigin}/file/ITEM1${library}`, { headers: { Range: "bytes=100-199" } });
  assert.equal(range.status, 206);
  assert.equal(range.headers["content-range"], "bytes 100-199/4096");
  assert.equal(range.body.length, 100);

  // Writes need the external origin exactly, then the role.
  const star = (client: typeof send, origin = externalOrigin) => client(`${externalOrigin}/api/items/ITEM1/star${library}`, { method: "POST", headers: { Origin: origin }, body: { star: 3 } });
  assert.equal((await star(send)).status, 200);
  for (const foreign of ["https://evil.example", `http://127.0.0.1:${backendPort}`, `http://viewer.emps-test.ts.net:${frontendPort}`, "https://viewer.emps-test.ts.net", `${externalOrigin}.`]) {
    const refused = await star(send, foreign);
    assert.equal(refused.status, 403, foreign);
    assert.deepEqual(refused.json(), { error: "Cross-origin writes are not allowed" });
  }
  assert.equal((await send(`${externalOrigin}/api/auth/logout`, { method: "POST", headers: { Origin: "https://evil.example" } })).status, 403);
  for (const [username, status] of [["editor", 200], ["viewer", 403]] as const) {
    const other = await browser();
    await signIn(other.send, externalOrigin, username);
    assert.equal((await star(other.send)).status, status, username);
  }
  assert.equal(stars.length, 2);

  // Design §4.11: the upload screen's Wi-Fi line is for pages that came through the Tailscale address only.
  const connected = await send(`${externalOrigin}/api/connect`, { method: "POST", headers: { Origin: externalOrigin }, body: {} });
  assert.equal(connected.status, 200);
  assert.equal(connected.json().viaTailscale, true);

  // Library limits: bob may sign in but not open this library.
  const bob = await browser();
  await signIn(bob.send, externalOrigin, "bob");
  const denied = await bob.send(`${externalOrigin}/api/connect`, { method: "POST", headers: { Origin: externalOrigin }, body: {} });
  assert.equal(denied.status, 403);
  assert.equal(denied.json().code, "LIBRARY_FORBIDDEN");

  // Another name through the same frontend, and the viewer's own port by that name: 421.
  for (const host of [`other.emps-test.ts.net:${frontendPort}`, "viewer.emps-test.ts.net", `viewer.emps-test.ts.net:${frontendPort + 1}`]) {
    const wrong = await send(`${externalOrigin}/api/auth/status`, { headers: { Host: host } });
    assert.equal(wrong.status, 421, host);
  }
  assert.equal((await direct(`http://127.0.0.1:${backendPort}/api/auth/status`, { headers: { Host: `viewer.emps-test.ts.net:${frontendPort}`, Via: "1.1 lan" } })).status, 200);

  // Activity: the device the frontend saw, not the frontend itself. A request refused with 421 has
  // no route, so it is the frontend's (design §4.7 reads the header on the external route only).
  const ips = (misdirected: boolean) => new Set(entries.filter((entry) => entry.type === "auth" && (entry.event === "misdirected") === misdirected).map((entry) => entry.ip));
  assert.deepEqual([...ips(false)], ["203.0.113.7"]);
  assert.deepEqual([...ips(true)], ["127.0.0.1"]);

  // Sign-out: the jar drops the cookie, and the old token is refused.
  const token = stored.value;
  const logout = await send(`${externalOrigin}/api/auth/logout`, { method: "POST", headers: { Origin: externalOrigin } });
  assert.equal(logout.status, 200);
  assert.match((logout.headers["set-cookie"] ?? [])[0], new RegExp(`^${cookieName}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure$`));
  assert.equal(jar.getCookiesSync(externalOrigin).length, 0);
  assert.equal(await signedIn(send, externalOrigin), false);
  const replay = await (await browser()).send(`${externalOrigin}/api/auth/status`, { headers: { Cookie: `${cookieName}=${token}` } });
  assert.equal(replay.json().authenticated, false);

  // On this computer's own address, no Wi-Fi line.
  const localOrigin = `http://127.0.0.1:${backendPort}`;
  const localCookie = `viewer_session_http=${await directSignIn(localOrigin)}`;
  const local = await direct(`${localOrigin}/api/connect`, { method: "POST", headers: { Origin: localOrigin, Cookie: localCookie }, body: {} });
  assert.equal(local.status, 200, local.body.toString());
  assert.equal(local.json().viaTailscale, undefined);
});

tlsTest("through a TLS frontend: the device the proxy saw is logged, locked out and blocked, whatever the browser sends", async () => {
  let backendPort = 0;
  let seen = "203.0.113.9";
  const frontendPort = await startFrontend(() => backendPort, { forwardedFor: () => seen });
  const externalOrigin = `https://viewer.emps-test.ts.net:${frontendPort}`;
  const entries: Array<Record<string, unknown>> = [];
  const { epochFile } = await epochStore(join(await settingsDir(), "settings.json"));
  const viewer = await startViewer({
    sessionEpochFile: epochFile,
    externalUrl: `${externalOrigin}/`,
    trustForwardedFor: true,
    accessLog: { record: (entry: Record<string, unknown>) => entries.push(entry), touch() {} },
  });
  backendPort = viewer.status().port;
  const { send } = await browser();
  // The browser claims to be another device; the proxy replaces the header.
  const spoof = { "X-Forwarded-For": "198.51.100.1" };
  const login = (password: string) => send(`${externalOrigin}/api/auth/login`, { method: "POST", headers: { Origin: externalOrigin, ...spoof }, body: { username: "admin", password } });
  assert.equal((await login("wrong")).status, 401);
  assert.deepEqual(entries.filter((entry) => entry.type === "auth").map((entry) => entry.ip), ["203.0.113.9"]);

  // The lockout is that device's: four more failures lock it, and another device signs in.
  for (let index = 0; index < 3; index += 1) assert.equal((await login("wrong")).status, 401);
  assert.equal((await login("wrong")).status, 429);
  seen = "203.0.113.10";
  assert.equal((await login(PASSWORD)).status, 200);

  // The block list: the spoofed address is nobody's, the address the proxy saw is refused at once.
  const status = async () => (await send(`${externalOrigin}/api/auth/status`, { headers: spoof })).status;
  seen = "203.0.113.9";
  viewer.setBlockedAddresses([{ address: "198.51.100.1" }]);
  assert.equal(await status(), 200);
  viewer.setBlockedAddresses([{ address: "203.0.113.9" }]);
  assert.equal(await status(), 403);
  seen = "203.0.113.10";
  assert.equal(await status(), 200);
  seen = "203.0.113.9";
  viewer.setBlockedAddresses([]);
  assert.equal(await status(), 200);
  assert.deepEqual(entries.filter((entry) => entry.event === "blocked").map((entry) => entry.ip), ["203.0.113.9"]);
});

tlsTest("through a TLS frontend: a standalone (read-only) server refuses writes for every role", async () => {
  const dir = await settingsDir();
  const libraryPath = join(dir, "Photos.library");
  const itemDir = join(libraryPath, "images", "A.info");
  await mkdir(itemDir, { recursive: true });
  await writeFile(join(libraryPath, "metadata.json"), JSON.stringify({ folders: [], smartFolders: [], tagsGroups: [], applicationVersion: "4.0.0" }));
  await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ A: 1, all: 1 }));
  await writeFile(join(itemDir, "metadata.json"), JSON.stringify({ id: "A", name: "sunset", ext: "jpg", tags: [], folders: [], modificationTime: 1 }));
  await writeFile(join(itemDir, "sunset.jpg"), "sunset");
  const { createFsBackend } = require(`${GENERATED}/fsBackend.cjs`);
  let backendPort = 0;
  const frontendPort = await startFrontend(() => backendPort);
  const externalOrigin = `https://viewer.emps-test.ts.net:${frontendPort}`;
  const { epochFile } = await epochStore(join(dir, "settings.json"));
  const viewer = await startViewer({ backends: [createFsBackend({ libraryPath, name: "Photos" })], externalUrl: externalOrigin, sessionEpochFile: epochFile });
  backendPort = viewer.status().port;
  const { send } = await browser();
  await signIn(send, externalOrigin, "admin");
  const health = (await send(`${externalOrigin}/api/health`)).json();
  const library = `?library=${encodeURIComponent(String((health.library as { id: string }).id))}`;
  const file = await send(`${externalOrigin}/file/A${library}`, { headers: { Range: "bytes=0-2" } });
  assert.equal(file.status, 206);
  assert.equal(file.body.toString(), "sun");
  const write = await send(`${externalOrigin}/api/items/A/star${library}`, { method: "POST", headers: { Origin: externalOrigin }, body: { star: 1 } });
  assert.equal(write.status, 403);
  assert.equal(write.json().code, "read_only");
  const status = (await send(`${externalOrigin}/api/auth/status`)).json();
  assert.deepEqual(status.permissions, { read: true, upload: false, writeMetadata: false, writeRating: false });
});

tlsTest("external sign-in fails closed without a file-backed epoch: no file, a missing file, a corrupt file", async () => {
  const dir = await settingsDir();
  const { epochFile } = await epochStore(join(dir, "settings.json"));
  let backendPort = 0;
  const frontendPort = await startFrontend(() => backendPort);
  const externalOrigin = `https://viewer.emps-test.ts.net:${frontendPort}`;
  const cookieName = externalSessionCookieName(externalOrigin);
  const refusedExternally = async (label: string) => {
    const { jar, send } = await browser();
    const login = await send(`${externalOrigin}/api/auth/login`, { method: "POST", headers: { Origin: externalOrigin }, body: { username: "admin", password: PASSWORD } });
    assert.equal(login.status, 503, label);
    assert.deepEqual(login.json(), { error: UNREADABLE }, label);
    assert.equal(login.headers["set-cookie"], undefined, label);
    assert.equal(jar.getCookiesSync(externalOrigin).length, 0, label);
  };

  // No epoch file given (a factory or store without one): external refuses, direct keeps its
  // fixed in-memory value.
  let viewer = await startViewer({ externalUrl: externalOrigin });
  backendPort = viewer.status().port;
  await refusedExternally("no file");
  const forged = forgeToken({ a: externalOrigin, e: Date.now() + 60_000, g: "unfiled", r: "admin", u: "admin", v: tokenPayload(await directSignIn(`http://127.0.0.1:${backendPort}`)).v });
  const external = await browser();
  assert.equal((await external.send(`${externalOrigin}/api/auth/status`, { headers: { Cookie: `${cookieName}=${forged}` } })).json().authenticated, false);
  await viewer.stop();

  // A file that is missing, then corrupt.
  viewer = await startViewer({ externalUrl: externalOrigin, sessionEpochFile: epochFile });
  backendPort = viewer.status().port;
  const good = await readFile(epochFile, "utf8");
  await rm(epochFile);
  viewer.refreshSessionEpoch();
  await refusedExternally("missing file");
  await writeFile(epochFile, "corrupt");
  viewer.refreshSessionEpoch();
  await refusedExternally("corrupt file");
  await writeFile(epochFile, good);
  viewer.refreshSessionEpoch();
  // With the file readable again, external sessions are signed under its value.
  const { jar, send } = await browser();
  await signIn(send, externalOrigin, "admin");
  const signed = tokenPayload(jar.getCookiesSync(externalOrigin)[0].value);
  assert.deepEqual([signed.a, signed.g], [externalOrigin, good]);
});

tlsTest("the running viewer's Endpoint stays until that viewer is replaced, whatever is saved meanwhile", async () => {
  const dir = await settingsDir();
  const filePath = join(dir, "settings.json");
  const port = await freePort();
  const a = "https://a.emps-test.ts.net";
  const b = "https://b.emps-test.ts.net";
  await writeSettings(filePath, { port, externalUrl: a });
  const manager = await pluginManager(filePath);
  assert.equal((await manager.start()).url, a);
  // Another window (the panel's store) saves B to the same file.
  const panelStore = createSettingsStore({ filePath });
  await panelStore.update(() => ({ externalUrl: b }), async () => null);
  const hostStatus = async (host: string) => (await direct(`http://127.0.0.1:${port}/api/auth/status`, { headers: { Host: host } })).status;
  const status = await manager.status();
  assert.equal(status.state, "running");
  assert.equal(status.settings.externalUrl, b, "the form shows what is saved");
  assert.equal(status.url, a, "the Endpoint shows what the running viewer serves");
  assert.equal(await hostStatus("a.emps-test.ts.net"), 200);
  assert.equal(await hostStatus("b.emps-test.ts.net"), 421);
  // Replaced: the new viewer serves B, and the Endpoint follows.
  const restarted = await manager.restart();
  assert.equal(restarted.url, b);
  assert.equal(await hostStatus("b.emps-test.ts.net"), 200);
  assert.equal(await hostStatus("a.emps-test.ts.net"), 421);
  // Stopped: nothing runs, so the Endpoint is the saved one.
  await panelStore.update(() => ({ externalUrl: a }), async () => null);
  assert.equal((await manager.stop()).url, a);
});

test("the external route: only a loopback peer, only the configured authority, with https's default port", () => {
  const route = (host: string, peer = "127.0.0.1", external: { host: string; port: number | null } | null = { host: "mac.tail1.ts.net", port: null }) => {
    const parsed = parseRequest({ rawHeaders: ["Host", host, "X-Forwarded-For", "100.64.0.2"], url: "/api/auth/status" }, "http");
    assert.ok(parsed.ok);
    return classifyRoute(parsed.request, { customDomain: "", external, listenerPort: 41532, peer });
  };
  assert.equal(route("mac.tail1.ts.net"), "external");
  assert.equal(route("MAC.tail1.ts.net."), "external");
  assert.equal(route("mac.tail1.ts.net:443"), "external");
  assert.equal(route("mac.tail1.ts.net:80"), null);
  assert.equal(route("mac.tail1.ts.net:41532"), null);
  assert.equal(route("mac.tail1.ts.net:8443"), null);
  assert.equal(route("mac.tail1.ts.net:8443", "127.0.0.1", { host: "mac.tail1.ts.net", port: 8443 }), "external");
  assert.equal(route("mac.tail1.ts.net", "127.0.0.1", { host: "mac.tail1.ts.net", port: 8443 }), null);
  assert.equal(route("mac.tail1.ts.net", "::1"), "external");
  assert.equal(route("mac.tail1.ts.net", "192.168.1.20"), null);
  assert.equal(route("other.tail1.ts.net"), null);
  // Remote mode off: the address is just a foreign Host.
  assert.equal(route("mac.tail1.ts.net", "127.0.0.1", null), null);
});

test("the Endpoint URL is the Tailscale address in remote mode, without the viewer's port", () => {
  assert.equal(buildAccessUrl({ externalUrl: "https://Mac.Tail1.ts.net./", host: "127.0.0.1", port: 41532 }), "https://mac.tail1.ts.net");
  assert.equal(buildAccessUrl({ externalUrl: "https://mac.tail1.ts.net:8443", host: "127.0.0.1", port: 41532 }), "https://mac.tail1.ts.net:8443");
  // An invalid address isn't remote mode (the start check refuses it): the direct URL stays.
  assert.equal(buildAccessUrl({ externalUrl: "http://mac.tail1.ts.net", host: "127.0.0.1", port: 41532 }), "http://localhost:41532");
  assert.equal(buildAccessUrl({ host: "127.0.0.1", port: 41532 }), "http://localhost:41532");
});

tlsTest("cookies: each route reads only its own cookie and accepts only its own tokens; restart keeps them", async () => {
  const dir = await settingsDir();
  const { epochFile } = await epochStore(join(dir, "settings.json"));
  let backendPort = 0;
  const frontendPort = await startFrontend(() => backendPort);
  const externalOrigin = `https://viewer.emps-test.ts.net:${frontendPort}`;
  let viewer = await startViewer({ externalUrl: externalOrigin, sessionEpochFile: epochFile });
  backendPort = viewer.status().port;
  const directOrigin = `http://127.0.0.1:${backendPort}`;
  const cookieName = externalSessionCookieName(externalOrigin);
  const { jar, send } = await browser();
  await signIn(send, externalOrigin, "admin");
  const externalToken = jar.getCookiesSync(externalOrigin)[0].value;
  const directToken = await directSignIn(directOrigin);

  // Both cookies present: each route uses its own.
  const both = `viewer_session_http=${directToken}; ${cookieName}=${externalToken}; viewer_session=${externalToken}`;
  assert.equal(await directSignedIn(directOrigin, both), true);
  assert.equal(await directSignedIn(directOrigin, `${cookieName}=${externalToken}`), false);
  assert.equal(await directSignedIn(directOrigin, `viewer_session=${directToken}`), false);
  const external = await browser();
  assert.equal((await external.send(`${externalOrigin}/api/auth/status`, { headers: { Cookie: both } })).json().authenticated, true);
  assert.equal((await external.send(`${externalOrigin}/api/auth/status`, { headers: { Cookie: `viewer_session_http=${directToken}` } })).json().authenticated, false);

  // A token moved to the other route's cookie name is refused: its audience is the other route.
  assert.equal(await directSignedIn(directOrigin, `viewer_session_http=${externalToken}`), false);
  assert.equal((await external.send(`${externalOrigin}/api/auth/status`, { headers: { Cookie: `${cookieName}=${directToken}` } })).json().authenticated, false);
  // Built-in HTTPS (until S7) is its own audience as well, on the same secret and epoch.
  const { cert, key } = await testCertificate();
  await writeFile(join(dir, "cert.pem"), cert);
  await writeFile(join(dir, "key.pem"), key);
  const https = await startViewer({ sessionEpochFile: epochFile, httpsEnabled: true, httpsCertPath: join(dir, "cert.pem"), httpsKeyPath: join(dir, "key.pem") });
  const httpsOrigin = `https://127.0.0.1:${https.status().port}`;
  const httpsLogin = await directHttps(`${httpsOrigin}/api/auth/login`, { method: "POST", headers: { Origin: httpsOrigin }, body: { username: "admin", password: PASSWORD } });
  assert.equal(httpsLogin.status, 200);
  const httpsToken = cookieValue(httpsLogin.headers["set-cookie"], "viewer_session");
  assert.equal(tokenPayload(httpsToken).a, "direct-https");
  const httpsStatus = async (cookie: string) => (await directHttps(`${httpsOrigin}/api/auth/status`, { headers: { Cookie: cookie } })).json().authenticated;
  assert.equal(await httpsStatus(`viewer_session=${httpsToken}`), true);
  assert.equal(await httpsStatus(`viewer_session=${directToken}`), false);
  assert.equal(await httpsStatus(`viewer_session=${externalToken}`), false);
  assert.equal(await httpsStatus(`viewer_session_http=${directToken}`), false);
  assert.equal(await directSignedIn(directOrigin, `viewer_session_http=${httpsToken}`), false);

  // Restart: a new viewer with the same secret and epoch keeps both sessions.
  await viewer.stop();
  viewer = await startViewer({ externalUrl: externalOrigin, sessionEpochFile: epochFile, port: backendPort });
  assert.equal(await signedIn(send, externalOrigin), true);
  assert.equal(await directSignedIn(directOrigin, `viewer_session_http=${directToken}`), true);
});

tlsTest("cookies: two servers on one host with different ports have their own names, sign-ins and sign-outs", async () => {
  const dir = await settingsDir();
  const { epochFile } = await epochStore(join(dir, "settings.json"));
  const ports = [0, 0];
  const frontends = [await startFrontend(() => ports[0]), await startFrontend(() => ports[1])];
  const origins = frontends.map((port) => `https://viewer.emps-test.ts.net:${port}`);
  for (const index of [0, 1]) {
    const viewer = await startViewer({ externalUrl: origins[index], sessionEpochFile: epochFile });
    ports[index] = viewer.status().port;
  }
  const names = origins.map((origin) => externalSessionCookieName(origin));
  assert.notEqual(names[0], names[1]);
  // One jar: cookies don't tell ports apart, so the browser sends both cookies to both servers.
  const { jar, send } = await browser();
  await signIn(send, origins[0], "admin");
  assert.equal(await signedIn(send, origins[0]), true);
  assert.equal(await signedIn(send, origins[1]), false);
  await signIn(send, origins[1], "editor");
  assert.deepEqual(jar.getCookiesSync(origins[0]).map((cookie) => cookie.key).sort(), [...names].sort());
  // Reload both.
  assert.deepEqual(((await send(`${origins[0]}/api/auth/status`)).json().user as { username: string }).username, "admin");
  assert.deepEqual(((await send(`${origins[1]}/api/auth/status`)).json().user as { username: string }).username, "editor");
  // Sign out of the first: the second stays signed in.
  assert.equal((await send(`${origins[0]}/api/auth/logout`, { method: "POST", headers: { Origin: origins[0] } })).status, 200);
  assert.equal(await signedIn(send, origins[0]), false);
  assert.equal(await signedIn(send, origins[1]), true);
  assert.deepEqual(jar.getCookiesSync(origins[1]).map((cookie) => cookie.key), [names[1]]);
});

// A token as the server signs it, from parts the test chooses (the secret is the test's own).
function forgeToken(payload: Record<string, unknown>) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${createHmac("sha256", SECRET).update(encoded).digest("base64url")}`;
}

function tokenPayload(token: string) {
  return JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString("utf8"));
}

tlsTest("tokens from before release N (no audience, no epoch) are refused on every route", async () => {
  const dir = await settingsDir();
  const { epochFile } = await epochStore(join(dir, "settings.json"));
  let backendPort = 0;
  const frontendPort = await startFrontend(() => backendPort);
  const externalOrigin = `https://viewer.emps-test.ts.net:${frontendPort}`;
  const viewer = await startViewer({ externalUrl: externalOrigin, sessionEpochFile: epochFile });
  backendPort = viewer.status().port;
  const directOrigin = `http://127.0.0.1:${backendPort}`;
  const current = tokenPayload(await directSignIn(directOrigin));
  assert.equal(current.a, "direct-http");
  assert.match(current.g, /^[A-Za-z0-9_-]{22}$/);
  const { a, g, ...legacy } = current;
  const cookieName = externalSessionCookieName(externalOrigin);
  const external = await browser();
  const externalStatus = async (token: string) => (await external.send(`${externalOrigin}/api/auth/status`, { headers: { Cookie: `${cookieName}=${token}` } })).json().authenticated;
  // The control: the same parts with a and g are accepted, so only their absence refuses.
  assert.equal(await directSignedIn(directOrigin, `viewer_session_http=${forgeToken(current)}`), true);
  assert.equal(await externalStatus(forgeToken({ ...current, a: externalOrigin })), true);
  for (const payload of [legacy, { ...legacy, a }, { ...legacy, g }, { ...legacy, a: externalOrigin }]) {
    assert.equal(await directSignedIn(directOrigin, `viewer_session_http=${forgeToken(payload)}`), false);
    assert.equal(await directSignedIn(directOrigin, `viewer_session=${forgeToken(payload)}`), false);
    assert.equal(await externalStatus(forgeToken(payload)), false);
  }
});

// The plugin manager on a real settings file, with the real viewer.
async function pluginManager(filePath: string) {
  const manager = createServerManager({
    accessLog: { load: async () => {}, record() {}, flush: async () => {}, filePath: `${filePath}.log` },
    lanAddressProvider: () => [],
    settingsStore: createSettingsStore({ filePath }),
  });
  cleanups.push(() => manager.stop());
  return manager;
}

async function revisionOf(manager: ReturnType<typeof createServerManager>) {
  return (await manager.status()).settingsRevision as string;
}

tlsTest("the settings path: A→B→A, clear→set, Sign out all devices; a restart keeps sessions", async () => {
  const dir = await settingsDir();
  const filePath = join(dir, "settings.json");
  const port = await freePort();
  const frontendPort = await startFrontend(() => port);
  const a = `https://a.emps-test.ts.net:${frontendPort}`;
  const b = `https://b.emps-test.ts.net:${frontendPort}`;
  await writeSettings(filePath, { port, externalUrl: a });
  const manager = await pluginManager(filePath);
  const started = await manager.start();
  assert.equal(started.state, "running");
  assert.equal(started.url, a);
  const save = async (input: Record<string, unknown>) => {
    const snapshot = await manager.saveSettings({ ...input, revision: await revisionOf(manager) });
    assert.equal(snapshot.state, "running", String(snapshot.lastError));
    return snapshot;
  };
  const first = await browser();
  await signIn(first.send, a, "admin");
  const directOrigin = `http://127.0.0.1:${port}`;
  const directToken = await directSignIn(directOrigin);

  // Restart: still valid.
  await manager.restart();
  assert.equal(await signedIn(first.send, a), true);

  // A → B → A: the old A cookie is refused (the epoch changed with each address).
  await save({ externalUrl: b });
  assert.equal((await first.send(`${a}/api/auth/status`)).status, 421);
  await save({ externalUrl: a });
  assert.equal(await signedIn(first.send, a), false);
  assert.equal(await directSignedIn(directOrigin, `viewer_session_http=${directToken}`), false);

  // Clear → set: refused again.
  const second = await browser();
  await signIn(second.send, a, "admin");
  await save({ externalUrl: "" });
  await save({ externalUrl: a });
  assert.equal(await signedIn(second.send, a), false);

  // Sign out all devices: every session of this settings file ends, on every route.
  const third = await browser();
  await signIn(third.send, a, "admin");
  const thirdDirect = await directSignIn(directOrigin);
  const epochBefore = await readFile(`${filePath}.epoch`, "utf8");
  await manager.signOutAllDevices();
  assert.notEqual(await readFile(`${filePath}.epoch`, "utf8"), epochBefore);
  assert.equal(await signedIn(third.send, a), false);
  assert.equal(await directSignedIn(directOrigin, `viewer_session_http=${thirdDirect}`), false);
  // A new sign-in works under the new epoch.
  await signIn(third.send, a, "admin");
  assert.equal(await signedIn(third.send, a), true);
});

function writerProcess(filePath: string) {
  const child = fork(WRITER, [resolve(`${GENERATED}/runtime.cjs`), filePath], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  cleanups.push(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  let next = 0;
  const ready = new Promise<void>((resolveReady) => child.once("message", () => resolveReady()));
  const pending = new Map<number, (body: Record<string, unknown>) => void>();
  const paused: Array<() => void> = [];
  child.on("message", (message: { id?: number; type?: string }) => {
    if (message.type === "paused") paused.shift()?.();
    else if (message.id !== undefined) pending.get(message.id)?.(message as Record<string, unknown>);
  });
  return {
    child,
    ready,
    request(message: Record<string, unknown>) {
      const id = (next += 1);
      return new Promise<Record<string, unknown>>((resolveReply) => {
        pending.set(id, resolveReply);
        child.send({ id, ...message });
      });
    },
    paused: () => new Promise<void>((resolvePause) => paused.push(resolvePause)),
  };
}

// The standalone server in its own process, started through its command-line arguments.
async function standaloneChild(argv: string[], panelAssets = "") {
  const child = fork(resolve("server/fixtures/standaloneProcess.cjs"), [resolve(`${GENERATED}/standalone.cjs`), panelAssets, ...argv], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  cleanups.push(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
    child.send({ type: "stop" });
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    await exited;
    clearTimeout(timer);
  });
  const ready = await new Promise<{ type: string; panelUrl?: string; error?: string }>((resolveReady) => child.once("message", resolveReady as never));
  assert.equal(ready.type, "ready", ready.error);
  return { child, panelUrl: ready.panelUrl || "" };
}

// How long after `since` the old token was first refused; fails past the 3 s the design allows.
async function refusedWithin(stillAccepted: () => Promise<boolean>, since: number, label: string) {
  for (;;) {
    const accepted = await stillAccepted();
    const elapsed = Date.now() - since;
    if (!accepted) {
      assert.ok(elapsed <= 3000, `${label}: refused only after ${elapsed} ms`);
      return elapsed;
    }
    assert.ok(elapsed <= 3000, `${label}: still accepted after ${elapsed} ms`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

tlsTest("epoch: a change saved in another process reaches a running viewer within 3 s, both ways", async () => {
  const dir = await settingsDir();
  const filePath = join(dir, "settings.json");
  const pluginPort = await freePort();
  const standalonePort = await freePort();
  await writeSettings(filePath, { port: pluginPort });
  const manager = await pluginManager(filePath);
  assert.equal((await manager.start()).state, "running");
  const pluginOrigin = `http://127.0.0.1:${pluginPort}`;
  const token = await directSignIn(pluginOrigin);

  // The panel in its own process, on the plugin's settings file (--settings), saves a new address
  // through its real settings form POST (the store's update under the lock).
  const assets = join(dir, "panel-assets");
  await mkdir(assets);
  await writeFile(join(assets, "index.html"), "<title>panel</title>");
  await writeFile(join(assets, "app.js"), "");
  const panel = await standaloneChild(["--panel", "--panel-port", "0", "--settings", filePath], assets);
  const panelUrl = new URL(panel.panelUrl);
  const authorization = { Authorization: `Bearer ${panelUrl.hash.slice(1)}` };
  const form = await (await globalThis.fetch(`${panelUrl.origin}/api/settings`, { headers: authorization })).json();
  const epochBefore = await readFile(`${filePath}.epoch`, "utf8");
  const posted = await globalThis.fetch(`${panelUrl.origin}/api/settings`, {
    method: "POST",
    headers: { ...authorization, Origin: panelUrl.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ revision: form.revision, settings: { externalUrl: "https://panel.emps-test.ts.net" } }),
  });
  const savedAt = Date.now();
  assert.equal(posted.status, 200, await posted.clone().text());
  assert.notEqual(await readFile(`${filePath}.epoch`, "utf8"), epochBefore);
  await refusedWithin(() => directSignedIn(pluginOrigin, `viewer_session_http=${token}`), savedAt, "the plugin's viewer");

  // The reverse: the plugin saves, and a standalone viewer in its own process on the same settings
  // file refuses.
  const library = join(dir, "Photos.library");
  await mkdir(join(library, "images"), { recursive: true });
  await writeFile(join(library, "metadata.json"), JSON.stringify({ folders: [], smartFolders: [], tagsGroups: [], applicationVersion: "4.0.0" }));
  await writeFile(join(library, "mtime.json"), JSON.stringify({ all: 0 }));
  await standaloneChild(["--settings", filePath, "--library", library, "--port", String(standalonePort), "--access-log", join(dir, "standalone.jsonl")]);
  const standaloneOrigin = `http://127.0.0.1:${standalonePort}`;
  const standaloneToken = await directSignIn(standaloneOrigin);
  assert.equal(await directSignedIn(standaloneOrigin, `viewer_session_http=${standaloneToken}`), true);
  const saved = await manager.saveSettings({ externalUrl: "", revision: await revisionOf(manager) });
  const pluginSavedAt = Date.now();
  assert.equal(saved.state, "running");
  await refusedWithin(() => directSignedIn(standaloneOrigin, `viewer_session_http=${standaloneToken}`), pluginSavedAt, "the standalone viewer");
  // Two 3 s windows, two child processes and their setup: more than Vitest's default 5 s. Each
  // direction still fails on its own past 3 s (refusedWithin).
}, 30_000);

tlsTest("epoch: unreadable or corrupt refuses every token and every sign-in; a valid value is read again", async () => {
  const dir = await settingsDir();
  const { epochFile } = await epochStore(join(dir, "settings.json"));
  let backendPort = 0;
  const frontendPort = await startFrontend(() => backendPort);
  const externalOrigin = `https://viewer.emps-test.ts.net:${frontendPort}`;
  const viewer = await startViewer({ externalUrl: externalOrigin, sessionEpochFile: epochFile });
  backendPort = viewer.status().port;
  const directOrigin = `http://127.0.0.1:${backendPort}`;
  const { send } = await browser();
  await signIn(send, externalOrigin, "admin");
  const directToken = await directSignIn(directOrigin);
  const good = await readFile(epochFile, "utf8");
  const states: Array<[string, () => Promise<void>]> = [
    ["corrupt", () => writeFile(epochFile, "not an epoch")],
    ["too long", () => writeFile(epochFile, `${good}A`)],
    ["empty", () => writeFile(epochFile, "")],
    ["a folder", async () => {
      await rm(epochFile);
      await mkdir(epochFile);
    }],
  ];
  for (const [label, damage] of states) {
    await damage();
    viewer.refreshSessionEpoch();
    assert.equal(await signedIn(send, externalOrigin), false, label);
    assert.equal(await directSignedIn(directOrigin, `viewer_session_http=${directToken}`), false, label);
    const refused = await direct(`${directOrigin}/api/auth/login`, { method: "POST", headers: { Origin: directOrigin }, body: { username: "admin", password: PASSWORD } });
    assert.equal(refused.status, 503, label);
    assert.deepEqual(refused.json(), { error: UNREADABLE });
    assert.equal(refused.headers["set-cookie"], undefined);
    // Nothing was created in the request path.
    if (label === "a folder") assert.ok((await stat(epochFile)).isDirectory());
    await rm(epochFile, { recursive: true, force: true });
    await writeFile(epochFile, good);
    viewer.refreshSessionEpoch();
    assert.equal(await signedIn(send, externalOrigin), true, label);
  }
});

tlsTest("epoch: missing while several viewers run refuses everything until a new value; old tokens never return", async () => {
  const dir = await settingsDir();
  const filePath = join(dir, "settings.json");
  const { store, epochFile } = await epochStore(filePath);
  const viewers: Array<Awaited<ReturnType<typeof startViewer>>> = [];
  for (let index = 0; index < 3; index += 1) viewers.push(await startViewer({ sessionEpochFile: epochFile }));
  const origins = viewers.map((viewer) => `http://127.0.0.1:${viewer.status().port}`);
  const refreshAll = () => viewers.forEach((viewer) => viewer.refreshSessionEpoch());
  // The first viewer signs in and checks a session under each of three epochs in turn: each is
  // accepted under its own value and refused under the next. The others check each one too.
  const tokens: string[] = [];
  const values: string[] = [];
  for (let generation = 0; generation < 3; generation += 1) {
    if (generation) {
      await store.rotateEpoch();
      refreshAll();
    }
    values.push(await readFile(epochFile, "utf8"));
    const token = await directSignIn(origins[0]);
    assert.equal(tokenPayload(token).g, values[generation]);
    for (const origin of origins) {
      assert.equal(await directSignedIn(origin, `viewer_session_http=${token}`), true, `generation ${generation}`);
      for (const earlier of tokens) assert.equal(await directSignedIn(origin, `viewer_session_http=${earlier}`), false);
    }
    tokens.push(token);
  }
  assert.equal(new Set(values).size, 3);
  const current = tokens.pop()!;

  await rm(epochFile);
  refreshAll();
  for (const origin of origins) {
    assert.equal(await directSignedIn(origin, `viewer_session_http=${current}`), false);
    const login = await direct(`${origin}/api/auth/login`, { method: "POST", headers: { Origin: origin }, body: { username: "admin", password: PASSWORD } });
    assert.equal(login.status, 503);
  }
  // Still missing: a viewer never creates it.
  await assert.rejects(stat(epochFile), { code: "ENOENT" });

  // The next server start (or settings write) creates a new value; everyone signs in again.
  await store.ensureEpoch();
  refreshAll();
  for (const origin of origins) {
    // Every earlier session, from each of the three values the first viewer saw, stays refused.
    for (const token of [...tokens, current]) assert.equal(await directSignedIn(origin, `viewer_session_http=${token}`), false);
    const fresh = await directSignIn(origin);
    for (const other of origins) assert.equal(await directSignedIn(other, `viewer_session_http=${fresh}`), true);
  }
});

tlsTest("epoch: per settings file; an older version's save keeps it; restoring an old .epoch brings its tokens back", async () => {
  const dir = await settingsDir();
  const first = await epochStore(join(dir, "plugin.json"));
  const second = await epochStore(join(dir, "panel.json"));
  assert.notEqual(await readFile(first.epochFile, "utf8"), await readFile(second.epochFile, "utf8"));
  const firstViewer = await startViewer({ sessionEpochFile: first.epochFile });
  const secondViewer = await startViewer({ sessionEpochFile: second.epochFile });
  const firstOrigin = `http://127.0.0.1:${firstViewer.status().port}`;
  const secondOrigin = `http://127.0.0.1:${secondViewer.status().port}`;
  const firstToken = await directSignIn(firstOrigin);
  const secondToken = await directSignIn(secondOrigin);

  // Sign out all on one settings file leaves the other's sessions.
  const saved = await readFile(first.epochFile, "utf8");
  await first.store.rotateEpoch();
  firstViewer.refreshSessionEpoch();
  secondViewer.refreshSessionEpoch();
  assert.equal(await directSignedIn(firstOrigin, `viewer_session_http=${firstToken}`), false);
  assert.equal(await directSignedIn(secondOrigin, `viewer_session_http=${secondToken}`), true);

  // Restoring the old .epoch from a backup brings its tokens back (the guide says: Sign out all).
  await writeFile(first.epochFile, saved);
  firstViewer.refreshSessionEpoch();
  assert.equal(await directSignedIn(firstOrigin, `viewer_session_http=${firstToken}`), true);

  // An older version rewrites settings.json without the lock and drops keys it doesn't know,
  // externalUrl included: the epoch file is untouched, and sessions stay.
  const settingsPath = join(dir, "panel.json");
  await writeSettings(settingsPath, { externalUrl: "https://viewer.emps-test.ts.net" });
  const epochBefore = await readFile(second.epochFile, "utf8");
  const { externalUrl: _dropped, ...older } = JSON.parse(await readFile(settingsPath, "utf8"));
  await writeFile(settingsPath, JSON.stringify(older));
  secondViewer.refreshSessionEpoch();
  assert.equal(await readFile(second.epochFile, "utf8"), epochBefore);
  assert.equal(await directSignedIn(secondOrigin, `viewer_session_http=${secondToken}`), true);
  // And the next save through the store reads that file as it is, without a new epoch.
  await second.store.save({ sessionDurationDays: 3 });
  assert.equal(await readFile(second.epochFile, "utf8"), epochBefore);
});

test("epoch: every write is a value never seen before, including after a writer paused or killed under the lock", async () => {
  const dir = await settingsDir();
  const filePath = join(dir, "settings.json");
  const port = await freePort();
  const { store, epochFile } = await epochStore(filePath, { port });
  const seen = new Set<string>([await readFile(epochFile, "utf8")]);
  const note = async () => {
    const value = await readFile(epochFile, "utf8");
    assert.match(value, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(seen.has(value), false, "an epoch value came back");
    seen.add(value);
  };
  for (let round = 0; round < 3; round += 1) {
    await store.save({ externalUrl: round % 2 ? "" : "https://a.emps-test.ts.net" });
    await note();
    await store.rotateEpoch();
    await note();
  }
  await rm(epochFile);
  await store.ensureEpoch();
  await note();
  if (process.platform === "linux") return;

  // The last completed save: what the application must load after a restart.
  let completed: { externalUrl: string; sessionDurationDays: number } = await store.save({ sessionDurationDays: 2 });
  // Restart through the plugin manager on this settings file: it loads the last completed general
  // settings, signs sessions under the epoch on disk, and a second restart keeps both.
  const restartThroughPlugin = async (label: string) => {
    const epoch = await readFile(epochFile, "utf8");
    const manager = await pluginManager(filePath);
    for (const run of ["start", "restart"] as const) {
      const snapshot = await manager[run]();
      assert.equal(snapshot.state, "running", `${label} ${run}: ${snapshot.lastError}`);
      assert.deepEqual([snapshot.settings.externalUrl, snapshot.settings.sessionDurationDays], [completed.externalUrl, completed.sessionDurationDays], `${label} ${run}`);
      assert.equal(await readFile(epochFile, "utf8"), epoch, `${label} ${run}: the epoch changed`);
    }
    const origin = `http://127.0.0.1:${port}`;
    const token = await directSignIn(origin);
    assert.equal(tokenPayload(token).g, epoch, label);
    await manager.restart();
    assert.equal(await directSignedIn(origin, `viewer_session_http=${token}`), true, `${label}: a session ended on restart`);
    await manager.stop();
  };

  // A writer paused before and after its rename while changing the address, then continued; the
  // other side then saves again. Each is followed by a restart.
  for (const stage of ["before-rename", "after-rename"]) {
    const holder = writerProcess(filePath);
    await holder.ready;
    const paused = holder.paused();
    const held = holder.request({ type: "save", pause: stage, input: { externalUrl: `https://${stage}.emps-test.ts.net`, sessionDurationDays: 4 } });
    await paused;
    // The epoch is written before the settings file, so it is new already.
    await note();
    holder.child.send({ type: "continue" });
    const reply = await held;
    assert.equal(reply.ok, true);
    completed = reply.settings as typeof completed;
    assert.deepEqual([completed.externalUrl, completed.sessionDurationDays], [`https://${stage}.emps-test.ts.net`, 4]);
    await restartThroughPlugin(`paused ${stage}`);
    completed = await store.save({ externalUrl: "", sessionDurationDays: 3 });
    await note();
    await restartThroughPlugin(`saved after paused ${stage}`);
  }
  // A writer killed while paused: what survives is the last completed save and the epoch written
  // under the lock; the next save still gets a fresh value.
  for (const stage of ["before-rename", "after-rename"]) {
    const holder = writerProcess(filePath);
    await holder.ready;
    const paused = holder.paused();
    const input = { externalUrl: "https://killed.emps-test.ts.net", sessionDurationDays: 6 };
    void holder.request({ type: "save", pause: stage, input });
    await paused;
    await note();
    holder.child.kill("SIGKILL");
    await new Promise((resolveExit) => holder.child.once("exit", resolveExit));
    // Before the rename the file still holds the previous save; after it, the killed writer's.
    if (stage === "after-rename") completed = input;
    await restartThroughPlugin(`killed ${stage}`);
    completed = await store.save({ externalUrl: `https://next-${stage}.emps-test.ts.net`, sessionDurationDays: 5 });
    await note();
  }
});

tlsTest("standalone.json: an address round trip by hand reuses the old sessions (no epoch change)", async () => {
  const dir = await settingsDir();
  const settingsPath = join(dir, "settings.json");
  const configPath = join(dir, "standalone.json");
  const library = join(dir, "Photos.library");
  await mkdir(join(library, "images"), { recursive: true });
  await writeFile(join(library, "metadata.json"), JSON.stringify({ folders: [], smartFolders: [], tagsGroups: [], applicationVersion: "4.0.0" }));
  await writeFile(join(library, "mtime.json"), JSON.stringify({ all: 0 }));
  await writeSettings(settingsPath);
  const port = await freePort();
  const frontendPort = await startFrontend(() => port);
  const a = `https://a.emps-test.ts.net:${frontendPort}`;
  const b = `https://b.emps-test.ts.net:${frontendPort}`;
  const run = async (externalUrl: string) => {
    await writeFile(configPath, JSON.stringify({ servers: [{ libraries: [library], port, externalUrl }] }));
    const running = await runStandalone(["--settings", settingsPath, "--config", configPath, "--access-log", join(dir, "log.jsonl")], { log: () => {}, lanAddresses: [] });
    return running;
  };
  let running = await run(a);
  const epoch = await readFile(`${settingsPath}.epoch`, "utf8");
  const { send } = await browser();
  await signIn(send, a, "admin");
  await running.stop();
  running = await run(b);
  assert.equal((await send(`${a}/api/auth/status`)).status, 421);
  await running.stop();
  running = await run(a);
  cleanups.push(() => running.stop());
  // Documented: edits of standalone.json don't change the epoch; Sign out all devices ends them.
  assert.equal(await signedIn(send, a), true);
  assert.equal(await readFile(`${settingsPath}.epoch`, "utf8"), epoch);
});

test("CLI: a server with a Tailscale address prints its command with --set-path=/, no --bg, and the keep-open text", async () => {
  const dir = await settingsDir();
  const settingsPath = join(dir, "settings.json");
  const configPath = join(dir, "standalone.json");
  const library = join(dir, "Photos.library");
  await mkdir(join(library, "images"), { recursive: true });
  await writeFile(join(library, "metadata.json"), JSON.stringify({ folders: [], smartFolders: [], tagsGroups: [], applicationVersion: "4.0.0" }));
  await writeFile(join(library, "mtime.json"), JSON.stringify({ all: 0 }));
  await writeSettings(settingsPath);
  const port = await freePort();
  await writeFile(configPath, JSON.stringify({ servers: [{ libraries: [library], port, externalUrl: "https://studio-mac.emps-test.ts.net:8443" }] }));
  const lines: string[] = [];
  const running = await runStandalone(["--settings", settingsPath, "--config", configPath, "--access-log", join(dir, "log.jsonl")], { log: (line: string) => lines.push(line), lanAddresses: [] });
  cleanups.push(() => running.stop());
  const text = lines.join("\n");
  assert.ok(text.includes(`    tailscale serve --https=8443 --set-path=/ http://127.0.0.1:${port}\n`), text);
  assert.match(text, /keep the window open while devices connect/);
  assert.match(text, /Control-C/);
  assert.doesNotMatch(text, /--bg/);
});

test("the panel writes the address to its own settings file and that file's epoch; standalone.json untouched", async () => {
  const dir = await settingsDir();
  const stateDir = join(dir, "panel-state");
  await mkdir(stateDir);
  const settingsPath = join(stateDir, "settings.json");
  await writeSettings(settingsPath, { autoStart: false });
  await writeFile(join(stateDir, "index.html"), "<title>panel</title>");
  await writeFile(join(stateDir, "app.js"), "");
  // --panel takes no --config: a standalone.json beside the panel's state is never read or written.
  const configPath = join(stateDir, "standalone.json");
  const configText = JSON.stringify({ servers: [{ libraries: [join(dir, "None.library")], port: 41990 }] });
  await writeFile(configPath, configText);
  const pluginSettings = join(dir, "plugin-settings.json");
  await epochStore(pluginSettings);
  const pluginEpoch = await readFile(`${pluginSettings}.epoch`, "utf8");
  // The command-line entry: --panel-state-dir names the panel's folder (design §4.4).
  const running = await runStandalone(["--panel", "--panel-port", "0", "--panel-state-dir", stateDir], { log: () => {}, panelAssets: stateDir });
  cleanups.push(() => running.stop());
  const url = new URL(running.panelUrl);
  const authorization = { Authorization: `Bearer ${url.hash.slice(1)}` };
  const form = await (await globalThis.fetch(`${url.origin}/api/settings`, { headers: authorization })).json();
  // The store creates the epoch with the first write if there is none yet.
  const epochBefore = await readFile(`${settingsPath}.epoch`, "utf8").catch(() => "");
  const saved = await globalThis.fetch(`${url.origin}/api/settings`, {
    method: "POST",
    headers: { ...authorization, Origin: url.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ revision: form.revision, settings: { externalUrl: "https://panel.emps-test.ts.net" } }),
  });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).externalUrl, "https://panel.emps-test.ts.net");
  const epochAfter = await readFile(`${settingsPath}.epoch`, "utf8");
  assert.match(epochAfter, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(epochAfter, epochBefore);
  assert.equal(await readFile(configPath, "utf8"), configText);
  await assert.rejects(stat(`${configPath}.epoch`), { code: "ENOENT" });
  assert.equal(await readFile(`${pluginSettings}.epoch`, "utf8"), pluginEpoch);
});
