import { test } from "node:test";
import assert from "node:assert/strict";
import { clearSessionCookie, createAuthService, serializeSessionCookie } from "../authService.js";

function createAuthStore() {
  const users = new Map();
  const sessions = new Map();
  let nextUserId = 0;
  let nextSessionId = 0;
  const prisma = {
    user: {
      async create({ data }) {
        if ([...users.values()].some((user) => user.email === data.email)) {
          const error = new Error("Unique constraint failed");
          error.code = "P2002";
          throw error;
        }
        const user = { ...data, id: `user-${++nextUserId}`, role: "FAN" };
        users.set(user.id, user);
        return user;
      },
      async findUnique({ where }) { return [...users.values()].find((user) => user.email === where.email) ?? null; },
    },
    session: {
      async create({ data }) {
        const session = { ...data, id: `session-${++nextSessionId}` };
        sessions.set(session.tokenHash, session);
        return session;
      },
      async findUnique({ where }) {
        const session = sessions.get(where.tokenHash);
        return session ? { ...session, user: users.get(session.userId) } : null;
      },
      async delete({ where }) {
        for (const [tokenHash, session] of sessions) if (session.id === where.id) sessions.delete(tokenHash);
      },
      async deleteMany({ where }) { return { count: Number(sessions.delete(where.tokenHash)) }; },
    },
  };
  return { prisma, users, sessions };
}

test("registration and login use salted password hashes and logout revokes opaque sessions", async () => {
  const { prisma, users, sessions } = createAuthStore();
  const auth = createAuthService(prisma);
  const registered = await auth.register({ name: "A Fan", email: "FAN@example.test", password: "correct horse battery staple" });

  assert.equal(registered.user.email, "fan@example.test");
  assert.equal(Object.hasOwn(registered.user, "passwordHash"), false);
  assert.match(users.get(registered.user.id).passwordHash, /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/i);
  const [tokenHash, session] = [...sessions.entries()][0];
  assert.notEqual(tokenHash, registered.token);
  assert.equal(session.tokenHash, tokenHash);
  assert.equal((await auth.authenticateToken(registered.token)).id, registered.user.id);

  const loggedIn = await auth.login({ email: "fan@example.test", password: "correct horse battery staple" });
  assert.equal(loggedIn.user.id, registered.user.id);
  assert.equal((await auth.authenticateToken(loggedIn.token)).id, registered.user.id);
  await auth.logout(loggedIn.token);
  assert.equal(await auth.authenticateToken(loggedIn.token), null);
});

test("login rejects invalid credentials without returning account details", async () => {
  const { prisma } = createAuthStore();
  const auth = createAuthService(prisma);
  await auth.register({ name: "A Fan", email: "fan@example.test", password: "correct horse battery staple" });
  await assert.rejects(auth.login({ email: "fan@example.test", password: "incorrect password" }), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.code, "INVALID_CREDENTIALS");
    return true;
  });
});

test("production session cookies remain Secure, HttpOnly, and SameSite=Lax", () => {
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const cookie = serializeSessionCookie("opaque-test-token");
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(clearSessionCookie(), /Secure/);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});
