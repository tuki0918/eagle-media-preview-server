import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { createViewerServer } from "./viewerServer.js";

// Request parsing and routing (design §4.2, step S1): what reaches a handler, and what is refused
// before the block list, sign-in or any handler. Raw sockets are used because fetch and
// http.request can't send most of these requests.

const require = createRequire(import.meta.url);
const { applyHeaderLimits, classifyRoute, parseRequest } = require("../dist/.generated/plugin-service/requestRoute.cjs");
const { startStandalonePanel } = require("../dist/.generated/plugin-service/standalonePanel.cjs");
const { createLogCooldown } = require("../dist/.generated/plugin-service/viewerServer.cjs");

const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDCTCCAfGgAwIBAgIUUHUI19IWC5rws+d99s190uGba4owDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MDYxNjIyMjcwMVoXDTI2MDYx
NzIyMjcwMVowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAziaVUBHqOe5NcmSG4mnsffKo64ODe9ZoB8l96Al/yld0
tcJoKHTRgwLL67fK+f9LOS3A1Ed7Ur30Jn2j6qdbunvEn33iOD5/ym5Z4m27qTZa
o7BvwE15zIWG0TrRmyX9VkKCxFI+hNPBDzoxWgXL9W9Wct1J6zj8w66w3kVGCwbb
BDJCvQhlCHtr37y0tXrmq/BS+zDKjnrYu74EiIdzLS3vSuIsNRIof7lrAQx/ge3E
QLhNO/uN8rVzQi8kwOqo1IFVr1VaoLEwHBKouWOpSW18p4G6hN5FiReLxefjIQ7E
WbUhMP8+X1jrhJGOiXJxXlEHwRVojOU67sdGg5ts6wIDAQABo1MwUTAdBgNVHQ4E
FgQU1B2TXxhFVbcMuptpEIRezDgKTYEwHwYDVR0jBBgwFoAU1B2TXxhFVbcMuptp
EIRezDgKTYEwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAkcAv
bGai4a9TUY22UBP2OlGiaxHB2OfwU9JYBpbCDLu4kIfzJo3y/ZQUJG94wOhfmCXm
v4kL3f+nhUhZSqQQ2pX5hIBQEnX2slldF2SWEZHzV0zAYzXvJQI6ZVDeoshaenKw
LBo//8P4Ib6P3ZyilhUNGz/z8uP8WtqquSqbybr9qg0zlvhWD08r3LGy6fHXQx16
KOq1XqeW4djw1ChED9pPvHC6gl62XZdZnGdpDFukl1GatYeVuavj/pfTWbD+gxZt
BVFj1qe8tN05Zn00p5TLDj6hT10yHkgqpEwE5yX/oAGWgNQYO6S4ztyb+DRygBNX
YDTPEW/jxGS1PV3FtQ==
-----END CERTIFICATE-----
`;

const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDOJpVQEeo57k1y
ZIbiaex98qjrg4N71mgHyX3oCX/KV3S1wmgodNGDAsvrt8r5/0s5LcDUR3tSvfQm
faPqp1u6e8SffeI4Pn/KblnibbupNlqjsG/ATXnMhYbROtGbJf1WQoLEUj6E08EP
OjFaBcv1b1Zy3UnrOPzDrrDeRUYLBtsEMkK9CGUIe2vfvLS1euar8FL7MMqOeti7
vgSIh3MtLe9K4iw1Eih/uWsBDH+B7cRAuE07+43ytXNCLyTA6qjUgVWvVVqgsTAc
Eqi5Y6lJbXyngbqE3kWJF4vF5+MhDsRZtSEw/z5fWOuEkY6JcnFeUQfBFWiM5Tru
x0aDm2zrAgMBAAECggEAHnozzu+nGkNx7byQ+H5CeWhbst3xnWhYXvZaB+kHnImL
dqe0MG783oqWTVYRyx4EKALspDWhNN1icCJZDoMJm6taqV26CSisSehAn6oreVvQ
0KxwCRUrMaJ4CQzSGkbmik8w+AdUuNx5iV/IFhAPVEzOkhLHL+Bv9hooiePh9BUe
YA8u+IFV1wP/l2Amhq+WKerjkiBJR5b/f/kY1FVuozT5XuQZkvOkNAgeGETeihMo
z5ptBBOvV99BIuQNdar7drx//PB5VBvBf+Mblo/2uUQAFp9MqSgf3nH6prFKCgho
6GSu2TNBSzmJgqfhZ5Xt9aHsf/kAhmNObeYTATwH4QKBgQDxPl6WXh5WcbSc96Rq
lfnjLNbvP1T6pKgnAtkh7gkzo4jA4Poms0KMulE1zJ/wM4mPoZwaK23M30RrMhCw
D+8WSd/PiS6rY7WsMNTE5lLeVJgoCtrPhKR2Ydnf+WazJvJ6g+sFCSym7OzbRkYi
lVbvZ24V6T+Z8t4+1mfgByvk2wKBgQDawrG/Pnyb75WRi6bxZzxmgwIZYfnKQyyG
k4tfpWX+au1S4RUO6W5mHgRbWPdbrf4/RpdVsLQiREeMlyfF/5NcmIeckcft3mP4
gD6C8dvWDCUCUXjUveL12JZkhZBcTdsAfl7v5vsiyEwS4WKyl8f5ZvGvPJgm604Q
YbS+ufiNMQKBgEJ7qruL0paGHX1IrhIFpOkbeVxTusqcSA8ANPCp1fVaMxzco3O4
4TVBP5IxAz7CJT3lDs0TfN4CBav5DypGKeCdmUVri+YFw5JhnrFovBuzen9Ghoi8
CErrqoyUAd6LdDWZV1J69chG8Pt5AWkUePHfMjJtpm55xQ/SLKxLragTAoGANar6
DF76Fw9p9DD8ndCj4spVI4ED1Pkx3TopQSfEo+v7mQ+bKPNfoDHRA9AJrzY6X6+j
xOP67UUvAHC80zhmIJtS+bhSAitC/14G9/z538NO+QifyiFjosil7LdPuTVoevCF
vfk+t0PIVgFxQzs1VhxJQqJs+W9U0XQG8ZuSPKECgYEAn1Tp2jfGYNP3PMIga+x4
Fs7kGfPpF5Hzr7BSX0JyO+yPBx0fa5Wrsucxp2FkDLJ6LwTRdvkY5bM+VT51nlFo
bu1QSNvgUss8oktuc64gskM0g+S1jmDwxsuSHLzdNKNilVy3qqUxpDzR7L8xgndH
j9au/Rn/iKVsbCyRku14oFc=
-----END PRIVATE KEY-----
`;

