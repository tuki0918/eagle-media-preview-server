import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import { test, vi } from "vitest";
import assert from "node:assert/strict";
import { once } from "node:events";
import { constants as fsConstants, createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, stat, truncate, writeFile, utimes, rm } from "node:fs/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createViewerServer, resolveDefaultPublicDir, sha256 } from "./viewerServer.js";

const require = createRequire(import.meta.url);
const { EagleRequestError } = require("../dist/.generated/plugin-service/eagleClient.cjs");

type ItemListOptions = { folderId?: string; isUntagged?: boolean; keywords?: string; limit?: number | string; offset?: number | string; query?: string; tags?: string[] };
type TagListOptions = { query?: string; limit?: string };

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

// Library routes require the id a viewer gets from /api/health or /api/connect. Tests about other
// behavior use this `fetch`, which attaches the id the way the viewer does; tests about the id
// requirement itself call globalThis.fetch directly.
const UNPINNED_PATHS = new Set(["/api/auth/status", "/api/auth/login", "/api/auth/logout", "/api/health", "/api/connect", "/api/library-status"]);

async function fetch(input: string | URL, init: RequestInit = {}) {
  const url = new URL(String(input));
  const headers = new Headers(init.headers);
  const libraryRoute = (url.pathname.startsWith("/api/") && !UNPINNED_PATHS.has(url.pathname)) || url.pathname.startsWith("/file/");
  if (libraryRoute && !headers.has("X-Library-Id") && !url.searchParams.has("library")) {
    const cookie = headers.get("Cookie");
    const health = await globalThis.fetch(`${url.origin}/api/health`, cookie ? { headers: { Cookie: cookie } } : {});
    const libraryId = health.ok ? (await health.json())?.library?.id : "";
    if (libraryId) headers.set("X-Library-Id", libraryId);
  }
  return globalThis.fetch(url, { ...init, headers });
}

// The id the server derives for a library path, for tests that set a fixed session secret.
function libraryIdFor(secret: string, libraryPath: string) {
  const { createHmac } = require("node:crypto");
  const { libraryPathKey } = require("../dist/.generated/plugin-service/libraryAccess.cjs");
  return createHmac("sha256", secret).update(libraryPathKey(libraryPath)).digest("base64url").slice(0, 16);
}

// Media routes require the library id a viewer gets from /api/health or /api/connect.
async function libraryQuery(origin: string) {
  const health = await (await fetch(`${origin}/api/health`)).json();
  return `?library=${encodeURIComponent(health.library.id)}`;
}

async function loginCookie(origin: string, username: string, password: string) {
  const response = await fetch(`${origin}/api/auth/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
    },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie") || "";
  assert.match(cookie, /viewer_session=/);
  return cookie;
}

async function writeTlsFixture(name: string) {
  const root = join(tmpdir(), `eagle-media-preview-server-tls-${name}-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const certPath = join(root, "cert.pem");
  const keyPath = join(root, "key.pem");
  await writeFile(certPath, TEST_TLS_CERT, "utf8");
  await writeFile(keyPath, TEST_TLS_KEY, "utf8");
  return { certPath, keyPath };
}

async function httpsJson(url: string, options: { body?: unknown; headers?: Record<string, string>; method?: string } = {}) {
  const body = options.body === undefined ? "" : JSON.stringify(options.body);
  return new Promise<{ body: unknown; headers: Record<string, string | string[] | undefined>; status: number }>((resolve, reject) => {
    const request = httpsRequest(url, {
      method: options.method || "GET",
      rejectUnauthorized: false,
      headers: {
        ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
        ...options.headers,
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          body: text ? JSON.parse(text) : null,
          headers: response.headers,
          status: response.statusCode || 0,
        });
      });
    });
    request.on("error", reject);
    if (body) request.write(body);
    request.end();
  });
}

function assertSecurityHeaders(headers: Headers | Record<string, string | string[] | undefined>) {
  const headerValue = headers instanceof Headers
    ? (name: string) => headers.get(name) || ""
    : (name: string) => {
        const value = headers[name.toLowerCase()];
        return Array.isArray(value) ? value.join(", ") : value || "";
      };
  assert.match(headerValue("content-security-policy"), /default-src 'self'/);
  assert.equal(headerValue("x-content-type-options"), "nosniff");
  assert.equal(headerValue("x-frame-options"), "SAMEORIGIN");
  assert.equal(headerValue("referrer-policy"), "no-referrer");
}

async function httpJson(url: string, options: { body?: unknown; headers?: Record<string, string>; method?: string } = {}) {
  const body = options.body === undefined ? "" : JSON.stringify(options.body);
  return new Promise<{ body: unknown; headers: Record<string, string | string[] | undefined>; status: number }>((resolve, reject) => {
    const request = httpRequest(url, {
      method: options.method || "GET",
      headers: {
        ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
        ...options.headers,
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          body: text ? JSON.parse(text) : null,
          headers: response.headers,
          status: response.statusCode || 0,
        });
      });
    });
    request.on("error", reject);
    if (body) request.write(body);
    request.end();
  });
}

test("createViewerServer starts and stops without the CLI entrypoint", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    // Library routes check the open library first, so the test must not depend on a running Eagle.
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/A.library", name: "A" };
      },
    },
  });

  assert.equal(viewer.status().state, "stopped");

  await viewer.start();
  const status = viewer.status();

  assert.equal(status.state, "running");
  assert.equal(status.host, "127.0.0.1");
  assert.ok(status.port > 0);

  const response = await fetch(`http://127.0.0.1:${status.port}/api/auth/status`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    required: false,
    authenticated: true,
    sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
    user: null,
    permissions: {
      upload: false,
      read: true,
      writeMetadata: false,
      writeRating: false,
    },
  });

  const origin = `http://127.0.0.1:${status.port}`;
  const invalidStatusMethod = await fetch(`http://127.0.0.1:${status.port}/api/auth/status`, {
    method: "POST",
    headers: { Origin: origin },
  });
  assert.equal(invalidStatusMethod.status, 405);
  assert.equal(invalidStatusMethod.headers.get("allow"), "GET");
  assert.deepEqual(await invalidStatusMethod.json(), { error: "Method not allowed" });

  const invalidItemsMethod = await fetch(`http://127.0.0.1:${status.port}/api/items`, {
    method: "POST",
    headers: { Origin: origin },
  });
  assert.equal(invalidItemsMethod.status, 405);
  assert.equal(invalidItemsMethod.headers.get("allow"), "GET");
  assert.deepEqual(await invalidItemsMethod.json(), { error: "Method not allowed" });

  const login = await fetch(`http://127.0.0.1:${status.port}/api/auth/login`, {
    method: "POST",
    headers: { Origin: origin },
  });
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), {
    required: false,
    authenticated: true,
    sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
    user: null,
    permissions: {
      upload: false,
      read: true,
      writeMetadata: false,
      writeRating: false,
    },
  });

  const logout = await fetch(`http://127.0.0.1:${status.port}/api/auth/logout`, {
    method: "POST",
    headers: { Origin: origin },
  });
  assert.equal(logout.status, 200);
  assert.deepEqual(await logout.json(), {
    required: false,
    authenticated: true,
    sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
    user: null,
    permissions: {
      upload: false,
      read: true,
      writeMetadata: false,
      writeRating: false,
    },
  });

  await viewer.stop();
  assert.equal(viewer.status().state, "stopped");
});

test("createViewerServer stops even while a request is still in flight", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/A.library", name: "A" };
      },
      // Stands in for a long media stream or a stuck Eagle call that never answers.
      folders: () => new Promise(() => {}),
    },
  });

  await viewer.start();
  const origin = `http://127.0.0.1:${viewer.status().port}`;
  const pending = fetch(`${origin}/api/folders`).catch((error: unknown) => error);
  // Keep-alive sockets that are idle must not hold the stop either.
  await fetch(`${origin}/api/health`).then((response) => response.text());
  await new Promise((resolve) => setTimeout(resolve, 50));

  const startedAt = Date.now();
  await viewer.stop();

  assert.equal(viewer.status().state, "stopped");
  assert.ok(Date.now() - startedAt < 3000, "stop() should not wait for open connections");
  assert.ok(await pending instanceof Error);
});

test("createViewerServer exposes smart folders and smart folder items", async () => {
  const calls: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "4.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async smartFolders() {
        calls.push({ method: "smartFolders" });
        return { items: [{ id: "smart-1", name: "Large Images", imageCount: 42 }] };
      },
      async smartFolderItems(options: unknown) {
        calls.push({ method: "smartFolderItems", options });
        return { items: [{ id: "item-1", name: "Hero" }], total: 1 };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const folders = await fetch(`${origin}/api/smart-folders`);
    assert.equal(folders.status, 200);
    assert.deepEqual(await folders.json(), {
      items: [{ id: "smart-1", name: "Large Images", imageCount: 42 }],
    });

    const items = await fetch(`${origin}/api/items?smartFolderId=smart-1&offset=30&limit=60`);
    assert.equal(items.status, 200);
    assert.deepEqual(await items.json(), {
      items: [{ id: "item-1", name: "Hero" }],
      total: 1,
    });
    assert.deepEqual(calls, [
      { method: "smartFolders" },
      { method: "smartFolderItems", options: { smartFolderId: "smart-1", offset: 30, limit: 60 } },
    ]);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer preserves Eagle upstream error status codes", async () => {
  let upstreamStatus = 504;
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/A.library", name: "A" };
      },
      async folders() {
        throw new EagleRequestError(upstreamStatus, upstreamStatus === 504
          ? "Eagle request timed out"
          : "Eagle response was too large");
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const timeoutResponse = await fetch(`${origin}/api/folders`);
    assert.equal(timeoutResponse.status, 504);
    assert.deepEqual(await timeoutResponse.json(), { error: "Eagle request timed out" });

    upstreamStatus = 502;
    const badGatewayResponse = await fetch(`${origin}/api/folders`);
    assert.equal(badGatewayResponse.status, 502);
    assert.deepEqual(await badGatewayResponse.json(), { error: "Eagle response was too large" });
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer blocks metadata writes unless editing is enabled for an authenticated viewer", async () => {
  const calls: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async updateItemStar(id: string, star: unknown) {
        calls.push({ id, star });
        return { id, star };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const cookie = await loginCookie(origin, "eagle", "secret");
    const response = await fetch(`${origin}/api/items/ITEM123/star`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ star: 4 }),
    });

    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "Rating editing is not allowed for this viewer" });
    assert.deepEqual(calls, []);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer allows metadata writes when editing is enabled for an authenticated viewer", async () => {
  const calls: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    allowMetadataEditing: true,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async updateItemMetadata(id: string, input: unknown) {
        calls.push({ id, input });
        return { id };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const cookie = await loginCookie(origin, "eagle", "secret");
    const authStatus = await fetch(`${origin}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    assert.deepEqual(await authStatus.json(), {
      required: true,
      authenticated: true,
      sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
      user: {
        role: "editor",
        username: "eagle",
      },
      permissions: {
        upload: false,
        read: true,
        writeMetadata: true,
        writeRating: true,
      },
    });
    // Through Eagle the library can be changed, so nothing says otherwise.
    const health = await (await fetch(`${origin}/api/health`, { headers: { Cookie: cookie } })).json();
    assert.equal("readOnly" in health, false);

    const response = await fetch(`${origin}/api/items/ITEM123/metadata`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ tags: [" cat ", "cat", ""], folders: ["folder-1", " folder-1 "] }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      id: "ITEM123",
      tags: ["cat"],
      folders: ["folder-1"],
    });
    assert.deepEqual(calls, [{ id: "ITEM123", input: { tags: ["cat"], folders: ["folder-1"] } }]);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer edits an item's annotation and URL, and rejects invalid values before reaching Eagle", async () => {
  const calls: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    allowMetadataEditing: true,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async updateItemMetadata(id: string, input: Record<string, unknown>) {
        calls.push({ id, input });
        return { id, ...input };
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = await loginCookie(origin, "eagle", "secret");
    const post = (body: unknown) => fetch(`${origin}/api/items/ITEM123/metadata`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(body),
    });

    const edited = await post({ annotation: "  Line one\r\nLine two  ", url: " https://example.com/a?b=1 " });
    assert.equal(edited.status, 200);
    assert.deepEqual(await edited.json(), { id: "ITEM123", annotation: "Line one\nLine two", url: "https://example.com/a?b=1" });

    // App links, such as Eagle's own, are kept as written.
    const appLink = await post({ url: "eagle://item/ABC123" });
    assert.equal(appLink.status, 200);
    assert.deepEqual(await appLink.json(), { id: "ITEM123", url: "eagle://item/ABC123" });

    // Empty values clear the field in Eagle.
    const cleared = await post({ annotation: "", url: "   " });
    assert.equal(cleared.status, 200);
    assert.deepEqual(await cleared.json(), { id: "ITEM123", annotation: "", url: "" });

    assert.deepEqual(calls, [
      { id: "ITEM123", input: { annotation: "Line one\nLine two", url: "https://example.com/a?b=1" } },
      { id: "ITEM123", input: { url: "eagle://item/ABC123" } },
      { id: "ITEM123", input: { annotation: "", url: "" } },
    ]);

    calls.length = 0;
    const invalidUrl = "url must be a scheme:// URL, such as https:// or eagle://, and not javascript:, data:, file:, or similar";
    for (const [body, error] of [
      [{ url: "javascript:alert(1)" }, invalidUrl],
      // A `//` doesn't let a script through: the line break ends the comment in a browser.
      [{ url: "javascript://example.com/%0Aalert(1)" }, invalidUrl],
      [{ url: "JavaScript://x" }, invalidUrl],
      [{ url: "data://text/html,hi" }, invalidUrl],
      [{ url: "file:///etc/passwd" }, invalidUrl],
      [{ url: "example.com" }, invalidUrl],
      [{ url: "https:example.org" }, invalidUrl],
      [{ url: "https://" }, invalidUrl],
      [{ url: `https://example.com/${"a".repeat(2048)}` }, invalidUrl],
      [{ url: 42 }, "url must be a string"],
      [{ annotation: ["note"] }, "annotation must be a string"],
      [{ annotation: "a".repeat(10_001) }, "annotation must be at most 10,000 characters"],
      [{}, "tags, folders, annotation, or url is required"],
    ] as const) {
      const response = await post(body);
      assert.equal(response.status, 400, JSON.stringify(body).slice(0, 80));
      assert.deepEqual(await response.json(), { error });
    }
    assert.deepEqual(calls, []);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer rejects invalid star values before reaching Eagle", async () => {
  const calls: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    allowMetadataEditing: true,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async updateItemStar(id: string, star: unknown) {
        calls.push({ id, star });
        return { id, star };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const cookie = await loginCookie(origin, "eagle", "secret");
    const response = await fetch(`${origin}/api/items/ITEM123/star`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ star: 6 }),
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "star must be an integer from 0-5" });
    assert.deepEqual(calls, []);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer authorizes metadata writes by user role", async () => {
  const calls: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [
      { username: "reader", passwordHash: sha256("read"), role: "viewer" },
      { username: "ed", passwordHash: sha256("edit"), role: "editor" },
    ],
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async updateItemStar(id: string, star: unknown) {
        calls.push({ id, star });
        return { id, star };
      },
      async updateItemMetadata(id: string, input: unknown) {
        calls.push({ id, input });
        return { id, ...(input as object) };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const readerCookie = await loginCookie(origin, "reader", "read");
    const editorCookie = await loginCookie(origin, "ed", "edit");

    const readerStatus = await fetch(`${origin}/api/auth/status`, {
      headers: { Cookie: readerCookie },
    });
    assert.deepEqual(await readerStatus.json(), {
      required: true,
      authenticated: true,
      sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
      user: { username: "reader", role: "viewer" },
      permissions: {
        upload: false,
        read: true,
        writeMetadata: false,
        writeRating: false,
      },
    });

    const denied = await fetch(`${origin}/api/items/ITEM123/star`, {
      method: "POST",
      headers: {
        Cookie: readerCookie,
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ star: 4 }),
    });
    assert.equal(denied.status, 403);

    const deniedMetadata = await fetch(`${origin}/api/items/ITEM123/metadata`, {
      method: "POST",
      headers: {
        Cookie: readerCookie,
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ tags: ["cat"], folders: ["folder-1"] }),
    });
    assert.equal(deniedMetadata.status, 403);
    const deniedText = await fetch(`${origin}/api/items/ITEM123/metadata`, {
      method: "POST",
      headers: { Cookie: readerCookie, "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ annotation: "note", url: "https://example.com" }),
    });
    assert.equal(deniedText.status, 403);

    const allowedStar = await fetch(`${origin}/api/items/ITEM123/star`, {
      method: "POST",
      headers: {
        Cookie: editorCookie,
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ star: 4 }),
    });
    assert.equal(allowedStar.status, 200);

    const allowedMetadata = await fetch(`${origin}/api/items/ITEM123/metadata`, {
      method: "POST",
      headers: {
        Cookie: editorCookie,
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ tags: ["cat"], folders: ["folder-1"] }),
    });
    assert.equal(allowedMetadata.status, 200);
    assert.deepEqual(calls, [
      { id: "ITEM123", star: 4 },
      { id: "ITEM123", input: { tags: ["cat"], folders: ["folder-1"] } },
    ]);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer rejects cross-origin metadata writes before reaching Eagle", async () => {
  const calls: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    allowMetadataEditing: true,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async updateItemStar(id: string, star: unknown) {
        calls.push({ id, star });
        return { id, star };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const cookie = await loginCookie(origin, "eagle", "secret");
    const response = await fetch(`${origin}/api/items/ITEM123/star`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/json",
        Origin: "http://evil.example",
      },
      body: JSON.stringify({ star: 4 }),
    });

    assert.equal(response.status, 403);
    assertSecurityHeaders(response.headers);
    assert.deepEqual(await response.json(), { error: "Cross-origin writes are not allowed" });
    assert.deepEqual(calls, []);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer refuses requests to a non-localhost hostname even when Origin matches Host", async () => {
  const calls: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    allowMetadataEditing: true,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async updateItemStar(id: string, star: unknown) {
        calls.push({ id, star });
        return { id, star };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const cookie = await loginCookie(origin, "eagle", "secret");
    const response = await httpJson(`${origin}/api/items/ITEM123/star`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Host: `evil.example:${status.port}`,
        Origin: `http://evil.example:${status.port}`,
      },
      body: { star: 4 },
    });

    // An address this server doesn't serve is refused before the Origin check (design §4.2).
    assert.equal(response.status, 421);
    assert.deepEqual(response.body, { error: "This address isn't served here." });
    assert.deepEqual(calls, []);
  } finally {
    await viewer.stop();
  }
});

