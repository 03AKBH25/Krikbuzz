import "dotenv/config";
import app from "./app.js";

const PORT = Number(process.env.PORT) || 5000;
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

const server = app.listen(PORT, () => {
  console.log(`Krikbuzz Live backend listening on http://localhost:${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/api/health`);
  console.log(`Allowed CORS origin: ${FRONTEND_URL}`);
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use.`);
  } else {
    console.error("Failed to start backend server:", error);
  }
  process.exit(1);
});