type Viewer = ReturnType<typeof createViewerServer>;
type Scheme = "http" | "https";
interface RawResponse { status: number; statuses: number[]; text: string }

const PASSWORD_LOGIN = JSON.stringify({ username: "eagle", password: "secret" });

// One request on its own connection. `lines` are header lines without CRLF; Connection: close is
// added so the server ends the response with the connection.
function rawRequest(address: { host: string; port: number; scheme?: Scheme }, requestLine: string, lines: string[], body = ""): Promise<RawResponse> {
  const head = [requestLine, ...lines, "Connection: close", ...(body ? [`Content-Length: ${Buffer.byteLength(body)}`, "Content-Type: application/json"] : [])].join("\r\n");
  return new Promise((resolve, reject) => {
    const socket = address.scheme === "https"
      ? tlsConnect({ host: address.host, port: address.port, rejectUnauthorized: false, servername: "localhost" })
      : netConnect({ host: address.host, port: address.port });
    const chunks: Buffer[] = [];
    // Not end(): the panel drops a streamed answer once the client has half-closed.
    socket.once(address.scheme === "https" ? "secureConnect" : "connect", () => socket.write(`${head}\r\n\r\n${body}`, "latin1"));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("error", reject);
    socket.once("close", () => {
      const text = Buffer.concat(chunks).toString("latin1");
      // Every status line, so an interim 100 Continue before the final answer shows.
      const statuses = [...text.matchAll(/HTTP\/1\.[01] (\d{3}) /g)].map((match) => Number(match[1]));
      resolve({ status: statuses[0] ?? 0, statuses, text });
    });
  });
}