for (const httpsEnabled of [false, true]) {
  test(`custom domains allow same-origin login and writes over ${httpsEnabled ? "HTTPS" : "HTTP"} only for the configured hostname`, async () => {
    const calls: unknown[] = [];
    const tls = httpsEnabled ? await writeTlsFixture("custom-domain") : null;
    const viewer = createViewerServer({
      customDomain: " DUMMY.LOCAL ",
      host: "127.0.0.1",
      port: 0,
      httpsEnabled,
      httpsCertPath: tls?.certPath,
      httpsKeyPath: tls?.keyPath,
      authUsers: [{ username: "editor", role: "editor", passwordHash: sha256("secret") }],
      eagleClient: {
        async appInfo() {
          return { version: "1.0.0" };
        },
        async libraryInfo() {
          return { path: "/tmp/A.library", name: "A" };
        },
        async updateItemStar(id: string, star: number) {
          calls.push({ id, star });
          return { id, star };
        },
      },
    });
    await viewer.start();
    try {
      const { port } = viewer.status();
      const protocol = httpsEnabled ? "https" : "http";
      const endpoint = `${protocol}://127.0.0.1:${port}`;
      const request = httpsEnabled ? httpsJson : httpJson;
      const headers = { Host: `dummy.local:${port}`, Origin: `${protocol}://dummy.local:${port}` };
      const login = await request(`${endpoint}/api/auth/login`, {
        method: "POST", headers, body: { username: "editor", password: "secret" },
      });
      assert.equal(login.status, 200);
      const cookies = login.headers["set-cookie"];
      assert.ok(Array.isArray(cookies));
      const Cookie = cookies.map((cookie) => cookie.split(";")[0]).join("; ");
      const health = await request(`${endpoint}/api/health`, { headers: { ...headers, Cookie } });
      const libraryHeader = { "X-Library-Id": (health.body as { library: { id: string } }).library.id };
      const allowed = await request(`${endpoint}/api/items/ITEM123/star`, {
        method: "POST", headers: { ...headers, Cookie, ...libraryHeader }, body: { star: 4 },
      });
      assert.equal(allowed.status, 200);
      assert.deepEqual(calls, [{ id: "ITEM123", star: 4 }]);

      for (const misdirectedHeaders of [
        { Host: `other.local:${port}`, Origin: `${protocol}://other.local:${port}` },
        { Host: `sub.dummy.local:${port}`, Origin: `${protocol}://sub.dummy.local:${port}` },
        { Host: `dummy.local.evil.example:${port}`, Origin: `${protocol}://dummy.local.evil.example:${port}` },
      ]) {
        for (const route of ["/api/auth/login", "/api/items/ITEM123/star"]) {
          const misdirected = await request(`${endpoint}${route}`, {
            method: "POST", headers: { ...misdirectedHeaders, Cookie },
            body: { username: "editor", password: "secret", star: 1 },
          });
          assert.equal(misdirected.status, 421);
          assert.deepEqual(misdirected.body, { error: "This address isn't served here." });
        }
      }
      for (const deniedHeaders of [
        { Host: headers.Host, Origin: `${protocol}://other.local:${port}` },
        { Host: headers.Host, Origin: `${protocol}://dummy.local:${port + 1}` },
        { Host: headers.Host, Origin: `${httpsEnabled ? "http" : "https"}://dummy.local:${port}` },
        { Host: headers.Host, Origin: "" },
        { Host: headers.Host, Origin: "null" },
      ]) {
        for (const route of ["/api/auth/login", "/api/items/ITEM123/star"]) {
          const denied = await request(`${endpoint}${route}`, {
            method: "POST", headers: { ...deniedHeaders, Cookie },
            body: { username: "editor", password: "secret", star: 1 },
          });
          assert.equal(denied.status, 403);
          assert.deepEqual(denied.body, { error: "Cross-origin writes are not allowed" });
        }
      }
      assert.equal(calls.length, 1);
      for (const hostname of ["localhost", "127.0.0.1"]) {
        const localLogin = await request(`${endpoint}/api/auth/login`, {
          method: "POST", body: { username: "editor", password: "secret" },
          headers: { Host: `${hostname}:${port}`, Origin: `${protocol}://${hostname}:${port}` },
        });
        assert.equal(localLogin.status, 200);
      }
    } finally {
      await viewer.stop();
    }
  });
}

test("custom domains require explicit configuration for login", async () => {
  const viewer = createViewerServer({ host: "127.0.0.1", port: 0, viewerPassword: "secret" });
  await viewer.start();
  try {
    const { port } = viewer.status();
    const denied = await httpJson(`http://127.0.0.1:${port}/api/auth/login`, {
      method: "POST", body: { username: "eagle", password: "secret" },
      headers: { Host: `dummy.local:${port}`, Origin: `http://dummy.local:${port}` },
    });
    assert.equal(denied.status, 421);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer requires Origin for unsafe requests", async () => {
  const calls: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    allowMetadataEditing: true,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async updateItemStar(id: string, star: unknown) {
        calls.push({ id, star });
        return { id, star };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const cookie = await loginCookie(origin, "eagle", "secret");
    const missingOrigin = await fetch(`${origin}/api/items/ITEM123/star`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ star: 4 }),
    });
    const refererOnly = await fetch(`${origin}/api/items/ITEM123/star`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/json",
        Referer: `${origin}/`,
      },
      body: JSON.stringify({ star: 4 }),
    });

    assert.equal(missingOrigin.status, 403);
    assert.deepEqual(await missingOrigin.json(), { error: "Cross-origin writes are not allowed" });
    assert.equal(refererOnly.status, 403);
    assert.deepEqual(await refererOnly.json(), { error: "Cross-origin writes are not allowed" });
    assert.deepEqual(calls, []);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer accepts same-origin metadata writes", async () => {
  const calls: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    allowMetadataEditing: true,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async updateItemStar(id: string, star: unknown) {
        calls.push({ id, star });
        return { id, star };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const cookie = await loginCookie(origin, "eagle", "secret");
    const response = await fetch(`${origin}/api/items/ITEM123/star`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ star: 4 }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(calls, [{ id: "ITEM123", star: 4 }]);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer logs out cookie sessions", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const missingUsername = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ password: "secret" }),
    });
    assert.equal(missingUsername.status, 401);
    assert.deepEqual(await missingUsername.json(), { error: "Invalid username or password" });

    const wrongPassword = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ username: "eagle", password: "wrong" }),
    });
    assert.equal(wrongPassword.status, 401);
    assert.deepEqual(await wrongPassword.json(), { error: "Invalid username or password" });

    const login = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ username: "eagle", password: "secret" }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie") || "";
    assert.match(cookie, /viewer_session_http=/);
    assert.match(cookie, /viewer_session=/);
    assert.match(cookie, /Max-Age=0/);
    assert.match(cookie, /Secure/);
    const loginBody = await login.json();
    assert.deepEqual(loginBody, {
      required: true,
      authenticated: true,
      sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
      user: {
        role: "viewer",
        username: "eagle",
      },
      permissions: {
        upload: false,
        read: true,
        writeMetadata: false,
        writeRating: false,
      },
    });

    const authenticated = await fetch(`${origin}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    assert.deepEqual(await authenticated.json(), {
      required: true,
      authenticated: true,
      sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
      user: {
        role: "viewer",
        username: "eagle",
      },
      permissions: {
        upload: false,
        read: true,
        writeMetadata: false,
        writeRating: false,
      },
    });

    const sessionToken = cookie.match(/viewer_session_http=([^;]+)/)?.[1] || "";
    assert.ok(sessionToken);
    const bearerIgnored = await fetch(`${origin}/api/auth/status`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    assert.deepEqual(await bearerIgnored.json(), {
      required: true,
      authenticated: false,
      sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
      user: null,
      permissions: {
        upload: false,
        read: false,
        writeMetadata: false,
        writeRating: false,
      },
    });

    const logout = await fetch(`${origin}/api/auth/logout`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: origin,
      },
    });
    assert.equal(logout.status, 200);
    assert.deepEqual(await logout.json(), {
      required: true,
      authenticated: false,
      sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
      user: null,
      permissions: {
        upload: false,
        read: false,
        writeMetadata: false,
        writeRating: false,
      },
    });
    assert.match(logout.headers.get("set-cookie") || "", /viewer_session_http=/);
    assert.match(logout.headers.get("set-cookie") || "", /viewer_session=/);
    assert.match(logout.headers.get("set-cookie") || "", /Max-Age=0/);

    const afterLogout = await fetch(`${origin}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    assert.deepEqual(await afterLogout.json(), {
      required: true,
      authenticated: false,
      sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
      user: null,
      permissions: {
        upload: false,
        read: false,
        writeMetadata: false,
        writeRating: false,
      },
    });

    const malformedCookie = await fetch(`${origin}/api/auth/status`, {
      headers: { Cookie: "viewer_session=%E0%A4%A" },
    });
    assert.equal(malformedCookie.status, 200);
    assert.deepEqual(await malformedCookie.json(), {
      required: true,
      authenticated: false,
      sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
      user: null,
      permissions: {
        upload: false,
        read: false,
        writeMetadata: false,
        writeRating: false,
      },
    });
  } finally {
    await viewer.stop();
  }
});

test("a local proxy's logins are refused, so its X-Forwarded-For can't lock anyone out", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    trustForwardedFor: true,
    authUsers: [{ username: "eagle", passwordHash: sha256("secret"), role: "viewer" }],
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const login = (forwardedFor: string, password: string) => fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, "X-Forwarded-For": forwardedFor },
      body: JSON.stringify({ username: "eagle", password }),
    });
    // Proxy headers on a loopback request mean it isn't this computer's own browser (design §4.2).
    // Per-client lockout behind a proxy comes back with the Tailscale route (S3/S4).
    for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await login("203.0.113.5", "wrong")).status, 421);
    assert.equal((await login("203.0.113.5", "secret")).status, 421);
    const direct = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ username: "eagle", password: "secret" }),
    });
    assert.equal(direct.status, 200);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer rate-limits repeated failed logins by client and username", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [
      { username: "eagle", passwordHash: sha256("secret"), role: "viewer" },
      { username: "owner", passwordHash: sha256("own"), role: "admin" },
    ],
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await fetch(`${origin}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
        },
        body: JSON.stringify({ username: "eagle", password: "wrong" }),
      });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "Invalid username or password" });
    }

    const locked = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ username: "eagle", password: "wrong" }),
    });
    assert.equal(locked.status, 429);
    assert.match(locked.headers.get("retry-after") || "", /^\d+$/);
    assert.deepEqual(await locked.json(), { error: "Too many failed login attempts. Try again later." });

    const spoofedClient = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "X-Forwarded-For": "203.0.113.10",
      },
      body: JSON.stringify({ username: "eagle", password: "secret" }),
    });
    // A forwarded address doesn't get around the lockout: the request isn't served at all.
    assert.equal(spoofedClient.status, 421);

    const stillLocked = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ username: "eagle", password: "secret" }),
    });
    assert.equal(stillLocked.status, 429);
    assert.deepEqual(await stillLocked.json(), { error: "Too many failed login attempts. Try again later." });

    const otherUser = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ username: "owner", password: "own" }),
    });
    assert.equal(otherUser.status, 200);
    assert.match(otherUser.headers.get("set-cookie") || "", /viewer_session_http=/);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer preserves active login locks when the failure table reaches capacity", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [
      { username: "target", passwordHash: sha256("secret"), role: "viewer" },
    ],
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const attemptLogin = (username: string) => fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ username, password: "wrong" }),
    });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await attemptLogin("target");
      assert.equal(response.status, attempt === 4 ? 429 : 401);
      await response.json();
    }

    for (let index = 0; index < 499; index += 1) {
      const response = await attemptLogin(`noise-${index}`);
      assert.equal(response.status, 401);
      await response.json();
    }

    const capacityLimited = await attemptLogin("noise-499");
    assert.equal(capacityLimited.status, 429);
    assert.match(capacityLimited.headers.get("retry-after") || "", /^\d+$/);
    assert.deepEqual(await capacityLimited.json(), { error: "Too many failed login attempts. Try again later." });

    const targetStillLocked = await attemptLogin("target");
    assert.equal(targetStillLocked.status, 429);
    assert.deepEqual(await targetStillLocked.json(), { error: "Too many failed login attempts. Try again later." });
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer accepts signed session cookies after restart and invalidates only changed users", async () => {
  const sessionSecret = "test-session-secret";
  const authUsers = [
    { username: "eagle", passwordHash: sha256("secret"), role: "viewer" as const },
    { username: "admin", passwordHash: sha256("admin"), role: "admin" as const },
  ];
  const firstViewer = createViewerServer({
    authUsers,
    host: "127.0.0.1",
    port: 0,
    sessionSecret,
  });

  await firstViewer.start();
  let cookie = "";
  try {
    const status = firstViewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const login = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ username: "eagle", password: "secret" }),
    });
    assert.equal(login.status, 200);
    cookie = login.headers.get("set-cookie") || "";
    assert.match(cookie, /viewer_session_http=[^.]+\.[^;]+/);
    assert.equal(firstViewer.status().activeSessions, 1);
  } finally {
    await firstViewer.stop();
  }

  const restartedViewer = createViewerServer({
    authUsers,
    host: "127.0.0.1",
    port: 0,
    sessionSecret,
  });
  await restartedViewer.start();
  try {
    const status = restartedViewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    assert.deepEqual(await response.json(), {
      required: true,
      authenticated: true,
      sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
      user: {
        role: "viewer",
        username: "eagle",
      },
      permissions: {
        upload: false,
        read: true,
        writeMetadata: false,
        writeRating: false,
      },
    });
    assert.equal(restartedViewer.status().activeSessions, 0);
  } finally {
    await restartedViewer.stop();
  }

  const otherUserAddedViewer = createViewerServer({
    authUsers: [
      ...authUsers,
      { username: "new-user", passwordHash: sha256("new"), role: "viewer" },
    ],
    host: "127.0.0.1",
    port: 0,
    sessionSecret,
  });
  await otherUserAddedViewer.start();
  try {
    const status = otherUserAddedViewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal((await response.json()).authenticated, true);
  } finally {
    await otherUserAddedViewer.stop();
  }

  const otherUserEditedViewer = createViewerServer({
    authUsers: [
      { username: "eagle", passwordHash: sha256("secret"), role: "viewer" },
      { username: "admin", passwordHash: sha256("changed-admin"), role: "editor" },
    ],
    host: "127.0.0.1",
    port: 0,
    sessionSecret,
  });
  await otherUserEditedViewer.start();
  try {
    const status = otherUserEditedViewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal((await response.json()).authenticated, true);
  } finally {
    await otherUserEditedViewer.stop();
  }

  const otherUserDeletedViewer = createViewerServer({
    authUsers: [{ username: "eagle", passwordHash: sha256("secret"), role: "viewer" }],
    host: "127.0.0.1",
    port: 0,
    sessionSecret,
  });
  await otherUserDeletedViewer.start();
  try {
    const status = otherUserDeletedViewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal((await response.json()).authenticated, true);
  } finally {
    await otherUserDeletedViewer.stop();
  }

  const roleChangedViewer = createViewerServer({
    authUsers: [
      { username: "eagle", passwordHash: sha256("secret"), role: "editor" },
      { username: "admin", passwordHash: sha256("admin"), role: "admin" },
    ],
    host: "127.0.0.1",
    port: 0,
    sessionSecret,
  });
  await roleChangedViewer.start();
  try {
    const status = roleChangedViewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal((await response.json()).authenticated, false);
  } finally {
    await roleChangedViewer.stop();
  }

  const userChangedViewer = createViewerServer({
    authUsers: [
      { username: "eagle-renamed", passwordHash: sha256("secret"), role: "viewer" },
      { username: "admin", passwordHash: sha256("admin"), role: "admin" },
    ],
    host: "127.0.0.1",
    port: 0,
    sessionSecret,
  });
  await userChangedViewer.start();
  try {
    const status = userChangedViewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal((await response.json()).authenticated, false);
  } finally {
    await userChangedViewer.stop();
  }

  const passwordChangedViewer = createViewerServer({
    authUsers: [
      { username: "eagle", passwordHash: sha256("changed"), role: "viewer" },
      { username: "admin", passwordHash: sha256("admin"), role: "admin" },
    ],
    host: "127.0.0.1",
    port: 0,
    sessionSecret,
  });
  await passwordChangedViewer.start();
  try {
    const status = passwordChangedViewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal((await response.json()).authenticated, false);
  } finally {
    await passwordChangedViewer.stop();
  }
});

test("createViewerServer rejects signed session cookies when the session secret changes", async () => {
  const authUsers = [
    { username: "eagle", passwordHash: sha256("secret"), role: "viewer" as const },
  ];
  const firstViewer = createViewerServer({
    authUsers,
    host: "127.0.0.1",
    port: 0,
    sessionSecret: "first-secret",
  });

  await firstViewer.start();
  let cookie = "";
  try {
    const status = firstViewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    cookie = await loginCookie(origin, "eagle", "secret");
  } finally {
    await firstViewer.stop();
  }

  const restartedViewer = createViewerServer({
    authUsers,
    host: "127.0.0.1",
    port: 0,
    sessionSecret: "second-secret",
  });
  await restartedViewer.start();
  try {
    const status = restartedViewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal((await response.json()).authenticated, false);
  } finally {
    await restartedViewer.stop();
  }
});

test("createViewerServer rejects signed session cookies longer than the configured max age", async () => {
  const sessionSecret = "test-session-secret";
  const authUsers = [
    { username: "eagle", passwordHash: sha256("secret"), role: "viewer" as const },
  ];
  const firstViewer = createViewerServer({
    authUsers,
    host: "127.0.0.1",
    port: 0,
    sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
    sessionSecret,
  });

  await firstViewer.start();
  let cookie = "";
  try {
    const status = firstViewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    cookie = await loginCookie(origin, "eagle", "secret");
  } finally {
    await firstViewer.stop();
  }

  const shortenedViewer = createViewerServer({
    authUsers,
    host: "127.0.0.1",
    port: 0,
    sessionMaxAgeSeconds: 24 * 60 * 60,
    sessionSecret,
  });
  await shortenedViewer.start();
  try {
    const status = shortenedViewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/auth/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal((await response.json()).authenticated, false);
  } finally {
    await shortenedViewer.stop();
  }
});

test("createViewerServer expires cookie sessions server side", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
  });
  const originalNow = Date.now;

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const login = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ username: "eagle", password: "secret" }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie") || "";
    assert.match(cookie, /Max-Age=604800/);
    assert.equal(viewer.status().activeSessions, 1);

    Date.now = () => originalNow() + 8 * 24 * 60 * 60 * 1000;
    const expired = await fetch(`${origin}/api/auth/status`, {
      headers: { Cookie: cookie },
    });

    assert.deepEqual(await expired.json(), {
      required: true,
      authenticated: false,
      sessionMaxAgeSeconds: 7 * 24 * 60 * 60,
      user: null,
      permissions: {
        upload: false,
        read: false,
        writeMetadata: false,
        writeRating: false,
      },
    });
    assert.equal(viewer.status().activeSessions, 0);

    Date.now = originalNow;
    const nextLogin = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ username: "eagle", password: "secret" }),
    });
    assert.equal(nextLogin.status, 200);
    assert.equal(viewer.status().activeSessions, 1);
  } finally {
    Date.now = originalNow;
    await viewer.stop();
  }
});

test("createViewerServer uses configured session max age for login cookies", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    sessionMaxAgeSeconds: 2 * 24 * 60 * 60,
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const login = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ username: "eagle", password: "secret" }),
    });

    assert.equal(login.status, 200);
    assert.match(login.headers.get("set-cookie") || "", /Max-Age=172800/);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer serves HTTPS and marks session cookies Secure", async () => {
  const { certPath, keyPath } = await writeTlsFixture("viewer");
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    httpsEnabled: true,
    httpsCertPath: certPath,
    httpsKeyPath: keyPath,
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `https://127.0.0.1:${status.port}`;
    const login = await httpsJson(`${origin}/api/auth/login`, {
      method: "POST",
      headers: { Origin: origin },
      body: { username: "eagle", password: "secret" },
    });

    assert.equal(login.status, 200);
    const rawSetCookie = login.headers["set-cookie"];
    const setCookies = Array.isArray(rawSetCookie) ? rawSetCookie.map(String) : [String(rawSetCookie || "")];
    const setCookie = setCookies.find((cookie) => cookie.startsWith("viewer_session=")) || "";
    assert.match(setCookie, /viewer_session=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Secure/);
    assert.ok(setCookies.some((cookie) => cookie.startsWith("viewer_session_http=") && cookie.includes("Max-Age=0")));

    const authenticated = await httpsJson(`${origin}/api/auth/status`, {
      headers: { Cookie: setCookie },
    });
    assert.equal(authenticated.status, 200);
    assert.equal((authenticated.body as { authenticated?: boolean }).authenticated, true);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer returns 400 for invalid JSON request bodies", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/connect`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: `http://127.0.0.1:${status.port}`,
      },
      body: "{",
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "Invalid JSON body" });
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer returns 413 for oversized JSON request bodies", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/connect`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: `http://127.0.0.1:${status.port}`,
      },
      body: JSON.stringify({ payload: "x".repeat(1024 * 1024) }),
    });

    assert.equal(response.status, 413);
    assertSecurityHeaders(response.headers);
    assert.deepEqual(await response.json(), { error: "Request body is too large" });
  } finally {
    await viewer.stop();
  }
});

test("resolveDefaultPublicDir prefers Vite output when running from source", () => {
  const existingDist = (path: string) => path === "/repo/dist/public";
  assert.equal(resolveDefaultPublicDir("/repo/plugin/service", existingDist), "/repo/dist/public");
  assert.equal(resolveDefaultPublicDir("/repo/dist/plugin/service", existingDist), "/repo/dist/public");
  assert.equal(resolveDefaultPublicDir("/repo/plugin/service", () => false), "/repo/public");
});

test("serveStatic rejects sibling paths that only share the public directory prefix", async () => {
  const { serveStatic } = require("../dist/.generated/plugin-service/static.cjs");
  const root = join(tmpdir(), `eagle-media-preview-server-static-${Date.now()}`);
  const publicDir = join(root, "public");
  const siblingDir = join(root, "public-evil");
  await mkdir(publicDir, { recursive: true });
  await mkdir(siblingDir, { recursive: true });
  await writeFile(join(publicDir, "index.html"), "ok");
  await writeFile(join(siblingDir, "secret.txt"), "secret");

  let status = 0;
  let body = "";
  const res = {
    writeHead(nextStatus: number) {
      status = nextStatus;
    },
    end(nextBody = "") {
      body = String(nextBody);
    },
  };

  await serveStatic("/../public-evil/secret.txt", res, publicDir);

  assert.equal(status, 403);
  assert.deepEqual(JSON.parse(body), { error: "Forbidden" });
});

