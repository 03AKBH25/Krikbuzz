import express from "express";
import cors from "cors";
import { createHealthRouter } from "./routes/health.routes.js";
import { createMatchesRouter } from "./routes/matches.routes.js";
import { createAuthRouter } from "./routes/auth.routes.js";
import { createFeatureRouter } from "./routes/feature.routes.js";
import { FeatureError } from "./security/authService.js";

export function createApp({ matchRepository, authService, predictionService, chatService, leaderboardService, askMatchService, healthCheck, isShuttingDown = () => false } = {}) {
  const app = express();

  const allowedOrigin = process.env.FRONTEND_URL || "http://localhost:5173";
  const trustProxyHops = process.env.TRUST_PROXY_HOPS === undefined ? 0 : Number(process.env.TRUST_PROXY_HOPS);
  if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 8) {
    throw new Error("TRUST_PROXY_HOPS must be an integer from 0 to 8.");
  }
  app.set("trust proxy", trustProxyHops);

  app.use(cors({ origin: allowedOrigin, credentials: true }));
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    const unsafeMethod = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
    const requestOrigin = req.get("origin");
    const fetchSite = req.get("sec-fetch-site");
    if (unsafeMethod && ((requestOrigin && requestOrigin !== allowedOrigin) || fetchSite === "cross-site")) {
      return res.status(403).json({ error: { code: "ORIGIN_NOT_ALLOWED", message: "Request origin is not allowed." } });
    }
    next();
  });
  app.use((req, res, next) => {
    if (isShuttingDown()) return res.status(503).json({ error: "Server is shutting down." });
    next();
  });
  app.use(express.json({ limit: "16kb" }));
  app.use("/api/health", createHealthRouter(healthCheck));
  if (matchRepository) app.use("/api/matches", createMatchesRouter(matchRepository));
  if (authService) app.use("/api/auth", createAuthRouter(authService));
  if (authService && predictionService && chatService && leaderboardService && askMatchService) {
    app.use("/api", createFeatureRouter({ authService, predictionService, chatService, leaderboardService, askMatchService }));
  }

  app.use((req, res) => {
    res.status(404).json({
      error: "Route not found.",
    });
  });

  app.use((err, req, res, _next) => {
    if (err instanceof FeatureError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    if (err.type === "entity.too.large") {
      console.warn("Request body rejected: size limit exceeded.");
      return res.status(413).json({ error: "Request body is too large." });
    }
    if (err.type === "entity.parse.failed") {
      // body-parser errors retain the submitted body; never log the error object.
      console.warn("Request body rejected: invalid JSON.");
      return res.status(400).json({ error: "Request body must be valid JSON." });
    }
    const statusCode = Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
    console.error("Unhandled server error:", err);
    res.status(statusCode).json({ error: statusCode === 500 ? "Internal server error." : "Request could not be processed." });
  });

  return app;
}

export default createApp();
