import express from "express";
import cors from "cors";
import healthRoutes from "./routes/health.routes.js";
import { createMatchesRouter } from "./routes/matches.routes.js";

export function createApp({ matchRepository, isShuttingDown = () => false } = {}) {
  const app = express();

  const allowedOrigin = process.env.FRONTEND_URL || "http://localhost:5173";

  app.use(cors({ origin: allowedOrigin }));
  app.use((req, res, next) => {
    if (isShuttingDown()) return res.status(503).json({ error: "Server is shutting down." });
    next();
  });
  app.use(express.json());
  app.use("/api/health", healthRoutes);
  if (matchRepository) app.use("/api/matches", createMatchesRouter(matchRepository));

  app.use((req, res) => {
    res.status(404).json({
      error: `Route not found: ${req.method} ${req.originalUrl}`,
    });
  });

  app.use((err, req, res, _next) => {
    console.error("Unhandled server error:", err);

    const statusCode = err.status || err.statusCode || 500;
    res.status(statusCode).json({
      error: statusCode === 500 ? "Internal server error" : err.message,
    });
  });

  return app;
}

export default createApp();