test("serveStatic handles file open races without an unhandled stream error", async () => {
  const { serveStatic } = require("../dist/.generated/plugin-service/static.cjs");
  const publicDir = join(tmpdir(), `eagle-media-preview-server-static-race-${Date.now()}`);
  await mkdir(publicDir, { recursive: true });
  await writeFile(join(publicDir, "index.html"), "ok");

  let status = 0;
  let body = "";
  let finishResponse: (() => void) | undefined;
  const responseFinished = new Promise<void>((resolve) => {
    finishResponse = resolve;
  });
  const res = {
    destroyed: false,
    headersSent: false,
    once() {},
    off() {},
    writeHead(nextStatus: number) {
      status = nextStatus;
      this.headersSent = true;
    },
    end(nextBody = "") {
      body = String(nextBody);
      finishResponse?.();
    },
    destroy(error: Error) {
      throw error;
    },
  };

  await serveStatic(
    "/index.html",
    res,
    publicDir,
    () => createReadStream(join(publicDir, "removed-before-open.html")),
  );
  await responseFinished;

  assert.equal(status, 500);
  assert.deepEqual(JSON.parse(body), { error: "Unable to read static file" });
});

test("media streams close their source file when the client disconnects", async () => {
  const { pipeMediaStream } = require("../dist/.generated/plugin-service/media.cjs");
  const root = join(tmpdir(), `eagle-media-preview-server-stream-close-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const filePath = join(root, "large.bin");
  await writeFile(filePath, Buffer.alloc(2 * 1024 * 1024));
  const response = new PassThrough() as PassThrough & { writeHead: (status: number) => void };
  response.writeHead = () => {};

  const stream = pipeMediaStream(filePath, undefined, response, 200, {});
  const streamClosed = once(stream, "close");
  await once(stream, "open");
  response.destroy();
  await streamClosed;

  assert.equal(stream.destroyed, true);
  assert.equal(stream.closed, true);
});

test("createViewerServer serves static shell with browser hardening headers", async () => {
  const publicDir = join(tmpdir(), `eagle-media-preview-server-public-${Date.now()}`);
  await mkdir(publicDir, { recursive: true });
  await writeFile(join(publicDir, "index.html"), "<!doctype html><html><body>viewer</body></html>");
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    publicDir,
    viewerPassword: "",
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/`);

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-security-policy") || "", /default-src 'self'/);
    assert.match(response.headers.get("content-security-policy") || "", /style-src 'self' 'sha256-47DEQpj8HBSa\+\/TImW\+5JCeuQeRkm5NMpJWZG3hSuFU=' 'sha256-CIxDM5jnsGiKqXs2v7NKCY5MzdR9gu6TtiMJrDw29AY='/);
    assert.doesNotMatch(response.headers.get("content-security-policy") || "", /style-src[^;]*'unsafe-inline'/);
    assert.match(response.headers.get("content-security-policy") || "", /frame-ancestors 'self'/);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("permissions-policy"), "camera=(), geolocation=(), microphone=()");
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer reports a port conflict as an error state", async () => {
  const first = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
  });
  await first.start();

  const conflict = createViewerServer({
    host: "127.0.0.1",
    port: first.status().port,
    viewerPassword: "",
  });

  await assert.rejects(() => conflict.start(), /EADDRINUSE|already in use/);
  assert.equal(conflict.status().state, "error");

  await first.stop();
});

test("createViewerServer serves the login shell publicly and protects APIs with cookie sessions", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
  });

  await viewer.start();
  const status = viewer.status();
  const rootUrl = `http://127.0.0.1:${status.port}/`;
  const origin = `http://127.0.0.1:${status.port}`;

  const shell = await fetch(rootUrl);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get("www-authenticate"), null);

  const denied = await fetch(`${origin}/api/items`, {
    headers: {
      Authorization: `Basic ${Buffer.from("eagle:secret").toString("base64")}`,
    },
  });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("www-authenticate"), null);
  assert.deepEqual(await denied.json(), { error: "Authentication required" });

  const cookie = await loginCookie(origin, "eagle", "secret");
  const allowed = await fetch(`${origin}/api/auth/status`, {
    headers: { Cookie: cookie },
  });
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json()).authenticated, true);

  await viewer.stop();
});

test("createViewerServer does not expose library switching or library history", async () => {
  const calls: string[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [{ username: "owner", passwordHash: sha256("own"), role: "admin" }],
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/Users/me/A.library", name: "A" };
      },
      async libraryHistory() {
        calls.push("libraryHistory");
        return ["/Users/me/A.library", "/Users/me/B.library"];
      },
      async switchLibrary(libraryPath: string) {
        calls.push(`switchLibrary:${libraryPath}`);
        return {};
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const adminCookie = await loginCookie(origin, "owner", "own");

    // The plugin lists no libraries (it serves the one open in Eagle), and never Eagle's history.
    const libraries = await fetch(`${origin}/api/libraries`, { headers: { Cookie: adminCookie } });
    assert.equal(libraries.status, 200);
    assert.deepEqual(await libraries.json(), { libraries: [] });

    const switched = await fetch(`${origin}/api/library/switch`, {
      method: "POST",
      headers: {
        Cookie: adminCookie,
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ libraryPath: "/Users/me/B.library" }),
    });
    assert.equal(switched.status, 404);
    assert.deepEqual(calls, []);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer keeps the Eagle API connection fixed and hides library paths", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [{ username: "owner", passwordHash: sha256("own"), role: "admin" }],
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/Users/me/A.library", name: "A" };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;
    const adminCookie = await loginCookie(origin, "owner", "own");

    const connected = await fetch(`${origin}/api/connect`, {
      method: "POST",
      headers: {
        Cookie: adminCookie,
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ host: "192.168.1.20", port: "41596", token: "secret" }),
    });
    assert.equal(connected.status, 200);
    const connectedBody = await connected.json();
    assert.deepEqual(connectedBody.app, { version: "1.0.0" });
    assert.equal(connectedBody.library.name, "A");
    assert.match(connectedBody.library.id, /^[A-Za-z0-9_-]{16}$/);

    const health = await fetch(`${origin}/api/health`, { headers: { Cookie: adminCookie } });
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.library.name, "A");
    assert.equal(healthBody.library.id, connectedBody.library.id);
    assert.equal(JSON.stringify(healthBody).includes("/Users/me"), false);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer only serves the library when Eagle has a shared library open", async () => {
  let openLibrary = "/Users/me/Shared.library";
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    sharedLibraries: ["/Users/me/Shared.library"],
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: openLibrary, name: openLibrary.includes("Shared") ? "Shared" : "Private" };
      },
      async folders() {
        return { items: [{ id: "F1", name: "Folder" }], total: 1, offset: 0, limit: 1 };
      },
      async itemById() {
        throw new Error("item lookup must not run for unshared libraries");
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;

    const shared = await fetch(`${origin}/api/folders`);
    assert.equal(shared.status, 200);
    const sharedHealth = await (await fetch(`${origin}/api/health`)).json();
    assert.equal(sharedHealth.libraryStatus, "shared");
    assert.equal(sharedHealth.library.name, "Shared");

    openLibrary = "/Users/me/Private.library";
    viewer.notifyLibraryChanged();

    const folders = await fetch(`${origin}/api/folders`);
    assert.equal(folders.status, 503);
    assert.deepEqual(await folders.json(), { error: "The library open in Eagle is not shared", code: "LIBRARY_NOT_SHARED" });

    const connect = await fetch(`${origin}/api/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: "{}",
    });
    assert.equal(connect.status, 503);

    const file = await fetch(`${origin}/file/ITEM1`);
    assert.equal(file.status, 503);

    const health = await fetch(`${origin}/api/health`);
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.libraryStatus, "not_shared");
    assert.equal(healthBody.library, null);
    assert.deepEqual(healthBody.app, { version: "1.0.0" });

    openLibrary = "/Users/me/Shared.library";
    viewer.notifyLibraryChanged();
    assert.equal((await fetch(`${origin}/api/folders`)).status, 200);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer limits a shared library to its users on every request", async () => {
  let openLibrary = "/Users/me/Family.library";
  const entries: Array<Record<string, unknown>> = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [
      { username: "alice", passwordHash: sha256("a"), role: "viewer" },
      { username: "bob", passwordHash: sha256("b"), role: "viewer" },
      { username: "owner", passwordHash: sha256("o"), role: "admin" },
    ],
    sharedLibraries: ["/Users/me/Family.library", "/Users/me/Work.library"],
    libraryUserRules: [{ path: "/Users/me/Family.library", users: ["alice"] }],
    accessLog: { record: (entry: Record<string, unknown>) => entries.push(entry), touch() {} },
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: openLibrary, name: openLibrary.includes("Family") ? "Family" : "Work" };
      },
      async folders() {
        return { items: [{ id: "F1", name: "Folder" }], total: 1, offset: 0, limit: 1 };
      },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookieFor = async (username: string, password: string) => (await loginCookie(origin, username, password)).split(";")[0];
    const alice = await cookieFor("alice", "a");
    // bob may sign in, but the open library is not shared with him.
    const bob = await cookieFor("bob", "b");
    const owner = await cookieFor("owner", "o");
    const connect = (cookie: string) => fetch(`${origin}/api/connect`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Cookie: cookie }, body: "{}" });

    assert.equal((await connect(alice)).status, 200);
    assert.equal((await connect(owner)).status, 200);
    const denied = await connect(bob);
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error: "Your account can't open the library that is open in Eagle", code: "LIBRARY_FORBIDDEN" });
    assert.equal((await fetch(`${origin}/api/folders`, { headers: { Cookie: bob } })).status, 403);
    assert.equal((await fetch(`${origin}/file/ITEM1`, { headers: { Cookie: bob } })).status, 403);
    const bobHealth = await (await fetch(`${origin}/api/health`, { headers: { Cookie: bob } })).json();
    assert.equal(bobHealth.libraryStatus, "forbidden");
    assert.equal(bobHealth.library, null);
    assert.equal((await fetch(`${origin}/api/health`, { headers: { Cookie: bob } })).headers.get("x-library-id"), null);
    // Before sign-in nobody learns who may open the library.
    assert.equal((await (await fetch(`${origin}/api/library-status`)).json()).libraryStatus, "shared");
    assert.equal((await (await fetch(`${origin}/api/library-status`, { headers: { Cookie: bob } })).json()).libraryStatus, "forbidden");

    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    // bob was refused several times above; the same refusal is logged once per interval.
    assert.deepEqual(entries.filter((entry) => entry.event === "library_denied").map((entry) => [entry.user, entry.status]), [["bob", 403]]);

    // A session outlives a library switch, so the check follows the library open now.
    openLibrary = "/Users/me/Work.library";
    viewer.notifyLibraryChanged();
    assert.equal((await connect(bob)).status, 200);
    openLibrary = "/Users/me/Family.library";
    viewer.notifyLibraryChanged();
    assert.equal((await connect(bob)).status, 403);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer never answers from a library Eagle switched to before the plugin heard of it", async () => {
  // Eagle has switched to Secret, but the plugin hasn't been told yet and still holds Work's info
  // (cached for a few seconds). What Eagle reads now comes from Secret, which alice may not open.
  let openLibrary = "/Users/me/Work.library";
  const tempDir = await mkdtemp(join(tmpdir(), "eagle-switch-"));
  const secretFile = join(tempDir, "secret.jpg");
  await writeFile(secretFile, "secret bytes");
  const inSecret = () => openLibrary.includes("Secret");
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [
      { username: "alice", passwordHash: sha256("a"), role: "viewer" },
      { username: "owner", passwordHash: sha256("o"), role: "admin" },
    ],
    sharedLibraries: ["/Users/me/Work.library", "/Users/me/Secret.library"],
    libraryUserRules: [{ path: "/Users/me/Secret.library", users: ["owner"] }],
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: openLibrary, name: inSecret() ? "Secret" : "Work" };
      },
      async listItems() {
        return [{ id: inSecret() ? "S1" : "W1", name: inSecret() ? "secret-plan" : "work-note" }];
      },
      async folders() {
        return { items: [{ id: "F1", name: inSecret() ? "secret-folder" : "work-folder" }], total: 1, offset: 0, limit: 1 };
      },
      async itemById(id: string) {
        return inSecret() ? { id, ext: "jpg", filePath: secretFile } : { id, ext: "jpg" };
      },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const alice = (await loginCookie(origin, "alice", "a")).split(";")[0];
    const health = await fetch(`${origin}/api/health`, { headers: { Cookie: alice } });
    const workId = health.headers.get("x-library-id");
    assert.ok(workId);
    const headers = { Cookie: alice, "X-Library-Id": workId };

    const before = await fetch(`${origin}/api/items?offset=0&limit=10`, { headers });
    assert.equal(before.status, 200);
    assert.match(await before.text(), /work-note/);

    for (const route of ["/api/items?offset=0&limit=10", "/api/folders", "/file/S1"]) {
      // Work is open and known to the plugin; then Eagle switches without telling it yet.
      openLibrary = "/Users/me/Work.library";
      viewer.notifyLibraryChanged();
      assert.equal((await fetch(`${origin}/api/health`, { headers: { Cookie: alice } })).headers.get("x-library-id"), workId);
      openLibrary = "/Users/me/Secret.library";
      const response = await fetch(`${origin}${route}${route.startsWith("/file/") ? `?library=${workId}` : ""}`, { headers });
      const body = await response.text();
      assert.equal(response.status, 409, `${route}: ${body}`);
      assert.doesNotMatch(body, /secret/, route);
      // The id of a library alice may not open is never handed out.
      assert.equal(response.headers.get("x-library-id"), null, route);
    }
  } finally {
    await viewer.stop();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("createViewerServer tells nothing through errors from a library Eagle switched to before the plugin heard of it", async () => {
  // As above, but reading Secret fails or finds no file: neither the error nor a 404 may reach alice.
  let openLibrary = "/Users/me/Work.library";
  const inSecret = () => openLibrary.includes("Secret");
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [
      { username: "alice", passwordHash: sha256("a"), role: "viewer" },
      { username: "owner", passwordHash: sha256("o"), role: "admin" },
    ],
    sharedLibraries: ["/Users/me/Work.library", "/Users/me/Secret.library"],
    libraryUserRules: [{ path: "/Users/me/Secret.library", users: ["owner"] }],
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: openLibrary, name: inSecret() ? "Secret" : "Work" };
      },
      async folders() {
        if (inSecret()) throw new Error("secret-folder is locked");
        return { items: [], total: 0, offset: 0, limit: 0 };
      },
      async itemById(id: string) {
        return { id, ext: "jpg", filePath: `/nonexistent/${inSecret() ? "secret" : "work"}-${id}.jpg` };
      },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const alice = (await loginCookie(origin, "alice", "a")).split(";")[0];
    const workId = (await fetch(`${origin}/api/health`, { headers: { Cookie: alice } })).headers.get("x-library-id");
    assert.ok(workId);
    const headers = { Cookie: alice, "X-Library-Id": workId };

    // Without a switch, the same requests fail as usual.
    assert.equal((await fetch(`${origin}/file/MISSING?library=${workId}`, { headers })).status, 404);

    for (const route of ["/api/folders", `/file/MISSING?library=${workId}`]) {
      openLibrary = "/Users/me/Work.library";
      viewer.notifyLibraryChanged();
      assert.equal((await fetch(`${origin}/api/health`, { headers: { Cookie: alice } })).headers.get("x-library-id"), workId);
      openLibrary = "/Users/me/Secret.library";
      const response = await fetch(`${origin}${route}`, { headers });
      const body = await response.text();
      assert.equal(response.status, 409, `${route}: ${body}`);
      assert.doesNotMatch(body, /secret/, route);
      assert.equal(response.headers.get("x-library-id"), null, route);
    }
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer reports library sharing publicly without naming the library", async () => {
  let openLibrary = "/Users/me/Shared.library";
  let libraryInfoCalls = 0;
  const eagleClient = {
    async appInfo() {
      return { version: "1.0.0" };
    },
    async libraryInfo() {
      libraryInfoCalls += 1;
      if (!openLibrary) throw new Error("offline");
      return { path: openLibrary, name: "Secret Name" };
    },
  };
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [{ username: "owner", passwordHash: sha256("own"), role: "admin" }],
    sharedLibraries: ["/Users/me/Shared.library"],
    eagleClient,
  });
  const unrestricted = createViewerServer({ host: "127.0.0.1", port: 0, eagleClient });

  await viewer.start();
  await unrestricted.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const shared = await fetch(`${origin}/api/library-status`);
    assert.equal(shared.status, 200);
    assert.deepEqual(await shared.json(), { libraryStatus: "shared" });

    openLibrary = "/Users/me/Private.library";
    viewer.notifyLibraryChanged();
    const notShared = await fetch(`${origin}/api/library-status`);
    const notSharedText = await notShared.text();
    assert.deepEqual(JSON.parse(notSharedText), { libraryStatus: "not_shared" });
    assert.equal(notSharedText.includes("Secret Name"), false);

    openLibrary = "";
    viewer.notifyLibraryChanged();
    assert.deepEqual(await (await fetch(`${origin}/api/library-status`)).json(), { libraryStatus: null });

    const callsBefore = libraryInfoCalls;
    const unrestrictedStatus = await fetch(`http://127.0.0.1:${unrestricted.status().port}/api/library-status`);
    assert.deepEqual(await unrestrictedStatus.json(), { libraryStatus: "shared" });
    assert.equal(libraryInfoCalls, callsBefore);
  } finally {
    await viewer.stop();
    await unrestricted.stop();
  }
});

test("createViewerServer drops an answer when Eagle switches libraries while the request is in progress", async () => {
  let open = { path: "/Users/me/Shared.library", name: "Shared" };
  let release: () => void = () => {};
  let started: () => void = () => {};
  const folderRequestStarted = new Promise<void>((resolve) => { started = resolve; });
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    sharedLibraries: ["/Users/me/Shared.library"],
    sessionSecret: "fixed-test-secret",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return open;
      },
      async folders() {
        started();
        await new Promise<void>((resolve) => { release = resolve; });
        return { items: [{ id: "F1", name: `folder of ${open.name}` }], total: 1, offset: 0, limit: 1 };
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const sharedId = (await (await globalThis.fetch(`${origin}/api/health`)).json()).library.id;
    const pending = globalThis.fetch(`${origin}/api/folders`, { headers: { "X-Library-Id": sharedId } });
    await folderRequestStarted;
    open = { path: "/Users/me/Private.library", name: "Private" };
    viewer.notifyLibraryChanged();
    release();

    const response = await pending;
    const text = await response.text();
    assert.equal(response.status, 409);
    assert.deepEqual(JSON.parse(text), { error: "The library open in Eagle has changed", code: "LIBRARY_CHANGED" });
    assert.equal(text.includes("Private"), false);
    assert.notEqual(response.headers.get("x-library-id"), libraryIdFor("fixed-test-secret", "/Users/me/Private.library"), "the refusal never names the unshared library");
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer never sends the id of an unshared library", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    sharedLibraries: ["/Users/me/Shared.library"],
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/Users/me/Private.library", name: "Private" };
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const responses = [
      await globalThis.fetch(`${origin}/api/health`),
      await globalThis.fetch(`${origin}/api/folders`, { headers: { "X-Library-Id": "guess" } }),
      await globalThis.fetch(`${origin}/api/connect`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: "{}" }),
      await globalThis.fetch(`${origin}/file/ITEM1?library=guess`),
    ];
    assert.deepEqual(responses.map((response) => response.status), [200, 503, 503, 503]);
    assert.deepEqual(responses.map((response) => response.headers.get("x-library-id")), [null, null, null, null]);
    const health = await responses[0].json();
    assert.equal(health.libraryStatus, "not_shared");
    assert.equal(health.library, null);
  } finally {
    await viewer.stop();
  }
});