function fillerLines(count: number) {
  return Array.from({ length: count }, (_, index) => `X-Filler-${index}: ${index}`);
}

// As short as a header line gets, so many of them stay far below the 16 KiB byte limit.
function shortLines(count: number) {
  return Array.from({ length: count }, () => "a: 1");
}

function headBytes(requestLine: string, lines: string[]) {
  return Buffer.byteLength(`${[requestLine, ...lines, "Connection: close"].join("\r\n")}\r\n\r\n`);
}

async function withPanel(run: (port: number) => Promise<void>) {
  const assets = await mkdtemp(join(tmpdir(), "emps-routing-panel-"));
  await writeFile(join(assets, "index.html"), "<title>Panel</title>");
  await writeFile(join(assets, "app.js"), "");
  const panel = await startStandalonePanel({}, { assets, port: 0 });
  try {
    await run(panel.port);
  } finally {
    await panel.stop();
  }
}

async function tlsFixture() {
  const root = await mkdtemp(join(tmpdir(), "emps-routing-tls-"));
  const certPath = join(root, "cert.pem");
  const keyPath = join(root, "key.pem");
  await writeFile(certPath, TEST_TLS_CERT, "utf8");
  await writeFile(keyPath, TEST_TLS_KEY, "utf8");
  return { httpsEnabled: true, httpsCertPath: certPath, httpsKeyPath: keyPath };
}

function lanAddress() {
  return Object.values(networkInterfaces()).flat().find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address || "";
}

async function withViewer(options: Record<string, unknown>, run: (viewer: Viewer, port: number) => Promise<void>) {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() { return { version: "1.0.0" }; },
      async libraryInfo() { return { path: "/tmp/A.library", name: "A" }; },
    },
    ...options,
  });
  await viewer.start();
  try {
    await run(viewer, viewer.status().port);
  } finally {
    await viewer.stop();
  }
}

// Ports 80 and 443 need privileges on some systems: those cases are skipped there and covered by
// the classifier cases below.
async function startOnFixedPort(viewer: Viewer) {
  try {
    await viewer.start();
    return true;
  } catch (error) {
    if (["EACCES", "EADDRINUSE", "EPERM"].includes((error as NodeJS.ErrnoException).code || "")) return false;
    throw error;
  }
}

const local = (port: number) => ({ host: "127.0.0.1", port });

test("a request with no Host line, or with more than one, is refused before routing", async () => {
  await withViewer({}, async (_viewer, port) => {
    const get = "GET /api/auth/status HTTP/1.1";
    for (const lines of [
      [`Host: 127.0.0.1:${port}`, `Host: 127.0.0.1:${port}`],
      [`Host: 127.0.0.1:${port}`, `Host: evil.example:${port}`],
      [`Host: 127.0.0.1:${port}`, `host: 127.0.0.1:${port}`],
      [`HOST: 127.0.0.1:${port}`, `Host: evil.example`],
    ]) {
      assert.equal((await rawRequest(local(port), get, lines)).status, 400, lines.join(" | "));
    }
    assert.equal((await rawRequest(local(port), "GET /api/auth/status HTTP/1.0", [])).status, 400);
    assert.equal((await rawRequest(local(port), get, [])).status, 400);
    assert.equal((await rawRequest(local(port), get, [`Host: 127.0.0.1:${port}`])).status, 200);
  });
});

