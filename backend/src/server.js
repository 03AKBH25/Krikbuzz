import "dotenv/config";
import http from "node:http";
import { createApp } from "./app.js";
import prisma from "./config/prisma.js";
import { createMatchRepository } from "./persistence/index.js";
import { createSocketServer, createDeliveryPublisher, createDeliveryReplayService } from "./realtime/index.js";
import { createDemoMatchController } from "./simulator/index.js";

const PORT = Number(process.env.PORT) || 5000;
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";
const RECONCILE_INTERVAL_MS = Number(process.env.RECONCILE_INTERVAL_MS) || 5000;
const METRICS_LOG_INTERVAL_MS = Number(process.env.METRICS_LOG_INTERVAL_MS) || 60000;
let shuttingDown = false;

let publisher;
const matchRepository = createMatchRepository(prisma, {
  onDeliveryCommitted: (notification) => publisher?.notify(notification),
});
const httpServer = http.createServer(createApp({ matchRepository, isShuttingDown: () => shuttingDown }));
const realtime = createSocketServer(httpServer, {
  corsOrigin: FRONTEND_URL,
  matchRepository,
});
publisher = createDeliveryPublisher({
  replayService: createDeliveryReplayService({ matchRepository }),
  publish: realtime.publishDelivery,
});
let reconciling = false;
const reconciliationTimer = setInterval(async () => {
  if (reconciling) return;
  reconciling = true;
  try {
    await publisher.reconcile(realtime.getActiveInstanceIds());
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