for (const route of ["/api/folders", "/file/ITEM1"]) {
  test(`createViewerServer refuses ${route} when Eagle switches while the request is being admitted`, async () => {
    const root = join(tmpdir(), `eagle-media-preview-server-admit-${Date.now()}`);
    await mkdir(root, { recursive: true });
    const filePath = join(root, "private.jpg");
    await writeFile(filePath, "private-file");
    const shared = { path: "/Users/me/Shared.library", name: "Shared" };
    const unshared = { path: "/Users/me/Private.library", name: "Private" };
    let open = unshared;
    let switchAfterNextRead = false;
    let viewer: ReturnType<typeof createViewerServer>;
    viewer = createViewerServer({
      host: "127.0.0.1",
      port: 0,
      sharedLibraries: [shared.path],
      sessionSecret: "fixed-test-secret",
      eagleClient: {
        async appInfo() {
          return { version: "1.0.0" };
        },
        async libraryInfo() {
          const current = open;
          if (switchAfterNextRead) {
            switchAfterNextRead = false;
            // Eagle reports the shared library, then switches to the unshared one right away.
            queueMicrotask(() => {
              open = unshared;
              viewer.notifyLibraryChanged();
            });
          }
          return current;
        },
        async folders() {
          return { items: [{ id: "F1", name: `folder of ${open.name}` }], total: 1, offset: 0, limit: 1 };
        },
        async itemById(id: string) {
          return { data: [{ id, filePath }] };
        },
      },
    });

    await viewer.start();
    try {
      const origin = `http://127.0.0.1:${viewer.status().port}`;
      // The real id of the unshared library, as a client could have learned it earlier.
      const { createHmac } = await import("node:crypto");
      const { libraryPathKey } = require("../dist/.generated/plugin-service/libraryAccess.cjs");
      const guessedId = createHmac("sha256", "fixed-test-secret").update(libraryPathKey(unshared.path)).digest("base64url").slice(0, 16);
      open = shared;
      viewer.notifyLibraryChanged();
      switchAfterNextRead = true;
      const separator = route.includes("?") ? "&" : "?";
      const response = await globalThis.fetch(`${origin}${route}${route.startsWith("/file/") ? `${separator}library=${guessedId}` : ""}`, {
        headers: route.startsWith("/api/") ? { "X-Library-Id": guessedId } : {},
      });
      const text = await response.text();
      assert.notEqual(response.status, 200);
      assert.equal(text.includes("Private"), false);
      assert.equal(text.includes("private-file"), false);
    } finally {
      await viewer.stop();
    }
  });
}

test("createViewerServer does not reveal an unshared library through a held-back /api/connect body", async () => {
  let open = { path: "/Users/me/Shared.library", name: "Shared" };
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    sharedLibraries: ["/Users/me/Shared.library"],
    sessionSecret: "fixed-test-secret",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return open;
      },
    },
  });

  await viewer.start();
  try {
    const { port } = viewer.status();
    const origin = `http://127.0.0.1:${port}`;
    const unsharedId = libraryIdFor("fixed-test-secret", "/Users/me/Private.library");
    for (const notify of [true, false]) {
      open = { path: "/Users/me/Shared.library", name: "Shared" };
      viewer.notifyLibraryChanged();
      // Headers first; the body follows only after Eagle has switched to the unshared library.
      const response = await new Promise<{ status: number; body: string; libraryId: string }>((resolve, reject) => {
        const request = httpRequest({ host: "127.0.0.1", port, path: "/api/connect", method: "POST", headers: { "Content-Type": "application/json", Origin: origin } }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8"), libraryId: String(res.headers["x-library-id"] || "") }));
        });
        request.on("error", reject);
        request.flushHeaders();
        setTimeout(() => {
          open = { path: "/Users/me/Private.library", name: "PRIVATE_LIBRARY_NAME" };
          if (notify) viewer.notifyLibraryChanged();
          request.end("{}");
        }, 100);
      });
      // Without the notification the server still sees the shared library (cached for up to 3s)
      // and may answer with it; either way the unshared library is never named.
      if (notify) assert.notEqual(response.status, 200);
      assert.equal(response.body.includes("PRIVATE_LIBRARY_NAME"), false, `notify=${notify}`);
      assert.equal(response.body.includes(unsharedId), false, `notify=${notify}`);
      assert.notEqual(response.libraryId, unsharedId, `notify=${notify}`);
    }
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer re-checks the open library right before a write", async () => {
  let open = { path: "/Users/me/Shared.library", name: "Shared" };
  const writes: string[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    sharedLibraries: ["/Users/me/Shared.library"],
    sessionSecret: "fixed-test-secret",
    authUsers: [{ username: "editor", passwordHash: sha256("secret"), role: "editor" }],
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return open;
      },
      async updateItemStar(id: string, star: number) {
        writes.push(`${open.name}:${id}:${star}`);
        return { id, star };
      },
    },
  });

  await viewer.start();
  try {
    const { port } = viewer.status();
    const origin = `http://127.0.0.1:${port}`;
    const cookie = await loginCookie(origin, "editor", "secret");
    const sharedId = (await (await globalThis.fetch(`${origin}/api/health`, { headers: { Cookie: cookie } })).json()).library.id;
    // The client sends the headers, holds the body until Eagle has switched, then sends it.
    const response = await new Promise<{ status: number; body: string; libraryId: string }>((resolve, reject) => {
      const request = httpRequest({
        host: "127.0.0.1",
        port,
        path: "/api/items/ITEM1/star",
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin, Cookie: cookie, "X-Library-Id": sharedId },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8"), libraryId: String(res.headers["x-library-id"] || "") }));
      });
      request.on("error", reject);
      request.flushHeaders();
      setTimeout(() => {
        open = { path: "/Users/me/Private.library", name: "Private" };
        viewer.notifyLibraryChanged();
        request.end(JSON.stringify({ star: 5 }));
      }, 100);
    });

    assert.equal(response.status, 409);
    assert.deepEqual(JSON.parse(response.body), { error: "The library open in Eagle has changed", code: "LIBRARY_CHANGED" });
    assert.notEqual(response.libraryId, libraryIdFor("fixed-test-secret", "/Users/me/Private.library"), "the refusal never names the unshared library");
    assert.deepEqual(writes, []);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer does not stream media after Eagle switches libraries mid-request", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-switch-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const filePath = join(root, "asset.jpg");
  await writeFile(filePath, "shared-file");
  let open = { path: "/Users/me/Shared.library", name: "Shared" };
  let viewer: ReturnType<typeof createViewerServer>;
  viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return open;
      },
      async itemById(id: string) {
        // Eagle switches while the item is being resolved.
        open = { path: "/Users/me/Other.library", name: "Other" };
        viewer.notifyLibraryChanged();
        return { data: [{ id, filePath }] };
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const response = await globalThis.fetch(`${origin}/file/ITEM1${await libraryQuery(origin)}`, {
      headers: { "If-Modified-Since": "Thu, 01 Jan 2099 00:00:00 GMT" },
    });
    assert.equal(response.status, 409);
    assert.equal((await response.text()).includes("shared-file"), false);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer refuses pinned media requests while the open library cannot be confirmed", async () => {
  let eagleUp = true;
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        if (!eagleUp) throw new Error("offline");
        return { path: "/Users/me/A.library", name: "A" };
      },
      async itemById() {
        throw new Error("item lookup must not run");
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const query = await libraryQuery(origin);
    eagleUp = false;
    viewer.notifyLibraryChanged();
    const response = await fetch(`${origin}/file/ITEM1${query}`);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "Unable to reach Eagle API" });
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer tags API responses with the open library id", async () => {
  let openLibrary = "/Users/me/A.library";
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: openLibrary, name: "Library" };
      },
      async folders() {
        return { items: [], total: 0, offset: 0, limit: 0 };
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const first = await fetch(`${origin}/api/folders`);
    const firstId = first.headers.get("x-library-id");
    assert.match(firstId || "", /^[A-Za-z0-9_-]{16}$/);
    const health = await (await fetch(`${origin}/api/health`)).json();
    assert.equal(health.library.id, firstId);

    openLibrary = "/Users/me/B.library";
    viewer.notifyLibraryChanged();
    const second = await fetch(`${origin}/api/folders`);
    assert.notEqual(second.headers.get("x-library-id"), firstId);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer requires library requests to name the open library", async () => {
  let openLibrary = "/Users/me/A.library";
  const itemLookups: string[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: openLibrary, name: "Library" };
      },
      async folders() {
        return { items: [], total: 0, offset: 0, limit: 0 };
      },
      async itemById(id: string) {
        itemLookups.push(id);
        return { data: [{ id, filePath: "/nonexistent" }] };
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const connect = await fetch(`${origin}/api/connect`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: "{}" });
    const connectedId = (await connect.json()).library.id;

    assert.equal((await fetch(`${origin}/api/folders`, { headers: { "X-Library-Id": connectedId } })).status, 200);

    openLibrary = "/Users/me/B.library";
    viewer.notifyLibraryChanged();

    const pinnedFetch = await fetch(`${origin}/api/folders`, { headers: { "X-Library-Id": connectedId } });
    assert.equal(pinnedFetch.status, 409);
    assert.deepEqual(await pinnedFetch.json(), { error: "The library open in Eagle has changed", code: "LIBRARY_CHANGED" });
    assert.notEqual(pinnedFetch.headers.get("x-library-id"), connectedId);

    const pinnedThumb = await fetch(`${origin}/api/items/ITEM1/thumb?library=${connectedId}`);
    assert.equal(pinnedThumb.status, 409);
    const pinnedFile = await fetch(`${origin}/file/ITEM1?library=${connectedId}`);
    assert.equal(pinnedFile.status, 409);
    assert.deepEqual(itemLookups, []);

    const unpinnedFile = await globalThis.fetch(`${origin}/file/ITEM1`);
    assert.equal(unpinnedFile.status, 400);
    assert.deepEqual(await unpinnedFile.json(), { error: "A library id is required for library requests", code: "LIBRARY_REQUIRED" });
    for (const path of ["/file/ITEM1/name.png", "/api/items/ITEM1/thumb", "/api/items/ITEM1/file", "/api/folders", "/api/items"]) {
      assert.equal((await globalThis.fetch(`${origin}${path}`)).status, 400, path);
    }
    assert.deepEqual(itemLookups, [], "library requests check the library before looking up the item");
    assert.equal((await fetch(`${origin}/api/health`, { headers: { "X-Library-Id": connectedId } })).status, 200);
    const reconnect = await fetch(`${origin}/api/connect`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "X-Library-Id": connectedId }, body: "{}" });
    assert.equal(reconnect.status, 200);
  } finally {
    await viewer.stop();
  }
});

test("media revalidation preserves the one-hour cache and checks access before returning 304", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-cache-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const filePath = join(root, "asset.jpg");
  const modified = new Date("2026-01-01T00:00:00.789Z");
  await writeFile(filePath, "demo-file");
  await utimes(filePath, modified, modified);
  let openLibrary = root;
  const viewer = createViewerServer({
    host: "127.0.0.1", port: 0,
    authUsers: [{ username: "owner", passwordHash: sha256("own"), role: "admin" }],
    sharedLibraries: [root],
    eagleClient: {
      async appInfo() { return { version: "1.0.0" }; },
      async libraryInfo() { return { path: openLibrary, name: "Test Library" }; },
      async itemById(id: string) { return { data: [{ id, filePath, thumbnailPath: filePath }] }; },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = await loginCookie(origin, "owner", "own");
    const health = await (await fetch(`${origin}/api/health`, { headers: { Cookie: cookie } })).json();
    const paths = ["/file/ITEM1", "/api/items/ITEM1/file", "/api/items/ITEM1/thumb"];
    const headers = { Cookie: cookie, "X-Library-Id": health.library.id };
    const lastModified = modified.toUTCString();
    for (const path of paths) {
      const url = `${origin}${path}`;
      const initial = await fetch(url, { headers });
      assert.equal(initial.status, 200);
      assert.equal(initial.headers.get("cache-control"), "private, max-age=3600");
      assert.equal(initial.headers.get("last-modified"), lastModified);
      assert.equal(await initial.text(), "demo-file");
      for (const method of ["GET", "HEAD"]) {
        const response = await fetch(url, { method, headers: { ...headers, "If-Modified-Since": lastModified } });
        assert.equal(response.status, 304, `${method} ${path}`);
        assert.equal(response.headers.get("cache-control"), "private, max-age=3600");
        assert.equal(response.headers.get("last-modified"), lastModified);
        assert.equal(response.headers.get("content-length"), null);
        assert.equal(await response.text(), "");
      }
      const conditionalHeaders: Record<string, string>[] = [
        { "If-Modified-Since": "invalid" },
        { "If-Modified-Since": "Wed, 31 Dec 2025 00:00:00 GMT" },
        { "If-Modified-Since": lastModified, "If-None-Match": '"unknown"' },
      ];
      for (const conditional of conditionalHeaders) {
        const response = await fetch(url, { headers: { ...headers, ...conditional } });
        assert.equal(response.status, 200);
        assert.equal(await response.text(), "demo-file");
      }
      const range = await fetch(url, { headers: { ...headers, Range: "bytes=0-3" } });
      assert.equal(range.status, 206);
      assert.equal(range.headers.get("content-range"), "bytes 0-3/9");
      assert.equal(await range.text(), "demo");
      const conditionalRange = await fetch(url, { headers: { ...headers, Range: "bytes=0-3", "If-Modified-Since": lastModified } });
      assert.equal(conditionalRange.status, 304);
      assert.equal(conditionalRange.headers.get("content-range"), null);
      assert.equal(await conditionalRange.text(), "");
      const unauthorized = await fetch(url, { headers: { "X-Library-Id": health.library.id, "If-Modified-Since": lastModified } });
      assert.equal(unauthorized.status, 401);
      await unauthorized.text();
    }
    await writeFile(filePath, "updated-file");
    const updated = new Date(modified.getTime() + 2000);
    await utimes(filePath, updated, updated);
    const changed = await fetch(`${origin}${paths[0]}`, { headers: { ...headers, "If-Modified-Since": lastModified } });
    assert.equal(changed.status, 200);
    assert.equal(changed.headers.get("last-modified"), updated.toUTCString());
    assert.equal(await changed.text(), "updated-file");
    openLibrary = join(root, "Private.library");
    viewer.notifyLibraryChanged();
    for (const path of paths) {
      const denied = await fetch(`${origin}${path}`, { headers: { ...headers, "If-Modified-Since": updated.toUTCString() } });
      assert.equal(denied.status, 503);
      assert.equal((await denied.json()).code, "LIBRARY_NOT_SHARED");
    }
    const logout = await fetch(`${origin}/api/auth/logout`, { method: "POST", headers: { Cookie: cookie, Origin: origin } });
    assert.equal(logout.status, 200);
    await logout.text();
    for (const path of paths) {
      const expired = await fetch(`${origin}${path}`, { headers: { ...headers, "If-Modified-Since": updated.toUTCString() } });
      assert.equal(expired.status, 401);
      await expired.text();
    }
  } finally {
    await viewer.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("media revalidation uses an ETag so a replacement with an older timestamp is still sent", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-etag-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const filePath = join(root, "asset.jpg");
  const modified = new Date("2026-01-01T00:00:00.789Z");
  await writeFile(filePath, "demo-file");
  await utimes(filePath, modified, modified);
  const viewer = createViewerServer({
    host: "127.0.0.1", port: 0,
    eagleClient: {
      async appInfo() { return { version: "1.0.0" }; },
      async libraryInfo() { return { path: root, name: "Test Library" }; },
      async itemById(id: string) { return { data: [{ id, filePath }] }; },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const health = await (await fetch(`${origin}/api/health`)).json();
    const url = `${origin}/api/items/ITEM1/file?library=${health.library.id}`;
    const initial = await fetch(url);
    const etag = initial.headers.get("etag") || "";
    assert.match(etag, /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    await initial.text();

    for (const noneMatch of [etag, etag.replace(/^W\//, ""), `"other", ${etag}`, "*"]) {
      const response = await fetch(url, { headers: { "If-None-Match": noneMatch } });
      assert.equal(response.status, 304, noneMatch);
      assert.equal(response.headers.get("etag"), etag);
      assert.equal(await response.text(), "");
    }
    const range = await fetch(url, { headers: { "If-None-Match": etag, Range: "bytes=0-3" } });
    assert.equal(range.status, 304);
    await range.text();

    // If-Range needs a strong validator, which this server cannot offer, so every If-Range
    // (even the exact Last-Modified) drops the Range, including an unsatisfiable one.
    const lastModified = modified.toUTCString();
    for (const ifRange of [lastModified, "Wed, 31 Dec 2025 00:00:00 GMT", "invalid", etag, etag.replace(/^W\//, "")]) {
      for (const rangeHeader of ["bytes=0-3", "bytes=500-600"]) {
        const full = await fetch(url, { headers: { Range: rangeHeader, "If-Range": ifRange } });
        assert.equal(full.status, 200, `${ifRange} ${rangeHeader}`);
        assert.equal(full.headers.get("content-range"), null);
        assert.equal(await full.text(), "demo-file");
      }
    }
    const plainRange = await fetch(url, { headers: { Range: "bytes=0-3" } });
    assert.equal(plainRange.status, 206);
    assert.equal(await plainRange.text(), "demo");

    // A date later than the server clock is invalid, so the file is sent in full.
    const future = await fetch(url, { headers: { "If-Modified-Since": "Thu, 01 Jan 2099 00:00:00 GMT" } });
    assert.equal(future.status, 200);
    assert.equal(await future.text(), "demo-file");

    // Same second-precision Last-Modified, older mtime, different content and size.
    await writeFile(filePath, "replaced-file");
    const older = new Date(modified.getTime() - 500);
    await utimes(filePath, older, older);
    const replaced = await fetch(url, { headers: { "If-None-Match": etag, "If-Modified-Since": modified.toUTCString() } });
    assert.equal(replaced.status, 200);
    assert.notEqual(replaced.headers.get("etag"), etag);
    assert.equal(await replaced.text(), "replaced-file");

    // Resuming the old copy with its date must not mix old and new bytes, even though the
    // replacement's Last-Modified is the same second.
    assert.equal(replaced.headers.get("last-modified"), modified.toUTCString());
    const resumed = await fetch(url, { headers: { Range: "bytes=4-", "If-Range": modified.toUTCString() } });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.headers.get("content-range"), null);
    assert.equal(await resumed.text(), "replaced-file");
  } finally {
    await viewer.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("createViewerServer serves direct file routes from /file/:id", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const filePath = join(root, "asset.jpg");
  await writeFile(filePath, "demo-file");

  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: root, name: "Test Library" };
      },
      async itemById(id: string) {
        return {
          data: [{ id, filePath }],
        };
      },
    },
  });

  await viewer.start();
  const status = viewer.status();
  const response = await fetch(`http://127.0.0.1:${status.port}/file/ITEM123${await libraryQuery(`http://127.0.0.1:${status.port}`)}`);

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "demo-file");

  await viewer.stop();
});

test("createViewerServer falls back to the library original when Eagle reports noThumbnail and a stale file path", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-original-fallback-${Date.now()}`);
  const itemId = "ML3OU9S3PAJRO";
  const itemDir = join(root, "images", `${itemId}.info`);
  await mkdir(itemDir, { recursive: true });
  await writeFile(join(itemDir, "metadata.json"), "{}");
  await writeFile(join(itemDir, "Shimiko.png"), "original-image");

  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: root, name: "Test Library" };
      },
      async itemById() {
        return {
          data: [{
            id: itemId,
            name: "Shimiko",
            ext: "png",
            width: 841,
            height: 1280,
            size: 772197,
            noThumbnail: true,
            filePath: join(root, "stale", "Shimiko.png"),
          }],
        };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/file/${itemId}${await libraryQuery(`http://127.0.0.1:${status.port}`)}`);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(await response.text(), "original-image");
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer rejects direct file routes that resolve to a directory", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-directory-${Date.now()}`);
  await mkdir(root, { recursive: true });

  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: root, name: "Test Library" };
      },
      async itemById(id: string) {
        return {
          data: [{ id, filePath: root }],
        };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/file/DIR123${await libraryQuery(`http://127.0.0.1:${status.port}`)}`);

    assert.equal(response.status, 404);
    assertSecurityHeaders(response.headers);
    assert.deepEqual(await response.json(), { error: "Media file is unavailable" });
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer rejects direct file routes that resolve to a missing file without leaking the path", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-missing-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const filePath = join(root, "missing.jpg");

  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: root, name: "Test Library" };
      },
      async itemById(id: string) {
        return {
          data: [{ id, filePath }],
        };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/file/MISSING123${await libraryQuery(`http://127.0.0.1:${status.port}`)}`);

    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "Media file is unavailable" });
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer serves text and markdown direct file routes inline as raw text", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-text-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const filePath = join(root, "notes.md");
  await writeFile(filePath, "# demo\n\nplain markdown");

  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: root, name: "Test Library" };
      },
      async itemById(id: string) {
        return {
          data: [{ id, filePath }],
        };
      },
    },
  });

  await viewer.start();
  const status = viewer.status();
  const response = await fetch(`http://127.0.0.1:${status.port}/file/TEXT123${await libraryQuery(`http://127.0.0.1:${status.port}`)}`);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(response.headers.get("content-disposition"), "inline");
  assert.equal(await response.text(), "# demo\n\nplain markdown");

  await viewer.stop();
});

