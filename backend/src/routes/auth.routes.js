import { Router } from "express";
import { clearSessionCookie, serializeSessionCookie, FeatureError } from "../security/authService.js";

function createRateLimiter({ limit = 8, windowMs = 15 * 60 * 1000 } = {}) {
  const entries = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || req.socket.remoteAddress || "unknown";
    let entry = entries.get(key);
    if (!entry && entries.size >= 5000) {
      for (const [candidate, current] of entries) if (now - current.startedAt >= windowMs) entries.delete(candidate);
      if (entries.size >= 5000) return res.status(429).json({ error: { code: "RATE_LIMITED", message: "Account requests are busy. Try again later." } });
    }
    if (!entry || now - entry.startedAt >= windowMs) entry = { startedAt: now, count: 0 };
    entry.count += 1;
    entries.set(key, entry);
    if (entry.count > limit) return res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many account requests. Try again later." } });
    next();
  };
}

function sessionCookie(res, token) {
  res.setHeader("Set-Cookie", serializeSessionCookie(token));
}

export function createAuthRouter(authService) {
  const router = Router();
  const limitAccountRequests = createRateLimiter();

  router.post("/register", limitAccountRequests, async (req, res, next) => {
    try {
      const session = await authService.register(req.body ?? {});
      sessionCookie(res, session.token);
      res.status(201).json({ user: session.user, expiresAt: session.expiresAt });
    } catch (error) { next(error); }
  });
  router.post("/login", limitAccountRequests, async (req, res, next) => {
    try {
      const session = await authService.login(req.body ?? {});
      sessionCookie(res, session.token);
      res.json({ user: session.user, expiresAt: session.expiresAt });
    } catch (error) { next(error); }
  });
  router.get("/me", async (req, res, next) => {
    try { res.json({ user: await authService.authenticateRequest(req) }); }
    catch (error) { next(error); }
  });
  router.post("/logout", async (req, res, next) => {
    try {
      await authService.logout(authService.getSessionToken(req));
      res.setHeader("Set-Cookie", clearSessionCookie());
      res.status(204).end();
    } catch (error) { next(error); }
  });
  return router;
}

export function requireAuthenticatedUser(authService) {
  return async (req, res, next) => {
    try {
      const user = await authService.authenticateRequest(req);
      if (!user) return res.status(401).json({ error: { code: "UNAUTHENTICATED", message: "Sign in to continue." } });
      req.user = user;
      next();
    } catch (error) { next(error); }
  };
}

export function authErrorHandler(error, req, res, next) {
  if (!(error instanceof FeatureError)) return next(error);
  res.status(error.status).json({ error: { code: error.code, message: error.message } });
}
