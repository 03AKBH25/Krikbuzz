import { randomBytes, scrypt as nodeScrypt, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(nodeScrypt);
const TOKEN_COOKIE = "krikbuzz_session";
const SESSION_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const DUMMY_SALT = "a4edec7e6380f5beec90121c8f529b4d";
const DUMMY_HASH = "ac08828025bf5228eb524c33fb9a95353fe64a05cb031e4f2e7bea86eadc9f761ae7e2e3944b76d1fc5c070a2dbaaab0e8551f00c5d3cdea2f46e80fd93585c8";

export class FeatureError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "FeatureError";
    this.status = status;
    this.code = code;
  }
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role };
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function parseCookieHeader(header = "") {
  const result = new Map();
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    try { result.set(name, decodeURIComponent(value)); } catch { /* Ignore malformed cookie values. */ }
  }
  return result;
}

async function createPasswordHash(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = await scrypt(password, salt, 64);
  return `scrypt$${salt}$${Buffer.from(derived).toString("hex")}`;
}

async function verifyPassword(password, encoded) {
  const [, salt, expectedHex] = encoded?.split("$") ?? [];
  const validFormat = salt && /^[a-f0-9]{32}$/i.test(salt) && expectedHex && /^[a-f0-9]{128}$/i.test(expectedHex);
  const actual = Buffer.from(await scrypt(password, validFormat ? salt : DUMMY_SALT, 64));
  const expected = Buffer.from(validFormat ? expectedHex : DUMMY_HASH, "hex");
  return validFormat && actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function createAuthService(prisma) {
  async function createSession(user) {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);
    await prisma.session.create({ data: { userId: user.id, tokenHash: hashToken(token), expiresAt } });
    return { token, user: publicUser(user), expiresAt };
  }

  async function register({ name, email, password }) {
    const normalizedName = typeof name === "string" ? name.trim() : "";
    const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
    if (normalizedName.length < 2 || normalizedName.length > 120) throw new FeatureError(400, "INVALID_NAME", "Name must be between 2 and 120 characters.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || normalizedEmail.length > 255) throw new FeatureError(400, "INVALID_EMAIL", "Enter a valid email address.");
    if (typeof password !== "string" || password.length < 12 || password.length > 256) throw new FeatureError(400, "INVALID_PASSWORD", "Password must be between 12 and 256 characters.");
    const passwordHash = await createPasswordHash(password);
    let user;
    try {
      user = await prisma.user.create({ data: { name: normalizedName, email: normalizedEmail, passwordHash } });
    } catch (error) {
      if (error?.code === "P2002") throw new FeatureError(409, "EMAIL_IN_USE", "An account already exists for that email.");
      throw error;
    }
    return createSession(user);
  }

  async function login({ email, password }) {
    const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
    const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    const valid = await verifyPassword(typeof password === "string" ? password : "", user?.passwordHash);
    if (!user || !valid) throw new FeatureError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
    return createSession(user);
  }

  async function authenticateToken(token) {
    if (typeof token !== "string" || token.length < 32 || token.length > 128) return null;
    const session = await prisma.session.findUnique({ where: { tokenHash: hashToken(token) }, include: { user: true } });
    if (!session) return null;
    if (session.expiresAt <= new Date()) {
      await prisma.session.delete({ where: { id: session.id } });
      return null;
    }
    return publicUser(session.user);
  }

  async function authenticateRequest(req) {
    const token = parseCookieHeader(req.headers?.cookie).get(TOKEN_COOKIE);
    return authenticateToken(token);
  }

  async function logout(token) {
    if (typeof token === "string" && token.length <= 128) {
      await prisma.session.deleteMany({ where: { tokenHash: hashToken(token) } });
    }
  }

  return { register, login, authenticateToken, authenticateRequest, logout, getSessionToken: (req) => parseCookieHeader(req.headers?.cookie).get(TOKEN_COOKIE) };
}

export const AUTH_COOKIE_NAME = TOKEN_COOKIE;
export const AUTH_COOKIE_MAX_AGE = SESSION_DURATION_MS;
export function serializeSessionCookie(token) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${TOKEN_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_DURATION_MS / 1000)}${secure}`;
}
export function clearSessionCookie() {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${TOKEN_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
}