test("createViewerServer prevents active library files from executing in the viewer origin", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-active-content-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const files = {
    html: join(root, "page.html"),
    js: join(root, "script.js"),
    svg: join(root, "image.svg"),
  };
  await Promise.all([
    writeFile(files.html, '<script src="/file/js"></script>'),
    writeFile(files.js, 'fetch("/api/library/switch", { method: "POST" })'),
    writeFile(files.svg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
  ]);

  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: root, name: "Test Library" };
      },
      async itemById(id: keyof typeof files) {
        return { data: [{ id, filePath: files[id] }] };
      },
    },
  });

  await viewer.start();
  try {
    const { port } = viewer.status();
    const query = await libraryQuery(`http://127.0.0.1:${port}`);
    const [htmlResponse, jsResponse, svgResponse] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/file/html${query}`),
      fetch(`http://127.0.0.1:${port}/file/js${query}`),
      fetch(`http://127.0.0.1:${port}/file/svg${query}`),
    ]);

    assert.equal(htmlResponse.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(jsResponse.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(svgResponse.headers.get("content-type"), "image/svg+xml");
    for (const response of [htmlResponse, jsResponse, svgResponse]) {
      assert.equal(response.headers.get("content-security-policy"), "sandbox");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    }
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer uses Eagle item extension as a PDF MIME fallback", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-pdf-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const filePath = join(root, "original");
  await writeFile(filePath, "%PDF-1.1\n%%EOF\n");

  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: root, name: "Test Library" };
      },
      async itemById(id: string) {
        return {
          data: [{ id, filePath, name: "sample", ext: "pdf" }],
        };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/file/PDF123/sample.pdf${await libraryQuery(`http://127.0.0.1:${status.port}`)}`);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/pdf");
    assert.match(response.headers.get("content-security-policy") || "", /frame-ancestors 'self'/);
    assert.doesNotMatch(response.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
    assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.match(response.headers.get("content-disposition") || "", /^inline;/);
    assert.match(response.headers.get("content-disposition") || "", /filename="sample\.pdf"/);
    assert.equal(await response.text(), "%PDF-1.1\n%%EOF\n");
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer reads InternetShortcut files for url previews", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-url-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const filePath = join(root, "shortcut.url");
  await writeFile(filePath, "[InternetShortcut]\nURL=https://example.test/shortcut\n");

  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: root, name: "Test Library" };
      },
      async itemById(id: string) {
        return {
          data: [{ id, filePath, name: "shortcut", ext: "url" }],
        };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/items/URL123/url-preview`);

    assert.equal(response.status, 200);
    assertSecurityHeaders(response.headers);
    assert.deepEqual(await response.json(), { url: "https://example.test/shortcut" });
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer reads UTF-16LE InternetShortcut files for url previews", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-url-utf16-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const filePath = join(root, "shortcut.url");
  await writeFile(filePath, Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from("[InternetShortcut]\r\nURL=https://example.test/utf16\r\n", "utf16le"),
  ]));

  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: root, name: "Test Library" };
      },
      async itemById(id: string) {
        return {
          data: [{ id, filePath, name: "shortcut", ext: "url" }],
        };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/items/URL123/url-preview`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { url: "https://example.test/utf16" });
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer forwards repeated tag filters to item listing", async () => {
  const calls: ItemListOptions[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async listItems(options: ItemListOptions) {
        calls.push(options);
        return { items: [], total: 0, offset: 0, limit: 30 };
      },
      async searchItems() {
        throw new Error("searchItems should not be used when tag filters are present");
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/items?q=cat&tags=photo&tags=favorite`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { items: [], total: 0, offset: 0, limit: 30 });
    assert.deepEqual(calls[0].tags, ["photo", "favorite"]);
    assert.equal(calls[0].keywords, "cat");
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer forwards untagged item menu filter to Eagle", async () => {
  const calls: ItemListOptions[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async listItems(options: ItemListOptions) {
        calls.push(options);
        return { items: [{ id: "untagged", tags: [] }], total: 1, offset: 0, limit: 30 };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/items?folderId=__untagged__`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { items: [{ id: "untagged", tags: [] }], total: 1, offset: 0, limit: 30 });
    assert.ok(!calls[0].folderId);
    assert.equal(calls[0].isUntagged, true);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer bounds item list limit and offset before forwarding to Eagle", async () => {
  const calls: ItemListOptions[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async listItems(options: ItemListOptions) {
        calls.push(options);
        return { items: [], total: 0 };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const origin = `http://127.0.0.1:${status.port}`;

    await fetch(`${origin}/api/items?limit=999999&offset=999999999`);
    await fetch(`${origin}/api/items?limit=-20&offset=-10`);
    await fetch(`${origin}/api/items?limit=abc&offset=abc`);
    await fetch(`${origin}/api/items?limit=30abc&offset=10abc`);
    await fetch(`${origin}/api/items?limit=30.5&offset=10.5`);

    assert.equal(calls[0].limit, 1000);
    assert.equal(calls[0].offset, 1000000);
    assert.equal(calls[1].limit, 1);
    assert.equal(calls[1].offset, 0);
    assert.equal(calls[2].limit, 30);
    assert.equal(calls[2].offset, 0);
    assert.equal(calls[3].limit, 30);
    assert.equal(calls[3].offset, 0);
    assert.equal(calls[4].limit, 30);
    assert.equal(calls[4].offset, 0);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer bounds search item limit and offset before forwarding to Eagle", async () => {
  const calls: ItemListOptions[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async searchItems(options: ItemListOptions) {
        calls.push(options);
        return { items: [], total: 0 };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/items?q=cat&limit=5000&offset=5000000`);

    assert.equal(response.status, 200);
    assert.equal(calls[0].limit, 1000);
    assert.equal(calls[0].offset, 1000000);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer serves cached item types for the current library", async () => {
  let scans = 0;
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async itemExtensions() {
        scans += 1;
        return [{ ext: "jpg", count: 3 }, { ext: "mp4", count: 1 }];
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const first = await fetch(`http://127.0.0.1:${status.port}/api/item-types`);
    const second = await fetch(`http://127.0.0.1:${status.port}/api/item-types`);

    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { complete: true, items: [{ ext: "jpg", count: 3 }, { ext: "mp4", count: 1 }] });
    assert.equal(second.status, 200);
    assert.equal(scans, 1);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer keeps no item types read from a library Eagle switched to before the plugin heard of it", async () => {
  let openLibrary = "/Users/me/Work.library";
  const inSecret = () => openLibrary.includes("Secret");
  let releaseScan = null as (() => void) | null;
  let clock = 0;
  const now = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => now() + clock);
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [
      { username: "alice", passwordHash: sha256("a"), role: "viewer" },
      { username: "owner", passwordHash: sha256("o"), role: "admin" },
    ],
    sharedLibraries: ["/Users/me/Work.library", "/Users/me/Secret.library"],
    libraryUserRules: [{ path: "/Users/me/Secret.library", users: ["owner"] }],
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: openLibrary, name: inSecret() ? "Secret" : "Work" };
      },
      async itemExtensions({ onProgress }: { onProgress?: (items: Array<{ count: number; ext: string }>) => void }) {
        if (releaseScan === null) {
          // Pages read while Secret is open, before the plugin hears of the switch.
          await new Promise<void>((resolve) => { releaseScan = resolve; });
        }
        const items = inSecret() ? [{ ext: "secretext", count: 7 }] : [{ ext: "jpg", count: 3 }];
        onProgress?.(items);
        return items;
      },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const alice = (await loginCookie(origin, "alice", "a")).split(";")[0];
    const workId = (await fetch(`${origin}/api/health`, { headers: { Cookie: alice } })).headers.get("x-library-id");
    assert.ok(workId);
    const headers = { Cookie: alice, "X-Library-Id": workId };
    const backToWork = async () => {
      openLibrary = "/Users/me/Work.library";
      clock += 10_000; // the plugin's library info expires, still without a switch notice
    };

    // A scan starts in Work; Eagle switches to Secret while it runs and back before anyone is told.
    const pending = fetch(`${origin}/api/item-types`, { headers });
    while (!releaseScan) await new Promise((resolve) => setTimeout(resolve, 5));
    openLibrary = "/Users/me/Secret.library";
    releaseScan!();
    const during = await pending;
    assert.equal(during.status, 409);
    assert.doesNotMatch(await during.text(), /secretext/);
    await backToWork();
    const afterScan = await fetch(`${origin}/api/item-types`, { headers });
    assert.equal(afterScan.status, 200);
    assert.doesNotMatch(await afterScan.text(), /secretext/);

    // Asked while Secret is open: refused, and no scan of Secret is kept for Work.
    openLibrary = "/Users/me/Secret.library";
    const refused = await fetch(`${origin}/api/item-types?folderId=F1`, { headers });
    assert.equal(refused.status, 409);
    await backToWork();
    const afterRefused = await fetch(`${origin}/api/item-types?folderId=F1`, { headers });
    assert.equal(afterRefused.status, 200);
    assert.doesNotMatch(await afterRefused.text(), /secretext/);
  } finally {
    vi.restoreAllMocks();
    await viewer.stop();
  }
});

test("createViewerServer keeps no item types when a slow library check found another library", async () => {
  // The check after the Secret pages is slow; Eagle is back in Work when the scan finishes, so the
  // final check alone would pass. It must wait for the slow one, which saw Secret.
  let openLibrary = "/Users/me/Work.library";
  const inSecret = () => openLibrary.includes("Secret");
  let releaseScan = null as (() => void) | null;
  let finishScan = null as (() => void) | null;
  let answerSlowCheck = null as (() => void) | null;
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [
      { username: "alice", passwordHash: sha256("a"), role: "viewer" },
      { username: "owner", passwordHash: sha256("o"), role: "admin" },
    ],
    sharedLibraries: ["/Users/me/Work.library", "/Users/me/Secret.library"],
    libraryUserRules: [{ path: "/Users/me/Secret.library", users: ["owner"] }],
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        const info = { path: openLibrary, name: inSecret() ? "Secret" : "Work" };
        if (inSecret() && !answerSlowCheck) await new Promise<void>((resolve) => { answerSlowCheck = resolve; });
        return info;
      },
      async itemExtensions({ onProgress }: { onProgress?: (items: Array<{ count: number; ext: string }>) => void }) {
        await new Promise<void>((resolve) => { releaseScan = resolve; });
        onProgress?.([{ ext: "secretext", count: 7 }]);
        await new Promise<void>((resolve) => { finishScan = resolve; });
        return [{ ext: "secretext", count: 7 }];
      },
    },
  });
  await viewer.start();
  const waitFor = async (ready: () => unknown) => {
    while (!ready()) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const alice = (await loginCookie(origin, "alice", "a")).split(";")[0];
    const workId = (await fetch(`${origin}/api/health`, { headers: { Cookie: alice } })).headers.get("x-library-id");
    assert.ok(workId);
    const headers = { Cookie: alice, "X-Library-Id": workId };

    const first = fetch(`${origin}/api/item-types`, { headers });
    await waitFor(() => releaseScan);
    openLibrary = "/Users/me/Secret.library";
    releaseScan!();
    await waitFor(() => answerSlowCheck);
    openLibrary = "/Users/me/Work.library";
    await waitFor(() => finishScan);
    finishScan!();
    // While the slow check is still held, the scan answers as unfinished, without what it read.
    for (const response of [await first, await fetch(`${origin}/api/item-types`, { headers })]) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { complete: false, items: [] });
    }
    answerSlowCheck!();
    const after = await fetch(`${origin}/api/item-types`, { headers });
    assert.doesNotMatch(await after.text(), /secretext/);
  } finally {
    answerSlowCheck?.();
    await viewer.stop();
  }
});

