const { createHash, createHmac, pbkdf2Sync, timingSafeEqual } = require("crypto");

import type { IncomingHttpHeaders, IncomingMessage } from "http";
import type { EpochState } from "./sessionEpoch.cjs";

type UserRole = "admin" | "editor" | "viewer";

interface AuthUser {
  /** Extra permission for editors. Read from the user on each request, so it isn't part of the session. */
  canUpload?: boolean;
  passwordHash: string;
  role: UserRole;
  username: string;
}

interface AuthSession {
  canUpload?: boolean;
  expiresAt: number;
  role: UserRole;
  username: string;
}

/**
 * Where a session lives, by the route a request came in on (design §4.4). Each route reads only its
 * own cookie and accepts only tokens signed for its own audience: no fallback between them.
 */
interface SessionRoute {
  /** Signed into the token as `a`: "direct-http", "direct-https" or the Tailscale origin. */
  audience: string;
  cookieName: string;
  secure: boolean;
  /** The other direct cookie on the same host, cleared on sign-in and sign-out (an old login's). */
  clears?: { name: string; secure: boolean };
}

interface AuthContext {
  authSessions: Map<string, AuthSession>;
  /** The session epoch every token carries as `g`; any state but "ok" refuses every token. */
  epoch: () => EpochState;
  revokedAuthSessions: Set<string>;
  sessionRoute: SessionRoute;
  sessionMaxAgeSeconds?: number;
  sessionSecret: string;
  users: AuthUser[];
  /** The library can't be changed (a read-only backend): nobody gets write permissions. */
  readOnly?: boolean;
}

const PASSWORD_HASH_ALGORITHM = "sha256";
const PASSWORD_HASH_KEY_LENGTH = 32;
const AUTH_SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;
const AUTH_USER_CACHE: unique symbol = Symbol("authUser");
const MIN_PASSWORD_HASH_ITERATIONS = 100000;
const MAX_PASSWORD_HASH_ITERATIONS = 1000000;

interface AuthenticatedRequest extends IncomingMessage {
  [AUTH_USER_CACHE]?: AuthSession | null;
}

function authRequired({ users = [] }: { users?: AuthUser[] }) {
  return Boolean(users.length);
}

function isAuthorized(req: AuthenticatedRequest, auth: AuthContext) {
  if (!authRequired(auth)) return true;
  return Boolean(authenticatedUser(req, auth));
}

// The request's route already limits which hosts are served (requestRoute.cts), so a write only has
// to come from a page on that same origin.
function isTrustedUnsafeRequest(req: IncomingMessage, authority: { origin: string }) {
  if (!isUnsafeMethod(req.method)) return true;
  const origin = headerValue(req.headers.origin);
  return Boolean(origin) && origin === authority.origin;
}

function isUnsafeMethod(method: string | undefined) {
  return !["GET", "HEAD", "OPTIONS"].includes(String(method || "GET").toUpperCase());
}

function headerValue(value: IncomingHttpHeaders[string]) {
  return Array.isArray(value) ? value[0] : String(value || "");
}

function hasMetadataWriteAccess(req: AuthenticatedRequest, auth: AuthContext) {
  const user = authenticatedUser(req, auth);
  return !auth.readOnly && rolePermissions(user?.role).writeMetadata;
}

function hasRatingWriteAccess(req: AuthenticatedRequest, auth: AuthContext) {
  const user = authenticatedUser(req, auth);
  return !auth.readOnly && rolePermissions(user?.role).writeRating;
}

function hasUploadAccess(req: AuthenticatedRequest, auth: AuthContext) {
  return !auth.readOnly && canUserUpload(authenticatedUser(req, auth));
}

function authenticatedUser(req: AuthenticatedRequest, auth: AuthContext): AuthSession | null {
  if (Object.prototype.hasOwnProperty.call(req, AUTH_USER_CACHE)) {
    return req[AUTH_USER_CACHE] ?? null;
  }
  const user = resolveAuthenticatedUser(req, auth);
  req[AUTH_USER_CACHE] = user;
  return user;
}

function resolveAuthenticatedUser(req: IncomingMessage, auth: AuthContext): AuthSession | null {
  if (!authRequired(auth)) return null;
  const token = authSessionTokenFromRequest(req, auth.sessionRoute);
  if (!token) return null;
  if (auth.revokedAuthSessions.has(token)) return null;
  const session = verifyAuthSessionToken(token, auth);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    auth.authSessions.delete(token);
    return null;
  }
  return session;
}

function authSessionTokenFromRequest(req: IncomingMessage, sessionRoute: SessionRoute) {
  return parseCookies(req.headers.cookie || "")[sessionRoute.cookieName];
}

const DIRECT_HTTP_COOKIE = "viewer_session_http";
const DIRECT_HTTPS_COOKIE = "viewer_session";

