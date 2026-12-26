import "dotenv/config";
import http from "node:http";
import { createApp } from "./app.js";
import prisma from "./config/prisma.js";
import { createMatchRepository } from "./persistence/index.js";
import { createSocketServer, createDeliveryPublisher, createDeliveryReplayService, createMatchSnapshotService } from "./realtime/index.js";
import { createDemoMatchController } from "./simulator/index.js";
import { createAuthService } from "./security/authService.js";
import { createPredictionService } from "./features/predictionService.js";
import { createCommentaryService } from "./features/commentaryService.js";
import { createChatService } from "./features/chatService.js";
import { createLeaderboardService } from "./features/leaderboardService.js";
import { createAskMatchService } from "./features/askMatchService.js";

const PORT = process.env.PORT === undefined ? 5000 : Number(process.env.PORT);
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";
const RECONCILE_INTERVAL_MS = Number(process.env.RECONCILE_INTERVAL_MS) || 5000;
const METRICS_LOG_INTERVAL_MS = Number(process.env.METRICS_LOG_INTERVAL_MS) || 60000;
let shuttingDown = false;

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT must be an integer from 1 to 65535.");
}
if (process.env.NODE_ENV === "production") {
  if (!process.env.FRONTEND_URL) throw new Error("FRONTEND_URL is required in production.");
  const frontendOrigin = new URL(process.env.FRONTEND_URL);
  if (frontendOrigin.origin !== process.env.FRONTEND_URL || frontendOrigin.protocol !== "https:" || frontendOrigin.hostname === "localhost") {
    throw new Error("Production FRONTEND_URL must be one exact HTTPS origin.");
  }
}

let publisher;
let predictionService;
let commentaryService;
const matchRepository = createMatchRepository(prisma, {
  onDeliveryCommitted: async (notification) => {
    const tasks = await Promise.allSettled([
      predictionService?.settleCommittedDelivery(notification),
      commentaryService?.createForDelivery(notification),
    ]);
    for (const task of tasks) {
      if (task.status === "rejected") console.error("Post-delivery processing failed", task.reason);
    }
    publisher?.notify(notification);
  },
});
const authService = createAuthService(prisma);
predictionService = createPredictionService(prisma);
commentaryService = createCommentaryService({ prisma, matchRepository });
const chatService = createChatService(prisma, matchRepository);
const leaderboardService = createLeaderboardService(prisma);
const replayService = createDeliveryReplayService({ matchRepository });
const snapshotService = createMatchSnapshotService({ matchRepository });
const askMatchService = createAskMatchService({ snapshotService, replayService });
const httpServer = http.createServer(createApp({
  matchRepository,
  authService,
  predictionService,
  chatService,
  leaderboardService,
  askMatchService,
  healthCheck: async () => {
    await prisma.$queryRaw`SELECT 1`;
    await prisma.session.findFirst({ select: { id: true } });
    await prisma.prediction.findFirst({ select: { settledAt: true } });
  },
  isShuttingDown: () => shuttingDown,
}));
const realtime = createSocketServer(httpServer, {
  corsOrigin: FRONTEND_URL,
  matchRepository,
  authService,
  chatService,
});
publisher = createDeliveryPublisher({
  replayService,
  publish: realtime.publishDelivery,
});
let reconciling = false;
const reconciliationTimer = setInterval(async () => {
  if (reconciling) return;
  reconciling = true;
  try {
    await publisher.reconcile(realtime.getActiveInstanceIds());
    await predictionService.reconcilePendingSettlements();
    await commentaryService.reconcileMissingBatch();
  } catch (error) {
    console.error("Background reconciliation failed", error);
  } finally {
    reconciling = false;
  }
}, RECONCILE_INTERVAL_MS);
reconciliationTimer.unref();
const demo = createDemoMatchController({
  persistence: { repository: matchRepository },
  onMatchCreated: (event) => realtime.notifyGeneration(event),
  onError: ({ error, source }) => console.error("Demo simulator error", source, error),
});
const metricsTimer = setInterval(() => {
  console.info(JSON.stringify({
    type: "stage6_metrics",
    timestamp: new Date().toISOString(),
    realtime: realtime.getMetrics(),
    publisher: publisher.getMetrics(),
  }));
}, METRICS_LOG_INTERVAL_MS);
metricsTimer.unref();

httpServer.listen(PORT, async () => {
  console.log(`Krikbuzz Live backend listening on http://localhost:${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/api/health`);
  console.log(`Allowed CORS origin: ${FRONTEND_URL}`);
  console.log("Socket.IO initialized on HTTP server");
  try {
    await predictionService.reconcilePendingSettlements();
  } catch (error) {
    console.error("Prediction settlement recovery failed", error);
  }
  try {
    await commentaryService.reconcileMissingBatch();
  } catch (error) {
    console.error("Delivery commentary recovery failed", error);
  }
  const result = await demo.recoverAndStart();
  if (result.outcome === "ERROR") console.error("Demo recovery failed", result.error);
});

httpServer.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use.`);
  } else {
    console.error("Failed to start backend server:", error);
  }
  process.exit(1);
});

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}. Shutting down gracefully...`);
  try {
    realtime.beginShutdown();
    clearInterval(reconciliationTimer);
    clearInterval(metricsTimer);
    await demo.stopAndDrain();
    const publisherDrained = await publisher.drain(Number(process.env.SHUTDOWN_DRAIN_TIMEOUT_MS) || 5000);
    if (!publisherDrained) console.error("Publisher drain timed out; persisted events remain recoverable on restart.");
    publisher.close();
    await realtime.close();
    await prisma.$disconnect();
    process.exit(0);
  } catch (error) {
    console.error("Error during graceful shutdown:", error);
    process.exit(1);
  }
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