test("createViewerServer answers a slow item type scan with the extensions found so far", async () => {
  let scans = 0;
  let finishScan: (items: Array<{ count: number; ext: string }>) => void = () => {};
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      itemExtensions({ onProgress }: { onProgress?: (items: Array<{ count: number; ext: string }>) => void } = {}) {
        scans += 1;
        onProgress?.([{ ext: "jpg", count: 1000 }]);
        return new Promise((resolve) => {
          finishScan = resolve;
        });
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const partial = await fetch(`http://127.0.0.1:${status.port}/api/item-types`);
    assert.deepEqual(await partial.json(), { complete: false, items: [{ ext: "jpg", count: 1000 }] });

    const pending = fetch(`http://127.0.0.1:${status.port}/api/item-types`);
    finishScan([{ ext: "jpg", count: 1000 }, { ext: "pdf", count: 2 }]);
    assert.deepEqual(await (await pending).json(), { complete: true, items: [{ ext: "jpg", count: 1000 }, { ext: "pdf", count: 2 }] });
    assert.equal(scans, 1);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer scans the item types of the requested folder only", async () => {
  const scopes: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async itemExtensions({ folderId, isUnfiled, isUntagged }: { folderId?: string; isUnfiled?: boolean; isUntagged?: boolean } = {}) {
        scopes.push({ folderId, isUnfiled, isUntagged });
        return [{ ext: folderId || (isUnfiled ? "unfiled" : isUntagged ? "untagged" : "all"), count: 1 }];
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const types = async (query: string) => (await (await fetch(`${origin}/api/item-types${query}`)).json()).items;
    assert.deepEqual(await types("?folderId=F1"), [{ ext: "F1", count: 1 }]);
    assert.deepEqual(await types("?folderId=__uncategorized__"), [{ ext: "unfiled", count: 1 }]);
    assert.deepEqual(await types("?folderId=__untagged__"), [{ ext: "untagged", count: 1 }]);
    assert.deepEqual(await types(""), [{ ext: "all", count: 1 }]);
    // Each folder keeps its own cached scan.
    assert.deepEqual(await types("?folderId=F1"), [{ ext: "F1", count: 1 }]);
    assert.deepEqual(scopes, [
      { folderId: "F1", isUnfiled: false, isUntagged: false },
      { folderId: "", isUnfiled: true, isUntagged: false },
      { folderId: "", isUnfiled: false, isUntagged: true },
      { folderId: "", isUnfiled: false, isUntagged: false },
    ]);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer stops a folder's item type scan once it is dropped from the cache", async () => {
  const stops = new Map<string, () => boolean>();
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      itemExtensions({ folderId, shouldStop }: { folderId?: string; shouldStop?: () => boolean } = {}) {
        stops.set(String(folderId), shouldStop!);
        // Never finishes, like a scan of a very large folder.
        return new Promise(() => {});
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    // 33 folders: one more than the cache keeps, so the first folder's scan is dropped.
    await Promise.all(Array.from({ length: 33 }, (_, i) => fetch(`${origin}/api/item-types?folderId=F${i}`).then((res) => res.json())));
    assert.equal(stops.size, 33);
    const stopped = [...stops.entries()].filter(([, shouldStop]) => shouldStop()).map(([folderId]) => folderId);
    assert.equal(stopped.length, 1);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer keeps no item types read across a library switch", async () => {
  const scans: Array<{ finish: (items: Array<{ count: number; ext: string }>) => void; shouldStop: () => boolean }> = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/A.library", name: "A" };
      },
      itemExtensions({ onProgress, shouldStop }: { onProgress?: (items: Array<{ count: number; ext: string }>) => void; shouldStop?: () => boolean } = {}) {
        onProgress?.([{ ext: "jpg", count: 1000 }]);
        return new Promise((resolve) => {
          scans.push({ finish: resolve, shouldStop: shouldStop! });
        });
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    assert.deepEqual(await (await fetch(`${origin}/api/item-types?folderId=F1`)).json(), { complete: false, items: [{ ext: "jpg", count: 1000 }] });
    // Library A is switched away from and back while its scan runs; the rest of the scan read B.
    viewer.notifyLibraryChanged();
    assert.equal(scans[0].shouldStop(), true);
    scans[0].finish([{ ext: "mp4", count: 5 }]);
    await new Promise((resolve) => setTimeout(resolve, 10));

    // A starts over instead of answering with B's extensions.
    const pending = fetch(`${origin}/api/item-types?folderId=F1`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(scans.length, 2);
    scans[1].finish([{ ext: "jpg", count: 1200 }]);
    assert.deepEqual(await (await pending).json(), { complete: true, items: [{ ext: "jpg", count: 1200 }] });
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer serves the tag overview and tag covers", async () => {
  const coverTags: string[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async tagOverview() {
        return { tags: [{ name: "tree", imageCount: 1 }], groups: [], starred: [] };
      },
      async tagCoverItem(tag: string) {
        coverTags.push(tag);
        return { id: "item-1", ext: "jpg" };
      },
    },
  });

  await viewer.start();
  try {
    const { port } = viewer.status();
    const overview = await fetch(`http://127.0.0.1:${port}/api/tag-overview`);
    assert.equal(overview.status, 200);
    assert.deepEqual(await overview.json(), { tags: [{ name: "tree", imageCount: 1 }], groups: [], starred: [] });

    const cover = await fetch(`http://127.0.0.1:${port}/api/tag-cover?tag=${encodeURIComponent(" tree ")}`);
    assert.equal(cover.status, 200);
    assert.deepEqual(await cover.json(), { item: { id: "item-1", ext: "jpg" } });
    assert.deepEqual(coverTags, ["tree"]);

    const missing = await fetch(`http://127.0.0.1:${port}/api/tag-cover`);
    assert.equal(missing.status, 400);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer serves tag autocomplete suggestions", async () => {
  const calls: TagListOptions[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async listTags(options: TagListOptions) {
        calls.push(options);
        return { items: [{ name: "photo", count: 12 }], total: 1, offset: 0, limit: 20 };
      },
    },
  });

  await viewer.start();
  try {
    const status = viewer.status();
    const response = await fetch(`http://127.0.0.1:${status.port}/api/tags?q=pho&limit=20`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      items: [{ name: "photo", count: 12 }],
      total: 1,
      offset: 0,
      limit: 20,
    });
    assert.deepEqual(calls[0], { query: "pho", limit: "20" });
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer writes auth and view events to the access log, and only failures of other requests", async () => {
  const entries: Array<Record<string, unknown>> = [];
  const touched: string[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    accessLog: {
      record(entry: Record<string, unknown>) {
        entries.push(entry);
      },
      touch(ip: string, user = "") {
        touched.push(`${ip}:${user}`);
      },
    },
    eagleClient: {
      async appInfo() {
        return { version: "4.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async folders() {
        return [];
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const failed = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ username: "eagle", password: "wrong" }),
    });
    assert.equal(failed.status, 401);
    const cookie = await loginCookie(origin, "eagle", "secret");
    const sessionCookie = cookie.split(/,\s*/).map((part) => part.split(";")[0]).join("; ");
    assert.equal((await fetch(`${origin}/api/folders`, { headers: { Cookie: sessionCookie } })).status, 200);
    assert.equal((await fetch(`${origin}/api/health`, { headers: { Cookie: sessionCookie } })).status, 200);
    // ITEM 1 has no file behind it, so both fetches fail; the same failure is logged once.
    await fetch(`${origin}/file/ITEM%201`, { headers: { Cookie: sessionCookie } });
    await fetch(`${origin}/file/ITEM%201`, { headers: { Cookie: sessionCookie, Range: "bytes=100-" } });
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    // Fetches that fail stay in the history without counting as views.
    assert.equal((await fetch(`${origin}/file/ITEM%202`)).status, 401);
    assert.equal((await fetch(`${origin}/api/items/ITEM%203/file`)).status, 401);
    // A later part of a video that fails is recorded too.
    assert.equal((await fetch(`${origin}/file/ITEM%204`, { headers: { Range: "bytes=100-" } })).status, 401);
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    const failedViews = entries.splice(3);
    assert.deepEqual(failedViews.map((entry) => [entry.type, entry.event, entry.status, entry.itemId]), [
      ["view", "view_failed", 401, "ITEM 2"],
      ["view", "view_failed", 401, "ITEM 3"],
      ["view", "view_failed", 401, "ITEM 4"],
    ]);

    assert.deepEqual(entries.map((entry) => [entry.type, entry.event, entry.user || "", entry.ip]), [
      ["auth", "login_failure", "eagle", "127.0.0.1"],
      ["auth", "login_success", "eagle", "127.0.0.1"],
      // ITEM 1 has no file behind it, so the fetch fails and is not a view.
      ["view", "view_failed", "eagle", "127.0.0.1"],
    ]);
    assert.equal(entries[2].itemId, "ITEM 1");
    assert.ok(touched.includes("127.0.0.1:eagle"));
    assert.ok(entries.every((entry) => !JSON.stringify(entry).includes("wrong")));
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer logs which fields an edit touched and the library, without their values", async () => {
  const entries: Array<Record<string, unknown>> = [];
  let tags = ["a"];
  let folderFailure = false;
  let itemLookups = 0;
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    allowMetadataEditing: true,
    authUsers: [{ username: "owner", passwordHash: sha256("own"), role: "admin" }],
    accessLog: { record: (entry: Record<string, unknown>) => entries.push(entry), touch() {} },
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/Users/me/Work.library", name: "Work" };
      },
      async itemById() {
        itemLookups += 1;
        return { data: [{ id: "ITEM1", tags, folders: ["F1"] }] };
      },
      async updateItemStar() {
        return { id: "ITEM1", star: 3 };
      },
      async updateItemMetadata(_id: string, patch: { tags: string[] }) {
        tags = patch.tags;
        return { id: "ITEM1", ...patch };
      },
      async folders() {
        if (folderFailure) throw new Error("Eagle is not answering");
        return [];
      },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = (await loginCookie(origin, "owner", "own")).split(";")[0];
    const health = await (await fetch(`${origin}/api/health`, { headers: { Cookie: cookie } })).json();
    const headers = { "Content-Type": "application/json", Cookie: cookie, Origin: origin, "X-Library-Id": health.library.id };
    const post = (path: string, body: unknown) => fetch(`${origin}/api/items/ITEM1/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal((await post("star", { star: 3 })).status, 200);
    // The fields named by the request, with no extra Eagle lookup between the library check and the write.
    assert.equal((await post("metadata", { tags: ["a", "secret-tag"] })).status, 200);
    assert.equal((await post("metadata", { tags: ["b"], folders: ["F2"] })).status, 200);
    assert.equal((await post("metadata", { annotation: "secret-note", url: "https://example.com/secret-url" })).status, 200);
    assert.equal(itemLookups, 0);
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    const edits = entries.filter((entry) => entry.type === "edit");
    assert.deepEqual(edits.map((entry) => [entry.event, entry.fields]), [
      ["star", ["rating"]],
      ["metadata", ["tags"]],
      ["metadata", ["tags", "folders"]],
      ["metadata", ["annotation", "url"]],
    ]);
    assert.ok(edits.every((entry) => entry.libraryId === health.library.id && entry.itemId === "ITEM1"));
    assert.equal(JSON.stringify(edits).includes("secret-tag"), false);
    assert.equal(JSON.stringify(edits).includes("secret-note"), false);
    assert.equal(JSON.stringify(edits).includes("secret-url"), false);

    // Successful browsing isn't kept; a failure is, once per interval.
    entries.length = 0;
    assert.equal((await fetch(`${origin}/api/folders`, { headers })).status, 200);
    folderFailure = true;
    for (let attempt = 0; attempt < 3; attempt += 1) await (await fetch(`${origin}/api/folders`, { headers })).text();
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].type, "browse");
    assert.equal(entries[0].libraryId, health.library.id);
    assert.ok(Number(entries[0].status) >= 500);

    // Tracking stays bounded: past the cap the oldest failure is forgotten, so it can be logged again.
    entries.length = 0;
    const failingPath = (index: number) => `${origin}/api/missing-${index}`;
    for (let index = 0; index < 1001; index += 1) await (await fetch(failingPath(index), { headers })).text();
    assert.equal(entries.length, 1001);
    await (await fetch(failingPath(1000), { headers })).text();
    assert.equal(entries.length, 1001, "a recent failure is still grouped");
    await (await fetch(failingPath(0), { headers })).text();
    assert.equal(entries.length, 1002, "the oldest failure was forgotten");
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer answers normally when the access log fails", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [{ username: "owner", passwordHash: sha256("own"), role: "admin" }],
    accessLog: {
      record() {
        throw new Error("log is broken");
      },
      touch() {
        throw new Error("log is broken");
      },
    },
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/Users/me/Work.library", name: "Work" };
      },
      async folders() {
        return [];
      },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const failed = await fetch(`${origin}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ username: "owner", password: "wrong" }) });
    assert.equal(failed.status, 401);
    const cookie = (await loginCookie(origin, "owner", "own")).split(";")[0];
    const folders = await fetch(`${origin}/api/folders`, { headers: { Cookie: cookie } });
    assert.equal(folders.status, 200);
    assert.deepEqual(await folders.json(), []);
    assert.equal((await fetch(`${origin}/api/health`, { headers: { Cookie: cookie } })).status, 200);
    assert.equal((await fetch(`${origin}/api/missing`, { headers: { Cookie: cookie } })).status, 404);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer logs a file that keeps failing once per interval", async () => {
  const entries: Array<Record<string, unknown>> = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    accessLog: { record: (entry: Record<string, unknown>) => entries.push(entry), touch() {} },
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/Users/me/Work.library", name: "Work" };
      },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const query = await libraryQuery(origin);
    for (let attempt = 0; attempt < 3; attempt += 1) await (await fetch(`${origin}/file/ITEM1${query}`)).text();
    await (await fetch(`${origin}/file/ITEM2${query}`)).text();
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    assert.deepEqual(entries.filter((entry) => entry.event === "view_failed").map((entry) => entry.itemId), ["ITEM1", "ITEM2"]);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer leaves the library id empty until a switched library is confirmed", async () => {
  const entries: Array<Record<string, unknown>> = [];
  let openLibrary = "/Users/me/A.library";
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [{ username: "owner", passwordHash: sha256("own"), role: "admin" }],
    accessLog: { record: (entry: Record<string, unknown>) => entries.push(entry), touch() {} },
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: openLibrary, name: "Library" };
      },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = (await loginCookie(origin, "owner", "own")).split(";")[0];
    const health = (path: string) => fetch(`${origin}${path}`, { headers: { Cookie: cookie } }).then((response) => response.json());
    const libraryA = (await health("/api/health")).library.id;
    const logInAgain = async () => {
      entries.length = 0;
      await loginCookie(origin, "owner", "own");
      return entries.find((entry) => entry.event === "login_success")?.libraryId;
    };
    assert.equal(await logInAgain(), libraryA);

    openLibrary = "/Users/me/B.library";
    viewer.notifyLibraryChanged();
    assert.equal(await logInAgain(), "");

    const libraryB = (await health("/api/health")).library.id;
    assert.notEqual(libraryB, libraryA);
    assert.equal(await logInAgain(), libraryB);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer logs a failed Connect once per interval, and not a successful one", async () => {
  const entries: Array<Record<string, unknown>> = [];
  let eagleUp = true;
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    accessLog: { record: (entry: Record<string, unknown>) => entries.push(entry), touch() {} },
    eagleClient: {
      async appInfo() {
        if (!eagleUp) throw new Error("Eagle is not answering");
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/Users/me/Work.library", name: "Work" };
      },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const connect = () => fetch(`${origin}/api/connect`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: "{}" });
    assert.equal((await connect()).status, 200);
    assert.equal(entries.length, 0);
    eagleUp = false;
    assert.equal((await connect()).status, 502);
    assert.equal((await connect()).status, 502);
    assert.deepEqual(entries.map((entry) => [entry.type, entry.event, entry.status]), [["browse", "connect", 502]]);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer logs a video view even when the player disconnects partway", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-log-abort-${Date.now()}`);
  const itemId = "ML3OU9S3PAJRO";
  const itemDir = join(root, "images", `${itemId}.info`);
  await mkdir(itemDir, { recursive: true });
  await writeFile(join(itemDir, "metadata.json"), "{}");
  const filePath = join(itemDir, "clip.mp4");
  // Sparse and far larger than socket buffers, so the response can't finish before the disconnect.
  await writeFile(filePath, "");
  await truncate(filePath, 512 * 1024 * 1024);
  const entries: Array<Record<string, unknown>> = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    accessLog: { record: (entry: Record<string, unknown>) => entries.push(entry), touch() {} },
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: root, name: "Test Library" };
      },
      async itemById() {
        return { data: [{ id: itemId, name: "clip", ext: "mp4", filePath }] };
      },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const url = `${origin}/file/${itemId}${await libraryQuery(origin)}`;
    const abort = new AbortController();
    const response = await fetch(url, { headers: { Range: "bytes=0-" }, signal: abort.signal });
    assert.equal(response.status, 206);
    // Logged as soon as the response starts, while it is still being sent.
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    const views = () => entries.filter((entry) => entry.type === "view");
    assert.equal(views().length, 1);
    assert.deepEqual([views()[0].ext, views()[0].size, views()[0].status], ["mp4", 512 * 1024 * 1024, 206]);
    abort.abort();
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    assert.equal(views().length, 1);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer logs the file type and size of a viewed original", async () => {
  const root = join(tmpdir(), `eagle-media-preview-server-log-media-${Date.now()}`);
  const itemId = "ML3OU9S3PAJRO";
  const itemDir = join(root, "images", `${itemId}.info`);
  await mkdir(itemDir, { recursive: true });
  await writeFile(join(itemDir, "metadata.json"), "{}");
  await writeFile(join(itemDir, "Shimiko.png"), "original-image");
  const entries: Array<Record<string, unknown>> = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    accessLog: { record: (entry: Record<string, unknown>) => entries.push(entry), touch() {} },
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: root, name: "Test Library" };
      },
      async itemById() {
        return { data: [{ id: itemId, name: "Shimiko", ext: "png", filePath: join(itemDir, "Shimiko.png") }] };
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const response = await fetch(`${origin}/file/${itemId}${await libraryQuery(origin)}`);
    assert.equal(response.status, 200);
    await response.text();
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    // A later part of the same file is not counted as another view.
    const part = await fetch(`${origin}/file/${itemId}${await libraryQuery(origin)}`, { headers: { Range: "bytes=5-" } });
    assert.equal(part.status, 206);
    await part.text();
    // Safari's two-byte probe before playback is not a view.
    const probe = await fetch(`${origin}/file/${itemId}${await libraryQuery(origin)}`, { headers: { Range: "bytes=0-1" } });
    assert.equal(probe.status, 206);
    await probe.text();
    // A HEAD probe is not a view either.
    assert.equal((await fetch(`${origin}/file/${itemId}${await libraryQuery(origin)}`, { method: "HEAD" })).status, 200);
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    assert.equal(entries.length, 1);
    const view = entries.find((entry) => entry.type === "view");
    assert.equal(view?.ext, "png");
    assert.equal(view?.size, "original-image".length);
  } finally {
    await viewer.stop();
  }
});

test("createViewerServer never takes a loopback request's address from X-Forwarded-For", async () => {
  for (const trustForwardedFor of [false, true]) {
    const entries: Array<Record<string, unknown>> = [];
    const viewer = createViewerServer({
      host: "127.0.0.1",
      port: 0,
      passwordHash: sha256("secret"),
      trustForwardedFor,
      accessLog: { record: (entry: Record<string, unknown>) => entries.push(entry), touch() {} },
    });
    await viewer.start();
    try {
      const origin = `http://127.0.0.1:${viewer.status().port}`;
      // Until the Tailscale route (S3/S4), a request with proxy headers is refused before sign-in
      // and logged with its socket address, trusted or not.
      for (const header of ["192.168.1.50, 10.0.0.1", "192.168.1.50:51234", "[2001:db8::1]:443", "2001:db8::2"]) {
        const response = await fetch(`${origin}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin, "X-Forwarded-For": header },
          body: JSON.stringify({ username: "eagle", password: "wrong" }),
        });
        assert.equal(response.status, 421);
      }
      assert.deepEqual(entries.map((entry) => [entry.event, entry.ip]), [["misdirected", "127.0.0.1"]]);
    } finally {
      await viewer.stop();
    }
  }
});

const lanIpv4 = Object.values(networkInterfaces()).flat().find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address || "";

// A device on the network: this computer's own LAN address, which the server sees as a LAN peer.
// Before the Tailscale route (S3/S4), proxy headers on a loopback request get 421 instead, so the
// block list is only reachable this way.
test.skipIf(!lanIpv4)("createViewerServer refuses blocked addresses and applies changes live", async () => {
  const entries: Array<Record<string, unknown>> = [];
  const viewer = createViewerServer({
    host: "0.0.0.0",
    port: 0,
    accessLog: { record: (entry: Record<string, unknown>) => entries.push(entry), touch() {} },
    blockedAddresses: ["198.51.100.0/24"],
    trustForwardedFor: true,
  });
  await viewer.start();
  const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
  try {
    const port = viewer.status().port;
    // 0 when the connection is dropped without an answer.
    const get = (headers: Record<string, string> = {}) => new Promise<number>((resolve) => {
      const request = httpRequest({ host: lanIpv4, port, path: "/api/auth/status", agent, headers }, (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode || 0));
      });
      request.once("error", () => resolve(0));
      request.end();
    });
    assert.equal(await get(), 200);
    // A forwarded address from a LAN peer is never believed, so it can't put the peer on the list.
    assert.equal(await get({ "X-Forwarded-For": "198.51.100.7" }), 200);
    viewer.setBlockedAddresses([lanIpv4]);
    // Open connections are dropped at once, and a new one when it connects (logged once a minute).
    assert.equal(await get(), 0);
    assert.equal(await get(), 0);
    assert.deepEqual(entries.filter((entry) => entry.event === "blocked").map((entry) => entry.ip), [lanIpv4]);
    viewer.setBlockedAddresses([]);
    assert.equal(await get(), 200);
  } finally {
    agent.destroy();
    await viewer.stop();
  }
});

function uploadViewer(addItemFromPath: (input: { folderId?: string; name: string; path: string; tags?: string[] }) => Promise<unknown>, overrides: Record<string, unknown> = {}) {
  return createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [
      { username: "ed", passwordHash: sha256("edit"), role: "editor" },
      { username: "admin", passwordHash: sha256("admin"), role: "admin" },
    ],
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      addItemFromPath,
    },
    ...overrides,
  });
}

test("uploads stream the file to disk and hand its path to Eagle", async () => {
  const added: Array<{ content: string; input: Record<string, unknown> }> = [];
  const viewer = uploadViewer(async (input) => {
    added.push({ content: await readFile(input.path, "utf8"), input });
    return undefined;
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = await loginCookie(origin, "admin", "admin");
    const query = new URLSearchParams({ name: "写真.PNG", folderId: "F1" });
    query.append("tag", "travel");
    query.append("tag", "family");
    const response = await fetch(`${origin}/api/uploads?${query}`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/octet-stream" },
      body: "image-bytes",
    });

    assert.equal(response.status, 201);
    assert.equal(added.length, 1);
    assert.equal(added[0].content, "image-bytes");
    assert.equal(added[0].input.name, "写真");
    assert.equal(added[0].input.folderId, "F1");
    assert.deepEqual(added[0].input.tags, ["travel", "family"]);
    assert.match(String(added[0].input.path), /[0-9a-f]{32}\.png$/);
    // Eagle may still read it after answering.
    assert.equal(await readFile(String(added[0].input.path), "utf8"), "image-bytes");
    await rm(String(added[0].input.path), { force: true });
  } finally {
    await viewer.stop();
  }
});

test("edits and uploads drop the item type scans, and scans right after an upload are not kept", async () => {
  let scans = 0;
  const uploadedPaths: string[] = [];
  const viewer = uploadViewer(async () => undefined, {
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async addItemFromPath(input: { path: string }) {
        uploadedPaths.push(input.path);
        return undefined;
      },
      async updateItemMetadata(id: string, patch: { tags?: string[] }) {
        return { id, tags: patch.tags };
      },
      async itemExtensions() {
        scans += 1;
        return [{ ext: "jpg", count: scans }];
      },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = await loginCookie(origin, "admin", "admin");
    const types = async () => {
      const response = await fetch(`${origin}/api/item-types?folderId=F1`, { headers: { Cookie: cookie } });
      assert.equal(response.status, 200);
      return response.json();
    };
    await types();
    await types();
    assert.equal(scans, 1);

    const edited = await fetch(`${origin}/api/items/ITEM1/metadata`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ tags: ["new"] }),
    });
    assert.equal(edited.status, 200);
    await types();
    await types();
    assert.equal(scans, 2);

    const uploaded = await fetch(`${origin}/api/uploads?${new URLSearchParams({ name: "new.png", folderId: "F1" })}`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/octet-stream" },
      body: "image-bytes",
    });
    assert.equal(uploaded.status, 201);
    // Eagle may not list the new item yet, so each request scans again for a while.
    assert.deepEqual(await types(), { complete: true, items: [{ ext: "jpg", count: 3 }] });
    assert.deepEqual(await types(), { complete: true, items: [{ ext: "jpg", count: 4 }] });
  } finally {
    await viewer.stop();
    for (const path of uploadedPaths) await rm(path, { force: true });
  }
});

test("the configured upload limit is enforced, and only users who may upload are told it", async () => {
  let calls = 0;
  const viewer = uploadViewer(async () => {
    calls += 1;
  }, { uploadMaxBytes: 4 });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const connect = async (cookie: string) => (await fetch(`${origin}/api/connect`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
      body: "{}",
    })).json() as Promise<{ uploadMaxBytes?: number }>;
    const adminCookie = await loginCookie(origin, "admin", "admin");
    assert.equal((await connect(adminCookie)).uploadMaxBytes, 4);
    assert.equal((await connect(await loginCookie(origin, "ed", "edit"))).uploadMaxBytes, undefined);

    const response = await fetch(`${origin}/api/uploads?name=a.png`, {
      method: "POST",
      headers: { Cookie: adminCookie, Origin: origin, "Content-Type": "application/octet-stream" },
      body: "12345",
    });
    assert.equal(response.status, 413);
    assert.equal(calls, 0);
  } finally {
    await viewer.stop();
  }
});

test("a request that stops sending its body is dropped, but a slow upload isn't", async () => {
  const added: string[] = [];
  const viewer = uploadViewer(async (input) => {
    added.push(input.path);
  }, { requestBodyTimeoutMs: 100 });
  await viewer.start();
  try {
    const port = viewer.status().port;
    const origin = `http://127.0.0.1:${port}`;
    const closesAfterPartialBody = (head: string) => new Promise<void>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => socket.write(`${head}\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`));
      socket.resume();
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`still open: ${head}`));
      }, 3000);
      socket.on("error", () => {});
      socket.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await closesAfterPartialBody("POST /api/auth/login HTTP/1.1");

    const cookie = await loginCookie(origin, "admin", "admin");
    const connected = await (await fetch(`${origin}/api/connect`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
      body: "{}",
    })).json() as { library: { id: string } };
    const status = await new Promise<number>((resolve, reject) => {
      const upload = httpRequest({
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/api/uploads?name=a.png",
        headers: { Cookie: cookie, Origin: origin, "Content-Length": 2, "X-Library-Id": connected.library.id },
      }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      upload.on("error", reject);
      upload.write("1");
      setTimeout(() => upload.end("2"), 300);
    });
    assert.equal(status, 201);
    assert.equal(added.length, 1);
  } finally {
    await viewer.stop();
  }
});

test("uploads older than fifteen minutes are swept while the server runs, and not after it stops", async () => {
  // Its own folder: every viewer sweeps the folder it uses, so in a full run a viewer started by
  // another test file would remove the backdated files in a shared one.
  const directory = await mkdtemp(join(tmpdir(), "emps-upload-sweep-"));
  const stamp = "sweep-test";
  const addFile = async (name: string, ageMinutes: number) => {
    const filePath = join(directory, `${stamp}-${name}`);
    await writeFile(filePath, "x");
    const time = new Date(Date.now() - ageMinutes * 60 * 1000);
    await utimes(filePath, time, time);
    return filePath;
  };
  const exists = (filePath: string) => stat(filePath).then(() => true, () => false);
  const viewer = uploadViewer(async () => {}, { uploadDirectory: directory, uploadSweepIntervalMs: 20 });
  await viewer.start();
  const recent = await addFile("recent", 14);
  const old = await addFile("old", 16);
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await exists(old), false);
    assert.equal(await exists(recent), true);

    await viewer.stop();
    const afterStop = await addFile("after-stop", 16);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await exists(afterStop), true);
    await rm(afterStop, { force: true });
  } finally {
    await viewer.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("uploads are refused for users without the permission, before reaching Eagle", async () => {
  let calls = 0;
  const add = async () => {
    calls += 1;
  };
  const viewer = uploadViewer(add);
  const openViewer = uploadViewer(add, { authUsers: [] });
  await viewer.start();
  await openViewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const upload = (headers: Record<string, string>, target = origin) => fetch(`${target}/api/uploads?name=a.png`, {
      method: "POST",
      headers: { Origin: target, ...headers },
      body: "x",
    });

    assert.equal((await upload({})).status, 401);
    assert.equal((await upload({ Cookie: await loginCookie(origin, "ed", "edit") })).status, 403);
    // Without password protection nobody has the Admin role.
    assert.equal((await upload({}, `http://127.0.0.1:${openViewer.status().port}`)).status, 403);
    const adminCookie = await loginCookie(origin, "admin", "admin");
    assert.equal((await upload({ Cookie: adminCookie, Origin: "http://evil.example" })).status, 403);
    assert.equal(calls, 0);
  } finally {
    await viewer.stop();
    await openViewer.stop();
  }
});