test("Host must be a hostname, an IPv4 address or a bracketed IPv6 address with a valid port", async () => {
  await withViewer({}, async (_viewer, port) => {
    const get = (host: string) => rawRequest(local(port), "GET /api/auth/status HTTP/1.1", [`Host: ${host}`]);
    for (const host of [
      `127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `localhost.:${port}`, `[::1]:${port}`, `[0:0:0:0:0:0:0:1]:${port}`,
    ]) {
      assert.equal((await get(host)).status, 200, host);
    }
    for (const host of [
      `127.0.0.1:0${port}`, "127.0.0.1:0", "127.0.0.1:65536", "127.0.0.1:", "127.0.0.1:abc", `127.0.0.1:+${port}`,
      `127.0.0.01:${port}`, `127.1:${port}`, `0x7f.0.0.1:${port}`, `127.0.0.1.:${port}`, `256.0.0.1:${port}`,
      `[::1:${port}`, `::1:${port}`, `[fe80::1%en0]:${port}`, `[::1]x:${port}`,
      `localhost/evil:${port}`, `user@localhost:${port}`, `local_host:${port}`, `-localhost:${port}`, `local..host:${port}`,
      `${"a".repeat(64)}.example:${port}`, `localhost:${port}:1`,
      // Hosts a browser reads as IPv4 numbers (WHATWG "ends in a number").
      `0x7f000001:${port}`, `localhost.0x1:${port}`, `localhost.0x:${port}`, `localhost.0X1:${port}`, `localhost.1:${port}`,
    ]) {
      assert.equal((await get(host)).status, 400, host);
    }
  });
});

test("only an origin-form target is routed", async () => {
  await withViewer({}, async (_viewer, port) => {
    const host = `Host: 127.0.0.1:${port}`;
    for (const target of ["//evil.example/api/auth/status", "/\\evil.example/api/auth/status", "/api/auth/status#f", "/api/auth/\x01status", "http://evil.example/api/auth/status", `http://127.0.0.1:${port}/api/auth/status`, "*"]) {
      const response = await rawRequest(local(port), `GET ${target} HTTP/1.1`, [host]);
      assert.equal(response.status, 400, JSON.stringify(target));
    }
    assert.equal((await rawRequest(local(port), "GET /api/auth/status?q=1&b=%2F HTTP/1.1", [host])).status, 200);
    const items = await rawRequest(local(port), "GET /api/items?q=1 HTTP/1.1", [host]);
    // Routed to the items handler, which asks for the library id: not refused by the parser.
    assert.equal(items.status, 400);
    assert.match(items.text, /LIBRARY_REQUIRED/);
  });
});

test("a loopback request with proxy headers or a foreign Host gets 421 before sign-in", async () => {
  await withViewer({ viewerPassword: "secret" }, async (_viewer, port) => {
    const host = `Host: 127.0.0.1:${port}`;
    for (const header of ["X-Forwarded-For: 203.0.113.5", "X-Forwarded-Host: a.example", "X-Forwarded-Proto: https", "Forwarded: for=203.0.113.5", "Via: 1.1 proxy", "Tailscale-User-Login: someone@example.com", "tailscale-headers-info: x"]) {
      const read = await rawRequest(local(port), "GET /api/auth/status HTTP/1.1", [host, header]);
      assert.equal(read.status, 421, header);
      assert.match(read.text, /This address isn't served here\./);
      const write = await rawRequest(local(port), "POST /api/auth/login HTTP/1.1", [host, header, `Origin: http://127.0.0.1:${port}`], PASSWORD_LOGIN);
      assert.equal(write.status, 421, header);
      assert.doesNotMatch(write.text, /Set-Cookie/i);
    }
    for (const foreign of [`evil.example:${port}`, `a.tail1234.ts.net:${port}`, "a.tail1234.ts.net", `192.0.2.1:${port}`, `127.0.0.1:${port + 1}`, "localhost"]) {
      const response = await rawRequest(local(port), "GET /api/auth/status HTTP/1.1", [`Host: ${foreign}`]);
      assert.equal(response.status, 421, foreign);
    }
  });
});

test("421 is logged like a block: once a minute per peer and Host", async () => {
  const entries: Array<{ event: string; status?: number }> = [];
  const accessLog = { record: (entry: { event: string; status?: number }) => entries.push(entry), touch() {} };
  await withViewer({ accessLog }, async (_viewer, port) => {
    for (const foreign of ["evil.example", "evil.example", "other.example"]) {
      assert.equal((await rawRequest(local(port), "GET / HTTP/1.1", [`Host: ${foreign}:${port}`])).status, 421);
    }
  });
  assert.deepEqual(entries.filter((entry) => entry.event === "misdirected").map((entry) => entry.status), [421, 421]);
});

test("at capacity, the 421 log keeps every running cooldown and logs new pairs only once old ones expire", async () => {
  const paths: string[] = [];
  const accessLog = { record: (entry: { event: string; path?: string }) => entry.event === "misdirected" && paths.push(entry.path || ""), touch() {} };
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-10T00:00:00Z"));
    await withViewer({ accessLog }, async (_viewer, port) => {
      const misdirect = async (name: string) => {
        assert.equal((await rawRequest(local(port), `GET /${name} HTTP/1.1`, [`Host: ${name}.example:${port}`])).status, 421);
      };
      // 500 pairs fill the cache; two more arrive while it is full.
      for (let index = 0; index < 502; index += 1) await misdirect(`h${index}`);
      vi.setSystemTime(new Date("2026-12-10T00:00:30Z"));
      // The first pair is still within its minute.
      await misdirect("h0");
      assert.equal(paths.length, 500);
      assert.deepEqual(paths.slice(0, 2), ["/h0", "/h1"]);
      assert.equal(paths.filter((path) => path === "/h0").length, 1);
      vi.setSystemTime(new Date("2026-12-10T00:01:01Z"));
      // A minute on, expired pairs make room again.
      await misdirect("h0");
      await misdirect("late");
      assert.deepEqual(paths.slice(500), ["/h0", "/late"]);
    });
  } finally {
    vi.useRealTimers();
  }
});

// Shared by the 421 log and the blocked-address log, whose capacity can't be reached from loopback.
test("the log cooldown keeps running cooldowns when full and makes room only from expired keys", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(0);
    const due = createLogCooldown(60_000, 3);
    assert.deepEqual(["a", "b", "c", "a"].map(due), [true, true, true, false]);
    vi.setSystemTime(30_000);
    // Full, and nothing has expired: a new key waits, and old keys keep their minute.
    assert.deepEqual(["d", "a", "b", "c"].map(due), [false, false, false, false]);
    vi.setSystemTime(60_000);
    // A key past its minute is due again, and the two expired keys make room for two new ones.
    assert.deepEqual(["a", "d", "e", "f"].map(due), [true, true, true, false]);
    vi.setSystemTime(120_000);
    assert.deepEqual(["f", "a"].map(due), [true, true]);
  } finally {
    vi.useRealTimers();
  }
});

