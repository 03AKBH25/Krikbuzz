import { Router } from "express";
import { SocketContractError, createDeliveryReplayService, createMatchSnapshotService } from "../realtime/index.js";

export function createMatchesRouter(matchRepository) {
  const router = Router();
  const snapshots = createMatchSnapshotService({ matchRepository });
  const replay = createDeliveryReplayService({ matchRepository });

  router.get("/:matchId", async (req, res, next) => {
    try {
      res.json(await snapshots.getInitialSnapshot(req.params.matchId));
    } catch (error) {
      if (!(error instanceof SocketContractError)) return next(error);
      const status = error.code === "MATCH_NOT_FOUND" ? 404
        : error.code === "SNAPSHOT_UNAVAILABLE" ? 503 : 400;
      res.status(status).json({ error: { code: error.code, message: error.message } });
    }
  });

  router.get("/:matchId/events", async (req, res, next) => {
    try {
      const page = await replay.getPage(req.params.matchId, {
        since: req.query.since,
        limit: req.query.limit,
        through: req.query.through,
      });
      res.json(page);
    } catch (error) {
      if (!(error instanceof SocketContractError)) return next(error);
      const status = error.code === "MATCH_NOT_FOUND" ? 404
        : error.code === "SNAPSHOT_UNAVAILABLE" ? 503 : 400;
      res.status(status).json({ error: { code: error.code, message: error.message } });
    }
  });
  return router;
}