test("only an editor given canUpload can upload, and the setting doesn't change their session", async () => {
  const added: string[] = [];
  const passwordHash = sha256("pw");
  const users = (canUpload: boolean) => [
    { username: "editor", passwordHash, role: "editor" as const, ...(canUpload ? { canUpload: true } : {}) },
    { username: "plain", passwordHash, role: "editor" as const },
    // The flag means nothing on a viewer, even if a settings file has it.
    { username: "viewer", passwordHash, role: "viewer" as const, canUpload: true },
  ];
  const add = async (input: { path: string }) => {
    added.push(input.path);
    await rm(input.path, { force: true });
  };
  const viewer = uploadViewer(add, { authUsers: users(true), sessionSecret: "upload-permission-secret" });
  const without = uploadViewer(add, { authUsers: users(false), sessionSecret: "upload-permission-secret" });
  await viewer.start();
  await without.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const upload = (cookie: string, target = origin) => fetch(`${target}/api/uploads?name=a.png`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: target },
      body: "bytes",
    });
    const permissions = async (cookie: string, target = origin) => (await (await fetch(`${target}/api/auth/status`, { headers: { Cookie: cookie } })).json()).permissions;

    const editorCookie = await loginCookie(origin, "editor", "pw");
    assert.equal((await permissions(editorCookie)).upload, true);
    assert.equal((await upload(editorCookie)).status, 201);
    assert.equal(added.length, 1);

    for (const username of ["plain", "viewer"]) {
      const cookie = await loginCookie(origin, username, "pw");
      assert.equal((await permissions(cookie)).upload, false);
      assert.equal((await upload(cookie)).status, 403);
    }
    assert.equal(added.length, 1);

    // The same sign-in on a server where the permission was taken away: still signed in, no upload.
    const withoutOrigin = `http://127.0.0.1:${without.status().port}`;
    const status = await permissions(editorCookie, withoutOrigin);
    assert.equal(status.read, true);
    assert.equal(status.upload, false);
    assert.equal((await upload(editorCookie, withoutOrigin)).status, 403);
    assert.equal(added.length, 1);
  } finally {
    await viewer.stop();
    await without.stop();
  }
});

test("the upload permission doesn't open a library limited to other users", async () => {
  let calls = 0;
  const viewer = uploadViewer(async () => {
    calls += 1;
  }, {
    authUsers: [{ username: "ed", passwordHash: sha256("edit"), role: "editor", canUpload: true }],
    sharedLibraries: ["/tmp/Test.library"],
    libraryUserRules: [{ path: "/tmp/Test.library", users: ["someone-else"] }],
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = await loginCookie(origin, "ed", "edit");
    const response = await fetch(`${origin}/api/uploads?name=a.png`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin },
      body: "bytes",
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "LIBRARY_FORBIDDEN");
    assert.equal(calls, 0);
  } finally {
    await viewer.stop();
  }
});

test("a failed upload removes its temp file and reports Eagle's error", async () => {
  let tempPath = "";
  const viewer = uploadViewer(async (input) => {
    tempPath = input.path;
    throw new EagleRequestError(502, "Unable to reach Eagle API");
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = await loginCookie(origin, "admin", "admin");
    const response = await fetch(`${origin}/api/uploads?name=a.png`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin },
      body: "x",
    });

    assert.equal(response.status, 502);
    assert.ok(tempPath);
    await assert.rejects(() => readFile(tempPath), { code: "ENOENT" });
  } finally {
    await viewer.stop();
  }
});

test("an upload is not added when Eagle has switched libraries while it was sent", async () => {
  let calls = 0;
  let libraryPath = "/tmp/Test.library";
  const viewer = uploadViewer(async () => {
    calls += 1;
  }, {
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: libraryPath, name: "Library" };
      },
      async addItemFromPath() {
        calls += 1;
      },
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = await loginCookie(origin, "admin", "admin");
    const health = await (await globalThis.fetch(`${origin}/api/health`, { headers: { Cookie: cookie } })).json();
    const { port } = viewer.status();
    const status = await new Promise<number>((resolve, reject) => {
      const client = httpRequest({
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/api/uploads?name=a.png",
        headers: { Cookie: cookie, Origin: origin, "X-Library-Id": health.library.id, "Content-Length": 1 },
      }, (response) => {
        response.resume();
        resolve(response.statusCode || 0);
      });
      client.on("error", reject);
      client.flushHeaders();
      setTimeout(() => {
        libraryPath = "/tmp/Other.library";
        viewer.notifyLibraryChanged();
        client.end("x");
      }, 50);
    });

    assert.equal(status, 409);
    assert.equal(calls, 0);
  } finally {
    await viewer.stop();
  }
});

test("uploads are logged with their type and size, not their name", async () => {
  const entries: Array<Record<string, unknown>> = [];
  const viewer = uploadViewer(async (input) => {
    await rm(input.path, { force: true });
    return { id: "NEWITEM1" };
  }, {
    accessLog: {
      record: (entry: Record<string, unknown>) => entries.push(entry),
      touch() {},
    },
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = await loginCookie(origin, "admin", "admin");
    const response = await fetch(`${origin}/api/uploads?name=secret-name.png`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin },
      body: "12345",
    });
    assert.equal(response.status, 201);

    const entry = entries.find((candidate) => candidate.event === "upload");
    assert.equal(entry?.type, "edit");
    assert.equal(entry?.ext, "png");
    assert.equal(entry?.size, 5);
    assert.equal(entry?.itemId, "NEWITEM1");
    assert.equal(entry?.status, 201);
    assert.ok(!JSON.stringify(entries).includes("secret-name"));
  } finally {
    await viewer.stop();
  }
});

// Answers Advanced Sort's index as Eagle's item/get by ids does, from the metadata.json files of the
// library the client says is open: items in the trash and ids without metadata are left out. The
// client's own sortIndexItems, if any, wins.
function withSortIndex<T extends { libraryInfo(): Promise<unknown> }>(client: T) {
  return {
    async sortIndexItems(ids: string[]) {
      const library = (await client.libraryInfo()) as { path?: string } | null;
      const found: unknown[] = [];
      for (const id of ids) {
        let text: string;
        try {
          text = await readFile(join(String(library?.path || ""), "images", `${id}.info`, "metadata.json"), "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        const raw = JSON.parse(text);
        if (raw?.id === id && raw.isDeleted !== true) found.push(raw);
      }
      return found;
    },
    ...client,
  };
}

const DEFAULT_SORT_ITEMS: Array<Record<string, unknown> & { id: string }> = [
  { id: "A1", name: "b-file", size: 300, modificationTime: 3 },
  { id: "B2", name: "a-file", size: 100, modificationTime: 1 },
  { id: "C3", name: "c-file", size: 200, modificationTime: 2 },
];

async function createSortLibrary(items = DEFAULT_SORT_ITEMS) {
  const libraryPath = join(tmpdir(), `sort-library-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.library`);
  for (const item of items) {
    await mkdir(join(libraryPath, "images", `${item.id}.info`), { recursive: true });
    await writeFile(join(libraryPath, "images", `${item.id}.info`, "metadata.json"), JSON.stringify({ ext: "png", tags: [], folders: [], lastModified: 1, ...item }));
  }
  await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ ...Object.fromEntries(items.map((item) => [item.id, 1])), all: items.length }));
  return libraryPath;
}

test("experimental sort orders /api/items with the library index and fetches the page from Eagle", async () => {
  const libraryPath = await createSortLibrary();
  const requestedIds: string[][] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    experimentalSort: true,
    eagleClient: withSortIndex({
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: libraryPath, name: "Sort" };
      },
      async itemsByIds(ids: string[]) {
        requestedIds.push(ids);
        return ids.map((id) => ({ id }));
      },
      async listItems() {
        throw new Error("listItems should not be used once the index is ready");
      },
    }),
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const connect = await fetch(`${origin}/api/connect`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}" });
    assert.deepEqual((await connect.json()).features, { sort: true });

    const byName = await fetch(`${origin}/api/items?sort=name&offset=0&limit=30`);
    assert.equal(byName.status, 200);
    assert.deepEqual(await byName.json(), { items: [{ id: "B2" }, { id: "A1" }, { id: "C3" }], total: 3, offset: 0, limit: 30, sort: { status: "ready" } });

    // A scan is stopped by turning Advanced Sort off; viewers have no way to cancel it.
    const cancel = await fetch(`${origin}/api/sort-index/cancel`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}" });
    assert.equal(cancel.status, 404);

    const bySizeDesc = await (await fetch(`${origin}/api/items?sort=filesize&order=desc&offset=1&limit=1`)).json();
    assert.deepEqual(bySizeDesc.items, [{ id: "C3" }]);
    assert.equal(bySizeDesc.total, 3);
    assert.deepEqual(requestedIds.at(-1), ["C3"]);
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
});

test("experimental sort counts a folder's item types from the library index without scanning Eagle", async () => {
  const libraryPath = await createSortLibrary([
    { id: "A1", name: "a", ext: "jpg", folders: ["F1"] },
    { id: "B2", name: "b", ext: "png", folders: ["F1"] },
    { id: "C3", name: "c", ext: "mp4", folders: [] },
  ]);
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    experimentalSort: true,
    eagleClient: withSortIndex({
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: libraryPath, name: "Sort" };
      },
      async itemsByIds(ids: string[]) {
        return ids.map((id) => ({ id }));
      },
      async itemExtensions() {
        throw new Error("itemExtensions should not be used once the index is ready");
      },
    }),
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    // A sorted request waits for the index, so it is ready afterwards.
    assert.equal((await (await fetch(`${origin}/api/items?sort=name`)).json()).sort.status, "ready");
    assert.deepEqual(await (await fetch(`${origin}/api/item-types?folderId=F1`)).json(), {
      complete: true,
      items: [{ ext: "jpg", count: 1 }, { ext: "png", count: 1 }],
    });
    assert.deepEqual(await (await fetch(`${origin}/api/item-types?folderId=__uncategorized__`)).json(), {
      complete: true,
      items: [{ ext: "mp4", count: 1 }],
    });
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
});

test("experimental sort stops a type scan of Eagle started during the build once the index answers", async () => {
  // Large enough that the build, 1,000 items per request to Eagle at 2 requests a second, is still
  // running at the first request.
  const items = Array.from({ length: 4000 }, (_, i) => ({ id: `T${String(i).padStart(5, "0")}`, name: `n${i}`, ext: i % 2 ? "jpg" : "png" }));
  const libraryPath = await createSortLibrary(items);
  let pages = 0;
  let stopped = false;
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    experimentalSort: true,
    sortIndexWaitMs: 0,
    eagleClient: sortTestClient(() => libraryPath, {
      // A slow Eagle: one page every 50 ms, far longer than the test.
      async itemExtensions({ onProgress, shouldStop }: { onProgress?: (items: Array<{ count: number; ext: string }>) => void; shouldStop?: () => boolean } = {}) {
        for (let page = 0; page < 2000; page += 1) {
          if (page > 0 && shouldStop?.()) {
            stopped = true;
            throw new Error("The item type scan was stopped");
          }
          pages += 1;
          onProgress?.([{ ext: "jpg", count: page + 1 }]);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return [];
      },
    }),
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    // The type menu opened during the build: Eagle is scanned.
    assert.equal((await (await fetch(`${origin}/api/item-types`)).json()).complete, false);
    assert.ok(pages > 0);
    // The build takes over a second; give it room when the whole suite runs at once.
    await vi.waitFor(() => assert.equal(viewer.status().sortIndex?.status, "ready"), { timeout: 10_000 });
    // Once ready, the index answers, and the scan of Eagle stops at its next page.
    assert.deepEqual(await (await fetch(`${origin}/api/item-types`)).json(), {
      complete: true,
      items: [{ ext: "jpg", count: 2000 }, { ext: "png", count: 2000 }],
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(stopped, true);
    const pagesAfterStop = pages;
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(pages, pagesAfterStop);
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
}, 30_000);

test("experimental sort waits for a bulk index refresh without starting an Eagle type scan", async () => {
  // Even a full token bucket cannot read 6,000 items within the one-second request wait.
  const items = Array.from({ length: 6000 }, (_, i) => ({ id: `T${i}`, name: `item ${i}` }));
  const libraryPath = await createSortLibrary(items);
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    experimentalSort: true,
    eagleClient: sortTestClient(() => libraryPath, {
      async itemExtensions() {
        throw new Error("A bulk index refresh should not start a separate type scan");
      },
    }),
  });

  try {
    await viewer.start();
    await vi.waitFor(() => assert.equal(viewer.status().sortIndex?.status, "ready"), { timeout: 10_000 });
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const types = async () => {
      const response = await fetch(`${origin}/api/item-types`);
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.deepEqual(await types(), { complete: true, items: [{ ext: "png", count: 6000 }] });
    await writeFile(join(libraryPath, "images", "T0.info", "metadata.json"), JSON.stringify({ ...items[0], ext: "jpg", lastModified: 2 }));
    await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ ...Object.fromEntries(items.map(({ id }) => [id, 2])), all: items.length }));
    // Refreshes check mtime.json at most once every two seconds.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.deepEqual(await types(), { complete: false, items: [{ ext: "png", count: 6000 }] });
    await vi.waitFor(async () => assert.deepEqual(await types(), {
      complete: true,
      items: [{ ext: "jpg", count: 1 }, { ext: "png", count: 5999 }],
    }), { timeout: 10_000 });
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
}, 30_000);

test("experimental sort scans Eagle for the types of a folder not counted before a bulk index refresh", async () => {
  // Even a full token bucket cannot read 6,000 items within the one-second request wait.
  const items = Array.from({ length: 6000 }, (_, i) => ({ id: `T${i}`, name: `item ${i}` }));
  const libraryPath = await createSortLibrary(items);
  let scans = 0;
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    experimentalSort: true,
    eagleClient: sortTestClient(() => libraryPath, {
      async itemExtensions() {
        scans += 1;
        return [{ ext: "png", count: 6000 }];
      },
    }),
  });

  try {
    await viewer.start();
    await vi.waitFor(() => assert.equal(viewer.status().sortIndex?.status, "ready"), { timeout: 10_000 });
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    // A bulk edit, before any viewer counted the types: the index has no counts to stand in.
    await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ ...Object.fromEntries(items.map(({ id }) => [id, 2])), all: items.length }));
    // Refreshes check mtime.json at most once every two seconds.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.deepEqual(await (await fetch(`${origin}/api/item-types`)).json(), { complete: true, items: [{ ext: "png", count: 6000 }] });
    assert.equal(scans, 1);
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
}, 30_000);

// A named pipe stands in for a read that hangs (a NAS that stops answering): reading it blocks
// until something writes to it.
// Writes to a named pipe standing in for a stuck metadata.json, so the read waiting on it finishes.
// A non-blocking open fails (and nothing is written) when nothing is reading it.
async function releaseStalledRead(path: string, id: string) {
  const pipe = await open(path, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK).catch(() => null);
  if (!pipe) return;
  await pipe.write(JSON.stringify({ id, name: id, ext: "png", tags: [], folders: [], lastModified: 2 }));
  await pipe.close();
}

test.skipIf(process.platform === "win32")("experimental sort scans Eagle for item types once an index refresh stalls, and keeps that scan's result", async () => {
  const libraryPath = await createSortLibrary();
  const stalled = ["A1", "B2"].map((id) => ({ id, path: join(libraryPath, "images", `${id}.info`, "metadata.json") }));
  let scans = 0;
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    experimentalSort: true,
    sortIndexStallMs: 1500,
    eagleClient: sortTestClient(() => libraryPath, {
      // Eagle also lists a JPG the stuck update hasn't read yet.
      async itemExtensions() {
        scans += 1;
        return [{ ext: "jpg", count: 1 }, { ext: "png", count: 2 }];
      },
    }),
  });

  try {
    await viewer.start();
    await waitForSortIndex(() => viewer.status().sortIndex);
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const types = async () => (await fetch(`${origin}/api/item-types`)).json();
    assert.deepEqual(await types(), { complete: true, items: [{ ext: "png", count: 3 }] });
    for (const { path } of stalled) {
      await rm(path);
      execFileSync("mkfifo", [path]);
    }
    await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ A1: 2, B2: 2, C3: 1, all: 3 }));
    await new Promise((resolve) => setTimeout(resolve, 2000));
    // The update is stuck on A1 and B2: at first the earlier counts stand in, and Eagle isn't scanned.
    assert.deepEqual(await types(), { complete: false, items: [{ ext: "png", count: 3 }] });
    assert.equal(scans, 0);
    // Without progress for longer than sortIndexStallMs, Eagle is scanned instead.
    const eagleTypes = { complete: true, items: [{ ext: "jpg", count: 1 }, { ext: "png", count: 2 }] };
    assert.deepEqual(await types(), eagleTypes);
    assert.equal(scans, 1);
    // The update gets going again (A1 is read) but isn't done (B2 is still stuck): Eagle's finished
    // scan keeps answering, rather than the counts from before the update.
    await releaseStalledRead(stalled[0].path, "A1");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(await types(), eagleTypes);
    assert.equal(scans, 1);
  } finally {
    for (const { id, path } of stalled) await releaseStalledRead(path, id);
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(process.platform === "win32")("experimental sort keeps answering from a running Eagle type scan while the index refreshes", async () => {
  const libraryPath = await createSortLibrary();
  const stalledPath = join(libraryPath, "images", "A1.info", "metadata.json");
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    experimentalSort: true,
    eagleClient: sortTestClient(() => libraryPath, {
      // A slow Eagle that has found one JPG so far.
      async itemExtensions({ onProgress, shouldStop }: { onProgress?: (items: Array<{ count: number; ext: string }>) => void; shouldStop?: () => boolean } = {}) {
        onProgress?.([{ ext: "jpg", count: 1 }]);
        while (!shouldStop?.()) await new Promise((resolve) => setTimeout(resolve, 50));
        throw new Error("The item type scan was stopped");
      },
    }),
  });

  try {
    await viewer.start();
    await waitForSortIndex(() => viewer.status().sortIndex);
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const types = async () => (await fetch(`${origin}/api/item-types`)).json();
    // The index's counts are cached.
    assert.deepEqual(await types(), { complete: true, items: [{ ext: "png", count: 3 }] });
    // Eagle counts an item the index can't see, so the viewer gets Eagle's scan, still running.
    await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ A1: 1, B2: 1, C3: 1, all: 4 }));
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.deepEqual(await types(), { complete: false, items: [{ ext: "jpg", count: 1 }] });
    // An update then gets stuck: the viewer keeps what Eagle's scan found, not the index's old counts.
    await rm(stalledPath);
    execFileSync("mkfifo", [stalledPath]);
    await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ A1: 2, B2: 1, C3: 1, all: 4 }));
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.deepEqual(await types(), { complete: false, items: [{ ext: "jpg", count: 1 }] });
  } finally {
    await releaseStalledRead(stalledPath, "A1");
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
}, 30_000);

test("experimental sort scans Eagle for item types right after an upload, before mtime.json lists the item", async () => {
  const libraryPath = await createSortLibrary([{ id: "A1", name: "a", ext: "jpg", folders: ["F1"] }]);
  const uploadedPaths: string[] = [];
  let scans = 0;
  const viewer = uploadViewer(async () => undefined, {
    experimentalSort: true,
    eagleClient: withSortIndex({
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: libraryPath, name: "Sort" };
      },
      async itemsByIds(ids: string[]) {
        return ids.map((id) => ({ id }));
      },
      async addItemFromPath(input: { path: string }) {
        uploadedPaths.push(input.path);
        return undefined;
      },
      async itemExtensions() {
        scans += 1;
        // Eagle already lists the uploaded PNG; mtime.json (and so the index) does not yet.
        return [{ ext: "jpg", count: 1 }, { ext: "png", count: 1 }];
      },
    }),
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = await loginCookie(origin, "admin", "admin");
    const types = async () => (await fetch(`${origin}/api/item-types?folderId=F1`, { headers: { Cookie: cookie } })).json();
    const sorted = async () => (await (await fetch(`${origin}/api/items?sort=name&folderId=F1`, { headers: { Cookie: cookie } })).json()).sort;
    assert.deepEqual(await sorted(), { status: "ready" });
    assert.deepEqual(await types(), { complete: true, items: [{ ext: "jpg", count: 1 }] });
    assert.equal(scans, 0);

    const uploaded = await fetch(`${origin}/api/uploads?${new URLSearchParams({ name: "new.png", folderId: "F1" })}`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/octet-stream" },
      body: "image-bytes",
    });
    assert.equal(uploaded.status, 201);
    // The sorted list may still miss the new item, so the viewer must not take its types from it.
    assert.deepEqual(await sorted(), { status: "ready", complete: false });
    assert.deepEqual(await types(), { complete: true, items: [{ ext: "jpg", count: 1 }, { ext: "png", count: 1 }] });
    assert.equal(scans, 1);
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
    for (const path of uploadedPaths) await rm(path, { force: true });
  }
});