test("an unsafe request from [::1] on the same origin is accepted", async () => {
  await withViewer({ viewerPassword: "secret" }, async (_viewer, port) => {
    const host = `[::1]:${port}`;
    const accepted = await rawRequest(local(port), "POST /api/auth/login HTTP/1.1", [`Host: ${host}`, `Origin: http://${host}`], PASSWORD_LOGIN);
    assert.equal(accepted.status, 200);
    const crossOrigin = await rawRequest(local(port), "POST /api/auth/login HTTP/1.1", [`Host: ${host}`, `Origin: http://localhost:${port}`], PASSWORD_LOGIN);
    assert.equal(crossOrigin.status, 403);
  });
});

const lan = lanAddress();

test.skipIf(!lan)("a LAN peer is served by IP address or the configured Hostname, and gets 421 for any other Host", async () => {
  await withViewer({ host: "0.0.0.0", customDomain: "dummy.local", viewerPassword: "secret" }, async (_viewer, port) => {
    const address = { host: lan, port };
    const get = (host: string) => rawRequest(address, "GET /api/auth/status HTTP/1.1", [`Host: ${host}`]);
    assert.equal((await get(`${lan}:${port}`)).status, 200);
    assert.equal((await get(`dummy.local:${port}`)).status, 200);
    // DNS rebinding: a page on another site that resolves its own name to this address.
    for (const foreign of [`evil.example:${port}`, `localhost:${port}`, `${lan}:${port + 1}`, lan]) {
      assert.equal((await get(foreign)).status, 421, foreign);
    }
    const login = await rawRequest(address, "POST /api/auth/login HTTP/1.1", [`Host: ${lan}:${port}`, `Origin: http://${lan}:${port}`], PASSWORD_LOGIN);
    assert.equal(login.status, 200);
  });
});

