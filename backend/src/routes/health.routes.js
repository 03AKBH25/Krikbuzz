import { Router } from "express";

export function createHealthRouter(checkHealth) {
  const router = Router();

  router.get("/", async (req, res) => {
    try {
      if (checkHealth) await checkHealth();
      res.status(200).json({ status: "ok" });
    } catch {
      res.status(503).json({
        status: "unavailable",
        error: { code: "DEPENDENCY_UNAVAILABLE", message: "Backend dependencies are unavailable." },
      });
    }
  });

  return router;
}

export default createHealthRouter();