test("experimental sort scans Eagle for item types while Eagle couldn't answer the index for some items", async () => {
  const libraryPath = await createSortLibrary([
    { id: "A1", name: "a", ext: "jpg", folders: ["F1"] },
    { id: "B2", name: "b", ext: "png", folders: ["F1"] },
  ]);
  let eagleBusy = false;
  const scopes: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    experimentalSort: true,
    eagleClient: withSortIndex({
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: libraryPath, name: "Sort" };
      },
      async itemsByIds(ids: string[]) {
        return ids.map((id) => ({ id }));
      },
      async itemExtensions({ folderId }: { folderId?: string } = {}) {
        scopes.push(folderId);
        return [{ ext: "jpg", count: 1 }, { ext: "png", count: 1 }];
      },
      async sortIndexItems(ids: string[]) {
        if (eagleBusy) throw new Error("Eagle is busy");
        return withSortIndex({ libraryInfo: async () => ({ path: libraryPath }) }).sortIndexItems(ids);
      },
    }),
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    assert.equal((await (await fetch(`${origin}/api/items?sort=name`)).json()).sort.status, "ready");
    // B2 changes, but Eagle doesn't answer the index for it; the next check (2 s later) leaves it
    // unanswered, so the index can't count it.
    eagleBusy = true;
    await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ A1: 1, B2: 2, all: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 2100));
    assert.deepEqual(await (await fetch(`${origin}/api/item-types?folderId=F1`)).json(), {
      complete: true,
      items: [{ ext: "jpg", count: 1 }, { ext: "png", count: 1 }],
    });
    assert.deepEqual(scopes, ["F1"]);
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
});

test("experimental sort says when its index is missing item folders, and scans Eagle for item types", async () => {
  const libraryPath = await createSortLibrary([{ id: "A1", name: "a", ext: "jpg", folders: ["F1"] }]);
  // Eagle counts a second item whose folder isn't on disk yet.
  await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ A1: 1, B2: 1, all: 2 }));
  const scopes: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    experimentalSort: true,
    eagleClient: withSortIndex({
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: libraryPath, name: "Sort" };
      },
      async itemsByIds(ids: string[]) {
        return ids.map((id) => ({ id }));
      },
      async itemExtensions({ folderId }: { folderId?: string } = {}) {
        scopes.push(folderId);
        return [{ ext: "jpg", count: 1 }, { ext: "png", count: 1 }];
      },
    }),
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const sorted = await (await fetch(`${origin}/api/items?sort=name`)).json();
    assert.deepEqual(sorted.sort, { status: "ready", complete: false });
    assert.deepEqual((await (await fetch(`${origin}/api/item-types?folderId=F1`)).json()).items, [{ ext: "jpg", count: 1 }, { ext: "png", count: 1 }]);
    assert.deepEqual(scopes, ["F1"]);
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
});

test("without experimentalSort, /api/items ignores sort and connect lists no features", async () => {
  const calls: ItemListOptions[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    eagleClient: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async listItems(options: ItemListOptions) {
        calls.push(options);
        return { items: [], total: 0, offset: 0, limit: 30 };
      },
    },
  });

  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const connect = await fetch(`${origin}/api/connect`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}" });
    assert.equal((await connect.json()).features, undefined);
    const response = await fetch(`${origin}/api/items?sort=name`);
    assert.deepEqual(await response.json(), { items: [], total: 0, offset: 0, limit: 30 });
    assert.equal(calls.length, 1);
  } finally {
    await viewer.stop();
  }
});

const MANY_SORT_ITEMS = Array.from({ length: 300 }, (_, i) => ({ id: `N${String(i).padStart(4, "0")}`, name: `item ${i}` }));

function sortTestClient(libraryPath: () => string, overrides: Record<string, unknown> = {}) {
  return withSortIndex({
    async appInfo() {
      return { version: "1.0.0" };
    },
    async libraryInfo() {
      return { path: libraryPath(), name: "Sort" };
    },
    async itemsByIds(ids: string[]) {
      return ids.map((id) => ({ id }));
    },
    async listItems() {
      return { items: [{ id: "eagle-order" }], total: 1, offset: 0, limit: 30 };
    },
    ...overrides,
  });
}

async function postJsonTo(url: string, origin: string, body: unknown = {}, headers: Record<string, string> = {}) {
  return fetch(url, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
}

test("experimental sort answers in Eagle's order with progress until the index is ready", async () => {
  const libraryPath = await createSortLibrary(MANY_SORT_ITEMS);
  const viewer = createViewerServer({ host: "127.0.0.1", port: 0, viewerPassword: "", experimentalSort: true, sortIndexWaitMs: 0, eagleClient: sortTestClient(() => libraryPath) });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const first = await (await fetch(`${origin}/api/items?sort=name&limit=30`)).json();
    assert.equal(first.sort.status, "indexing");
    assert.equal(typeof first.sort.loaded, "number");
    assert.equal(typeof first.sort.total, "number");
    assert.deepEqual(first.items, [{ id: "eagle-order" }]);
    let ready: { items: Array<{ id: string }>; sort: { status: string }; total: number } | null = null;
    for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
      const page = await (await fetch(`${origin}/api/items?sort=name&limit=30`)).json();
      if (page.sort.status === "ready") ready = page;
      else await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(ready, "the index never became ready");
    assert.equal(ready.total, 300);
    assert.equal(ready.items[0].id, "N0000");
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
});

test("experimental sort falls back to Eagle's order when the library folder can't be read", async () => {
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    experimentalSort: true,
    eagleClient: sortTestClient(() => join(tmpdir(), `missing-${process.pid}.library`)),
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const page = await (await fetch(`${origin}/api/items?sort=name`)).json();
    assert.deepEqual(page, { items: [{ id: "eagle-order" }], total: 1, offset: 0, limit: 30, sort: { status: "failed", loaded: 0, total: 0 } });
  } finally {
    await viewer.stop();
  }
});

test("experimental sort leaves smart folders to Eagle", async () => {
  const libraryPath = await createSortLibrary();
  const calls: unknown[] = [];
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    viewerPassword: "",
    experimentalSort: true,
    eagleClient: sortTestClient(() => libraryPath, {
      async smartFolderItems(options: unknown) {
        calls.push(options);
        return { items: [{ id: "smart" }], total: 1, offset: 0, limit: 30 };
      },
      async itemsByIds() {
        throw new Error("smart folders must not use the index");
      },
    }),
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const page = await (await fetch(`${origin}/api/items?smartFolderId=sf-1&sort=name&order=desc`)).json();
    assert.deepEqual(page, { items: [{ id: "smart" }], total: 1, offset: 0, limit: 30 });
    assert.deepEqual(calls, [{ smartFolderId: "sf-1", offset: 0, limit: 30 }]);
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
});

test("experimental sort applies the viewer's filters to the index", async () => {
  const libraryPath = await createSortLibrary([
    { id: "F1", name: "IMG cat", ext: "jpg", star: 5, tags: ["cat", "cute"], folders: ["FOLDER"] },
    { id: "F2", name: "img dog", ext: "png", star: 0, tags: ["dog"], folders: [] },
    { id: "F3", name: "note", ext: "png", star: 3, tags: [], folders: ["FOLDER"] },
    { id: "F4", name: "trash", ext: "png", star: 5, tags: [], folders: [], isDeleted: true },
  ]);
  const viewer = createViewerServer({ host: "127.0.0.1", port: 0, viewerPassword: "", experimentalSort: true, eagleClient: sortTestClient(() => libraryPath) });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const ids = async (query: string) => ((await (await fetch(`${origin}/api/items?sort=name&${query}`)).json()).items as Array<{ id: string }>).map((item) => item.id);
    assert.deepEqual(await ids(""), ["F1", "F2", "F3"]);
    assert.deepEqual(await ids("folderId=FOLDER"), ["F1", "F3"]);
    assert.deepEqual(await ids("folderId=__untagged__"), ["F3"]);
    assert.deepEqual(await ids("folderId=__uncategorized__"), ["F2"]);
    assert.deepEqual(await ids("ext=JPG"), ["F1"]);
    assert.deepEqual(await ids("rating=5,0"), ["F1", "F2"]);
    assert.deepEqual(await ids("tags=cat&tags=cute"), ["F1"]);
    assert.deepEqual(await ids("q=img"), ["F1", "F2"]);
    assert.deepEqual(await ids("q=img&rating=0"), ["F2"]);
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
});

test("experimental sort sees a rating edit from the viewer at once", async () => {
  const libraryPath = await createSortLibrary();
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    allowMetadataEditing: true,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    experimentalSort: true,
    eagleClient: sortTestClient(() => libraryPath, {
      async updateItemStar(id: string, star: unknown) {
        return { id, star };
      },
    }),
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = await loginCookie(origin, "eagle", "secret");
    const ids = async () => ((await (await fetch(`${origin}/api/items?sort=rating&order=desc&rating=4`, { headers: { Cookie: cookie } })).json()).items as Array<{ id: string }>).map((item) => item.id);
    assert.deepEqual(await ids(), []);
    const edit = await postJsonTo(`${origin}/api/items/C3/star`, origin, { star: 4 }, { Cookie: cookie });
    assert.equal(edit.status, 200);
    // mtime.json has not changed, so only the confirmed edit can explain the new result.
    assert.deepEqual(await ids(), ["C3"]);
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
});

test("experimental sort indexes the newly opened library after Eagle switches", async () => {
  const first = await createSortLibrary();
  const second = await createSortLibrary([{ id: "Z9", name: "only-item" }]);
  let current = first;
  const viewer = createViewerServer({ host: "127.0.0.1", port: 0, viewerPassword: "", experimentalSort: true, eagleClient: sortTestClient(() => current) });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    assert.equal((await (await fetch(`${origin}/api/items?sort=name`)).json()).total, 3);
    current = second;
    viewer.notifyLibraryChanged();
    const page = await (await fetch(`${origin}/api/items?sort=name`)).json();
    assert.equal(page.total, 1);
    assert.deepEqual(page.items, [{ id: "Z9" }]);
  } finally {
    await viewer.stop();
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
});

test("experimental sort applies an edit only to the index of the library it was made in", async () => {
  // Two copies of a library share item ids.
  const first = await createSortLibrary();
  const second = await createSortLibrary();
  let current = first;
  let markStarEditStarted: () => void = () => {};
  const starEditStarted = new Promise<void>((started) => {
    markStarEditStarted = started;
  });
  let finishStarEdit: () => void = () => {};
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    allowMetadataEditing: true,
    passwordHash: sha256("secret"),
    basicAuthUsername: "eagle",
    experimentalSort: true,
    eagleClient: sortTestClient(() => current, {
      async updateItemStar(id: string, star: unknown) {
        markStarEditStarted();
        await new Promise<void>((resolve) => {
          finishStarEdit = resolve;
        });
        return { id, star };
      },
    }),
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = await loginCookie(origin, "eagle", "secret");
    const rated = async () => ((await (await fetch(`${origin}/api/items?sort=name&rating=5`, { headers: { Cookie: cookie } })).json()).items as Array<{ id: string }>).map((item) => item.id);
    assert.deepEqual(await rated(), []);

    // Rate C3 in the first library; while Eagle is still saving, it switches to the copy.
    const edit = postJsonTo(`${origin}/api/items/C3/star`, origin, { star: 5 }, { Cookie: cookie });
    await starEditStarted;
    current = second;
    viewer.notifyLibraryChanged();
    assert.deepEqual(await rated(), []);
    finishStarEdit();
    await edit;
    // The copy's index is untouched: its C3 is still unrated.
    assert.deepEqual(await rated(), []);
  } finally {
    await viewer.stop();
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
});

async function waitForSortIndex(read: () => Promise<{ status?: string } | null | undefined> | { status?: string } | null | undefined, status = "ready") {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if ((await read())?.status === status) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`the sort index never reached "${status}"`);
}

test("Advanced Sort builds the index in the background when the server starts", async () => {
  const libraryPath = await createSortLibrary();
  const viewer = createViewerServer({ host: "127.0.0.1", port: 0, viewerPassword: "", experimentalSort: true, sortIndexWaitMs: 0, eagleClient: sortTestClient(() => libraryPath) });
  await viewer.start();
  try {
    // No viewer has asked for anything: the plugin panel already sees the build.
    await waitForSortIndex(() => viewer.status().sortIndex);
    assert.deepEqual(viewer.status().sortIndex, { status: "ready", loaded: 3, total: 3 });
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const health = await (await globalThis.fetch(`${origin}/api/health`)).json();
    assert.deepEqual(health.sortIndex, { status: "ready", loaded: 3, total: 3 });
    const connect = await (await globalThis.fetch(`${origin}/api/connect`, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}" })).json();
    assert.deepEqual(connect.features, { sort: true });
    assert.equal(connect.sortIndex.status, "ready");
    // Even with no wait at all, the first sorted request is answered from the index.
    const page = await (await fetch(`${origin}/api/items?sort=name`)).json();
    assert.equal(page.sort.status, "ready");
    assert.deepEqual(page.items, [{ id: "B2" }, { id: "A1" }, { id: "C3" }]);
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
});

test("without Advanced Sort, nothing is indexed and no index status is reported", async () => {
  const libraryPath = await createSortLibrary();
  const viewer = createViewerServer({ host: "127.0.0.1", port: 0, viewerPassword: "", eagleClient: sortTestClient(() => libraryPath) });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    assert.equal("sortIndex" in viewer.status(), false);
    const health = await (await globalThis.fetch(`${origin}/api/health`)).json();
    assert.equal("sortIndex" in health, false);
  } finally {
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
});

test("Advanced Sort rebuilds in the background after Eagle opens another library", async () => {
  const first = await createSortLibrary();
  const second = await createSortLibrary([{ id: "Z9", name: "only-item" }]);
  let current = first;
  const viewer = createViewerServer({ host: "127.0.0.1", port: 0, viewerPassword: "", experimentalSort: true, sortIndexWaitMs: 0, eagleClient: sortTestClient(() => current) });
  await viewer.start();
  try {
    await waitForSortIndex(() => viewer.status().sortIndex);
    current = second;
    viewer.notifyLibraryChanged();
    await waitForSortIndex(() => viewer.status().sortIndex);
    assert.deepEqual(viewer.status().sortIndex, { status: "ready", loaded: 1, total: 1 });
  } finally {
    await viewer.stop();
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
});

test("a health check answered after stop never starts the index again", async () => {
  const libraryPath = await createSortLibrary(MANY_SORT_ITEMS);
  let releaseAppInfo!: () => void;
  let appInfoCalled = false;
  const appInfoGate = new Promise<void>((resolve) => { releaseAppInfo = resolve; });
  const viewer = createViewerServer({
    host: "127.0.0.1", port: 0, viewerPassword: "", experimentalSort: true, sortIndexWaitMs: 0,
    eagleClient: sortTestClient(() => libraryPath, {
      async appInfo() {
        appInfoCalled = true;
        await appInfoGate;
        return { version: "1.0.0" };
      },
    }),
  });
  await viewer.start();
  const origin = `http://127.0.0.1:${viewer.status().port}`;
  try {
    const health = globalThis.fetch(`${origin}/api/health`).catch(() => null);
    for (let attempt = 0; attempt < 200 && !appInfoCalled; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(appInfoCalled);
    const stopping = viewer.stop();
    assert.equal(viewer.status().sortIndex, null);
    releaseAppInfo();
    await stopping;
    await health;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(viewer.status().sortIndex, null);
  } finally {
    releaseAppInfo();
    await viewer.stop();
    await rm(libraryPath, { recursive: true, force: true });
  }
});

test("a health check answered after a library switch never brings back the previous library's index", async () => {
  const first = await createSortLibrary();
  const second = await createSortLibrary([{ id: "Z9", name: "only-item" }]);
  let current = first;
  let gateAppInfo = false;
  let releaseAppInfo!: () => void;
  let appInfoCalled = false;
  const appInfoGate = new Promise<void>((resolve) => { releaseAppInfo = resolve; });
  const viewer = createViewerServer({
    host: "127.0.0.1", port: 0, viewerPassword: "", experimentalSort: true, sortIndexWaitMs: 0,
    eagleClient: sortTestClient(() => current, {
      async appInfo() {
        if (gateAppInfo) {
          appInfoCalled = true;
          await appInfoGate;
        }
        return { version: "1.0.0" };
      },
    }),
  });
  await viewer.start();
  const origin = `http://127.0.0.1:${viewer.status().port}`;
  try {
    await waitForSortIndex(() => viewer.status().sortIndex);
    gateAppInfo = true;
    // Read while the first library is open: the in-flight check knows only its path.
    const health = globalThis.fetch(`${origin}/api/health`).then((response) => response.json());
    for (let attempt = 0; attempt < 200 && !appInfoCalled; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    current = second;
    viewer.notifyLibraryChanged();
    await waitForSortIndex(() => viewer.status().sortIndex);
    releaseAppInfo();
    assert.equal("sortIndex" in await health, false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(viewer.status().sortIndex, { status: "ready", loaded: 1, total: 1 });
  } finally {
    releaseAppInfo();
    await viewer.stop();
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
});

test("a read-only backend grants no write permissions, refuses every write before reading the request, and still serves reads", async () => {
  const { createEagleApiBackend } = require("../dist/.generated/plugin-service/libraryBackend.cjs");
  const writes: string[] = [];
  const eagleBackend = createEagleApiBackend({
    client: {
      async appInfo() {
        return { version: "1.0.0" };
      },
      async libraryInfo() {
        return { path: "/tmp/Test.library", name: "Test Library" };
      },
      async folders() {
        return [{ id: "F1", name: "Folder" }];
      },
      async updateItemStar() {
        writes.push("star");
        return {};
      },
      async updateItemMetadata() {
        writes.push("metadata");
        return {};
      },
      async addItemFromPath() {
        writes.push("upload");
        return {};
      },
    },
  });
  assert.equal(eagleBackend.kind, "eagle-api");
  const { write: _write, ...readOnlyBackend } = eagleBackend;
  const viewer = createViewerServer({
    host: "127.0.0.1",
    port: 0,
    authUsers: [{ username: "admin", passwordHash: sha256("admin"), role: "admin" }],
    backend: readOnlyBackend,
  });
  await viewer.start();
  try {
    const origin = `http://127.0.0.1:${viewer.status().port}`;
    const cookie = await loginCookie(origin, "admin", "admin");
    const readOnlyPermissions = { read: true, upload: false, writeMetadata: false, writeRating: false };
    const authStatus = await fetch(`${origin}/api/auth/status`, { headers: { Cookie: cookie } });
    assert.deepEqual((await authStatus.json()).permissions, readOnlyPermissions);
    const health = await (await fetch(`${origin}/api/health`, { headers: { Cookie: cookie } })).json();
    assert.deepEqual(health.permissions, readOnlyPermissions);
    assert.equal(health.uploadMaxBytes, undefined);
    // Said outright, so the viewer can tell an admin why editing is gone.
    assert.equal(health.readOnly, true);
    const connect = await (await fetch(`${origin}/api/connect`, { method: "POST", headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" }, body: "{}" })).json();
    assert.equal(connect.readOnly, true);
    const folders = await fetch(`${origin}/api/folders`, { headers: { Cookie: cookie } });
    assert.equal(folders.status, 200);
    assert.deepEqual(await folders.json(), [{ id: "F1", name: "Folder" }]);

    const post = (path: string, body: string, contentType = "application/json") => fetch(`${origin}${path}`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin, "Content-Type": contentType },
      body,
    });
    for (const response of [
      await post("/api/items/ITEM1/star", JSON.stringify({ star: 3 })),
      await post("/api/items/ITEM1/metadata", JSON.stringify({ tags: ["a"] })),
      await post(`/api/uploads?${new URLSearchParams({ name: "new.png" })}`, "image-bytes", "application/octet-stream"),
    ]) {
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { error: "This server can't change the library", code: "read_only" });
    }
    assert.deepEqual(writes, []);
  } finally {
    await viewer.stop();
  }
});