test("the header block is limited to 100 lines and 16 KiB, on the HTTP and HTTPS viewer and the panel", async () => {
  const tls = await tlsFixture();
  await withPanel(async (panelPort) => {
    await withViewer({}, async (_httpViewer, httpPort) => {
      await withViewer(tls, async (_httpsViewer, httpsPort) => {
        for (const [name, address, path] of [
          ["HTTP viewer", local(httpPort), "/api/auth/status"],
          ["HTTPS viewer", { ...local(httpsPort), scheme: "https" as const }, "/api/auth/status"],
          ["panel", local(panelPort), "/"],
        ] as const) {
          const host = `Host: 127.0.0.1:${address.port}`;
          const requestLine = `GET ${path} HTTP/1.1`;
          const get = (lines: string[]) => rawRequest(address, requestLine, lines);
          // Connection: close is the last of the 100 lines.
          assert.equal((await get([host, ...fillerLines(98)])).status, 200, `${name}: 100 lines`);
          assert.equal((await get([host, ...fillerLines(99)])).status, 431, `${name}: 101 lines`);
          // Past Node's default count cut-off (which would hide the second Host), and still well
          // under the byte limit, so only the line handling can refuse it.
          const late = [host, ...shortLines(1100), "Host: evil.example"];
          assert.ok(headBytes(requestLine, late) < 16384 - 1024);
          const lateResponse = await get(late);
          assert.ok([400, 431].includes(lateResponse.status), `${name}: late duplicate Host gave ${lateResponse.status}`);
          // Over the byte limit with long lines: Node's own 431.
          assert.ok(headBytes(requestLine, [host, ...fillerLines(1100)]) > 16384);
          assert.equal((await get([host, ...fillerLines(1100), "Host: evil.example"])).status, 431, `${name}: oversized late Host`);
          const head = (padding: number) => [host, `X-Padding: ${"a".repeat(padding)}`];
          const fixed = headBytes(requestLine, head(0));
          assert.equal((await get(head(16384 - fixed - 64))).status, 200, `${name}: just under 16 KiB`);
          assert.equal((await get(head(16384 - fixed + 64))).status, 431, `${name}: just over 16 KiB`);
        }
      });
    });
  });
});