/** `__Host-emps_<id>`: the id is derived from the origin, so two servers on one host never share it. */
function externalSessionCookieName(externalOrigin: string) {
  return `__Host-emps_${createHash("sha256").update(externalOrigin).digest("base64url").slice(0, 12)}`;
}

function sessionRouteFor(route: "external" | "local" | "lan", { externalOrigin = "", listenerScheme }: { externalOrigin?: string; listenerScheme: "http" | "https" }): SessionRoute {
  if (route === "external") return { audience: externalOrigin, cookieName: externalSessionCookieName(externalOrigin), secure: true };
  return listenerScheme === "https"
    ? { audience: "direct-https", cookieName: DIRECT_HTTPS_COOKIE, secure: true, clears: { name: DIRECT_HTTP_COOKIE, secure: false } }
    : { audience: "direct-http", cookieName: DIRECT_HTTP_COOKIE, secure: false, clears: { name: DIRECT_HTTPS_COOKIE, secure: true } };
}

function pruneAuthSessions(authSessions: Map<string, AuthSession>) {
  const now = Date.now();
  for (const [token, session] of authSessions) {
    if (session.expiresAt <= now) authSessions.delete(token);
  }
}

function findPasswordUser(username: string, password: string, auth: AuthContext): AuthUser | null {
  const user = auth.users.find((entry) => entry.username === username);
  if (user?.passwordHash && passwordMatches(password, user.passwordHash)) return user;
  return null;
}

/** Null when the epoch can't be read: no token is signed that a later read could misjudge. */
function signedAuthSessionToken(session: AuthSession, auth: AuthContext): string | null {
  const epoch = auth.epoch();
  if (epoch.status !== "ok") return null;
  const user = auth.users.find((entry) => entry.username === session.username && entry.role === session.role);
  const payload = Buffer.from(JSON.stringify({
    a: auth.sessionRoute.audience,
    e: session.expiresAt,
    g: epoch.value,
    r: session.role,
    u: session.username,
    v: userAuthVersion(user),
  })).toString("base64url");
  return `${payload}.${authSessionSignature(payload, auth)}`;
}

function verifyAuthSessionToken(token: string, auth: AuthContext): AuthSession | null {
  const [payload, signature] = String(token || "").split(".");
  if (!payload || !signature) return null;
  if (!safeEqual(authSessionSignature(payload, auth), signature)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const username = String(session.u || "");
    const role = normalizeRole(session.r);
    const expiresAt = Number(session.e);
    if (!username || !Number.isFinite(expiresAt)) return null;
    // Signed for this route, under the current epoch. A token without them (before release N) or
    // with another route's audience is refused, and so is every token while the epoch is unreadable.
    if (typeof session.a !== "string" || session.a !== auth.sessionRoute.audience) return null;
    const epoch = auth.epoch();
    if (epoch.status !== "ok" || typeof session.g !== "string" || session.g !== epoch.value) return null;
    if (auth.sessionMaxAgeSeconds && expiresAt > Date.now() + auth.sessionMaxAgeSeconds * 1000) return null;
    const user = auth.users.find((entry) => entry.username === username && entry.role === role);
    if (!user) return null;
    if (String(session.v || "") !== userAuthVersion(user)) return null;
    return { canUpload: user.canUpload, expiresAt, role, username };
  } catch {
    return null;
  }
}

function authSessionSignature(payload: string, auth: AuthContext) {
  return createHmac("sha256", auth.sessionSecret).update(payload).digest("base64url");
}

function userAuthVersion(user: AuthUser | undefined) {
  if (!user) return "";
  return sha256(`eagle-media-preview-user-auth-version:${canonicalAuthUser(user)}`).slice(0, 16);
}

function canonicalAuthUser(user: AuthUser) {
  return JSON.stringify({
    passwordHash: user.passwordHash,
    role: user.role,
    username: user.username,
  });
}

function authStatusResponse(auth: AuthContext, user: AuthSession | AuthUser | null, { authenticated = Boolean(user) } = {}) {
  return {
    required: authRequired(auth),
    authenticated,
    sessionMaxAgeSeconds: auth.sessionMaxAgeSeconds,
    user: user ? { role: user.role, username: user.username } : null,
    permissions: permissionsForUser(user, { authenticated, readOnly: auth.readOnly }),
  };
}

function permissionsForUser(user: AuthSession | AuthUser | null, { authenticated = Boolean(user), readOnly = false } = {}) {
  const read = authenticated;
  const roleAccess = rolePermissions(user?.role);
  return {
    read,
    upload: !readOnly && canUserUpload(user),
    writeMetadata: !readOnly && roleAccess.writeMetadata,
    writeRating: !readOnly && roleAccess.writeRating,
  };
}