test("applyHeaderLimits lets the request see every header line, which Node cuts off by default", async () => {
  const seen = async (limited: boolean) => {
    let lines = 0;
    const server = createHttpServer((req: IncomingMessage, res) => {
      lines = req.rawHeaders.length / 2;
      res.writeHead(204, { Connection: "close" }).end();
    });
    if (limited) applyHeaderLimits(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const response = await rawRequest(local(port), "GET / HTTP/1.1", [`Host: 127.0.0.1:${port}`, ...shortLines(1100), "Host: evil.example"]);
      assert.equal(response.status, 204);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    return lines;
  };
  // 1,100 filler lines, two Host lines and Connection: close.
  assert.equal(await seen(true), 1103);
  assert.ok(await seen(false) < 1103);
});

test("Expect is answered only after the request is admitted, on the viewer and the panel", async () => {
  const tls = await tlsFixture();
  await withPanel(async (panelPort) => {
    await withViewer({}, async (_httpViewer, httpPort) => {
      await withViewer(tls, async (_httpsViewer, httpsPort) => {
        for (const [name, address, path] of [
          ["HTTP viewer", local(httpPort), "/api/auth/status"],
          ["HTTPS viewer", { ...local(httpsPort), scheme: "https" as const }, "/api/auth/status"],
          ["panel", local(panelPort), "/"],
        ] as const) {
          const host = `Host: 127.0.0.1:${address.port}`;
          const get = (lines: string[]) => rawRequest(address, `GET ${path} HTTP/1.1`, lines);
          for (const expect of ["Expect: 100-continue", "Expect: something-else"]) {
            // No interim 100 and no 417 for a request that is refused anyway.
            assert.deepEqual((await get([host, expect, ...shortLines(99)])).statuses, [431], `${name}: ${expect}, 101 lines`);
          }
          assert.deepEqual((await get([host, "Expect: 100-continue"])).statuses, [100, 200], `${name}: admitted 100-continue`);
          assert.deepEqual((await get([host, "Expect: something-else"])).statuses, [417], `${name}: admitted unknown expectation`);
        }
        // The viewer's own refusals come first too.
        for (const expect of ["Expect: 100-continue", "Expect: something-else"]) {
          const get = (lines: string[]) => rawRequest(local(httpPort), "GET /api/auth/status HTTP/1.1", [...lines, expect]);
          assert.deepEqual((await get([`Host: evil.example:${httpPort}`])).statuses, [421], expect);
          assert.deepEqual((await get([`Host: 127.0.0.1:${httpPort}`, `Host: 127.0.0.1:${httpPort}`])).statuses, [400], expect);
          assert.deepEqual((await get([`Host: 127.0.0.1:${httpPort}`, "X-Forwarded-For: 203.0.113.5"])).statuses, [421], expect);
        }
      });
    });
  });
});

for (const scheme of ["https", "http"] as const) {
  test(`the configured Hostname is served over ${scheme.toUpperCase()} on its own port, with or without the trailing dot`, async () => {
    const tls = scheme === "https" ? await tlsFixture() : {};
    await withViewer({ customDomain: "Dummy.Local", viewerPassword: "secret", ...tls }, async (_viewer, port) => {
      const address = { host: "127.0.0.1", port, scheme };
      const get = (host: string) => rawRequest(address, "GET /api/auth/status HTTP/1.1", [`Host: ${host}`]);
      const login = (host: string, origin: string) => rawRequest(address, "POST /api/auth/login HTTP/1.1", [`Host: ${host}`, `Origin: ${origin}`], PASSWORD_LOGIN);
      assert.equal((await get(`dummy.local:${port}`)).status, 200);
      assert.equal((await get(`DUMMY.LOCAL.:${port}`)).status, 200);
      // No port means the scheme's default, which isn't the port this server listens on.
      assert.equal((await get("dummy.local")).status, 421);
      assert.equal((await get("dummy.local.")).status, 421);
      assert.equal((await login(`dummy.local:${port}`, `${scheme}://dummy.local:${port}`)).status, 200);
      // Browsers keep the trailing dot in Origin, so the expected Origin keeps it too.
      assert.equal((await login(`dummy.local.:${port}`, `${scheme}://dummy.local.:${port}`)).status, 200);
      assert.equal((await login(`dummy.local.:${port}`, `${scheme}://dummy.local:${port}`)).status, 403);
      assert.equal((await login(`dummy.local:${port}`, `${scheme}://dummy.local.:${port}`)).status, 403);
    });
  });

  test.skipIf(!lan)(`the configured Hostname is served to a LAN peer over ${scheme.toUpperCase()}`, async () => {
    const tls = scheme === "https" ? await tlsFixture() : {};
    await withViewer({ host: "0.0.0.0", customDomain: "dummy.local", viewerPassword: "secret", ...tls }, async (_viewer, port) => {
      const address = { host: lan, port, scheme };
      assert.equal((await rawRequest(address, "GET /api/auth/status HTTP/1.1", [`Host: dummy.local:${port}`])).status, 200);
      assert.equal((await rawRequest(address, "GET /api/auth/status HTTP/1.1", [`Host: dummy.local.:${port}`])).status, 200);
      assert.equal((await rawRequest(address, "GET /api/auth/status HTTP/1.1", ["Host: dummy.local"])).status, 421);
      const login = await rawRequest(address, "POST /api/auth/login HTTP/1.1", [`Host: dummy.local.:${port}`, `Origin: ${scheme}://dummy.local.:${port}`], PASSWORD_LOGIN);
      assert.equal(login.status, 200);
    });
  });

  test(`the configured Hostname without a port is served when ${scheme.toUpperCase()} listens on its default port`, async (context) => {
    const tls = scheme === "https" ? await tlsFixture() : {};
    const port = scheme === "https" ? 443 : 80;
    // macOS lets any user listen on a low port on all addresses, but not on 127.0.0.1 alone.
    const viewer = createViewerServer({ host: "0.0.0.0", port, customDomain: "dummy.local", viewerPassword: "secret", ...tls });
    if (!(await startOnFixedPort(viewer))) {
      context.skip();
      return;
    }
    try {
      const address = { host: "127.0.0.1", port, scheme };
      assert.equal((await rawRequest(address, "GET /api/auth/status HTTP/1.1", ["Host: dummy.local"])).status, 200);
      assert.equal((await rawRequest(address, "GET /api/auth/status HTTP/1.1", [`Host: dummy.local:${port}`])).status, 200);
      assert.equal((await rawRequest(address, "GET /api/auth/status HTTP/1.1", ["Host: dummy.local:8443"])).status, 421);
      // A browser leaves the default port out of Origin.
      const login = await rawRequest(address, "POST /api/auth/login HTTP/1.1", ["Host: dummy.local.", `Origin: ${scheme}://dummy.local.`], PASSWORD_LOGIN);
      assert.equal(login.status, 200);
    } finally {
      await viewer.stop();
    }
  });
}

// The same rules without a socket, so the default-port and LAN cases run on every machine.
function route(host: string, { peer = "127.0.0.1", listenerPort = 41532, scheme = "http" as Scheme, customDomain = "dummy.local", extra = [] as string[] } = {}) {
  const parsed = parseRequest({ rawHeaders: ["Host", host, ...extra], url: "/" }, scheme);
  if (!parsed.ok) return parsed.status;
  return classifyRoute(parsed.request, { customDomain, listenerPort, peer }) ?? 421;
}

test("route classification by peer, Host, port and proxy headers", () => {
  assert.equal(route("dummy.local", { scheme: "https", listenerPort: 443 }), "local");
  assert.equal(route("dummy.local", { scheme: "https", listenerPort: 8443 }), 421);
  assert.equal(route("dummy.local", { scheme: "http", listenerPort: 80 }), "local");
  assert.equal(route("dummy.local:443", { scheme: "http", listenerPort: 443 }), "local");
  assert.equal(route("dummy.local", { scheme: "https", listenerPort: 443, peer: "192.168.1.20" }), "lan");
  assert.equal(route("dummy.local:41532", { peer: "192.168.1.20" }), "lan");
  assert.equal(route("192.168.1.10:41532", { peer: "192.168.1.20" }), "lan");
  assert.equal(route("[fe80::1]:41532", { peer: "fe80::2" }), "lan");
  assert.equal(route("localhost:41532", { peer: "192.168.1.20" }), 421);
  assert.equal(route("evil.example:41532", { peer: "192.168.1.20" }), 421);
  assert.equal(route("127.0.0.1:41532", { peer: "::1" }), "local");
  assert.equal(route("127.0.0.2:41532"), "local");
  assert.equal(route("[::1]:41532"), "local");
  assert.equal(route("192.168.1.10:41532"), 421);
  assert.equal(route("localhost:41532", { extra: ["X-Forwarded-For", "100.64.0.1"] }), 421);
  assert.equal(route("dummy.local:41532", { extra: ["Tailscale-User-Login", "a@example.com"] }), 421);
  assert.equal(route("dummy.local:41532", { customDomain: "" }), 421);
  // Proxy headers don't decide the LAN route; the Host and port do.
  assert.equal(route("192.168.1.10:41532", { peer: "192.168.1.20", extra: ["Via", "1.1 x"] }), "lan");
});

test("the expected Origin keeps the trailing dot and leaves out a default port", () => {
  const origin = (host: string, scheme: Scheme) => {
    const parsed = parseRequest({ rawHeaders: ["Host", host], url: "/" }, scheme);
    assert.ok(parsed.ok, host);
    return parsed.request.authority.origin;
  };
  assert.equal(origin("Dummy.Local.:41532", "https"), "https://dummy.local.:41532");
  assert.equal(origin("dummy.local:443", "https"), "https://dummy.local");
  assert.equal(origin("dummy.local:80", "http"), "http://dummy.local");
  assert.equal(origin("dummy.local:443", "http"), "http://dummy.local:443");
  assert.equal(origin("[0:0::1]:41532", "http"), "http://[::1]:41532");
});