function canUserUpload(user: AuthSession | AuthUser | null) {
  return user?.role === "admin" || (user?.role === "editor" && user.canUpload === true);
}

function rolePermissions(role: UserRole | undefined) {
  const writeMetadata = role === "admin" || role === "editor";
  const writeRating = writeMetadata;
  return {
    writeMetadata,
    writeRating,
  };
}

function resolveAuthUsers({ allowMetadataEditing, authUsers, basicAuthUsername, passwordHash, viewerPassword }: {
  allowMetadataEditing?: boolean;
  authUsers?: AuthUser[];
  basicAuthUsername?: string;
  passwordHash?: string;
  viewerPassword?: string;
}): AuthUser[] {
  const users = Array.isArray(authUsers)
    ? authUsers.map((user) => ({
        username: String(user.username || "").trim(),
        passwordHash: String(user.passwordHash || ""),
        role: normalizeRole(user.role),
        ...(user.canUpload === true ? { canUpload: true } : {}),
      })).filter((user) => user.username && user.passwordHash)
    : [];
  if (users.length) return users;
  const legacyPasswordHash = passwordHash || (viewerPassword ? sha256(viewerPassword) : "");
  return legacyPasswordHash ? [{
    username: basicAuthUsername || "eagle",
    passwordHash: legacyPasswordHash,
    role: allowMetadataEditing ? "editor" as const : "viewer" as const,
  }] : [];
}

function normalizeRole(value: unknown): UserRole {
  return value === "admin" || value === "editor" ? value : "viewer";
}

function expiredAuthSessionCookies(sessionRoute: SessionRoute) {
  return [
    authNamedSessionCookie(sessionRoute.cookieName, "", 0, sessionRoute.secure),
    ...(sessionRoute.clears ? [authNamedSessionCookie(sessionRoute.clears.name, "", 0, sessionRoute.clears.secure)] : []),
  ];
}

function loginAuthSessionCookies(token: string, sessionRoute: SessionRoute, maxAge = AUTH_SESSION_MAX_AGE_SECONDS) {
  return [
    authNamedSessionCookie(sessionRoute.cookieName, token, maxAge, sessionRoute.secure),
    ...(sessionRoute.clears ? [authNamedSessionCookie(sessionRoute.clears.name, "", 0, sessionRoute.clears.secure)] : []),
  ];
}

// No Domain attribute and Path=/, as a `__Host-` name requires (with Secure).
function authNamedSessionCookie(name: string, token: string, maxAge: number, secure = false) {
  return `${name}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function passwordMatches(value: string, passwordHash: string) {
  if (passwordHash.startsWith("pbkdf2$")) return pbkdf2PasswordMatches(value, passwordHash);
  return safeEqual(sha256(value), passwordHash);
}

function pbkdf2PasswordMatches(value: string, passwordHash: string) {
  const [scheme, algorithm, rawIterations, salt, expectedDigest] = passwordHash.split("$");
  if (scheme !== "pbkdf2" || algorithm !== PASSWORD_HASH_ALGORITHM || !salt || !expectedDigest) return false;
  const iterations = Number.parseInt(rawIterations, 10);
  if (!Number.isInteger(iterations) || iterations < MIN_PASSWORD_HASH_ITERATIONS || iterations > MAX_PASSWORD_HASH_ITERATIONS) {
    return false;
  }
  const actualDigest = pbkdf2Sync(String(value), salt, iterations, PASSWORD_HASH_KEY_LENGTH, algorithm).toString("base64url");
  return safeEqual(actualDigest, expectedDigest);
}

function safeEqual(actualValue: unknown, expectedValue: unknown) {
  const expected = Buffer.from(String(expectedValue));
  const actual = Buffer.from(String(actualValue));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function sha256(value: unknown) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function parseCookies(header: string): Record<string, string> {
  const output: Record<string, string> = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const value = safeDecodeCookieValue(part.slice(index + 1).trim());
    if (name && value !== null) output[name] = value;
  }
  return output;
}

function safeDecodeCookieValue(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

module.exports = {
  permissionsForUser,
  AUTH_SESSION_MAX_AGE_SECONDS,
  authRequired,
  expiredAuthSessionCookies,
  externalSessionCookieName,
  authSessionTokenFromRequest,
  authStatusResponse,
  authenticatedUser,
  findPasswordUser,
  hasUploadAccess,
  hasMetadataWriteAccess,
  hasRatingWriteAccess,
  isAuthorized,
  sessionRouteFor,
  isTrustedUnsafeRequest,
  parseCookies,
  pruneAuthSessions,
  resolveAuthUsers,
  sha256,
  signedAuthSessionToken,
  loginAuthSessionCookies,
};

export type { SessionRoute };
