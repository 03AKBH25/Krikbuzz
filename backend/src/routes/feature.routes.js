import { Router } from "express";
import { requireAuthenticatedUser } from "./auth.routes.js";

export function createFeatureRouter({ authService, predictionService, chatService, leaderboardService, askMatchService }) {
  const router = Router();
  const requireUser = requireAuthenticatedUser(authService);

  router.get("/matches/:matchId/predictions", requireUser, async (req, res, next) => {
    try { res.json(await predictionService.getStatus(req.params.matchId, req.user.id)); }
    catch (error) { next(error); }
  });
  router.post("/matches/:matchId/predictions", requireUser, async (req, res, next) => {
    try { res.status(201).json({ prediction: await predictionService.submit({ matchId: req.params.matchId, userId: req.user.id, bucket: req.body?.bucket }) }); }
    catch (error) { next(error); }
  });
  router.get("/matches/:matchId/chat", requireUser, async (req, res, next) => {
    try { res.json(await chatService.getHistory(req.params.matchId, req.query.limit)); }
    catch (error) { next(error); }
  });
  router.get("/leaderboard", async (req, res, next) => {
    try { res.json(await leaderboardService.getLeaderboard(req.query.limit)); }
    catch (error) { next(error); }
  });
  router.post("/matches/:matchId/ask", requireUser, async (req, res, next) => {
    try { res.json(await askMatchService.ask({ matchId: req.params.matchId, question: req.body?.question, userId: req.user.id })); }
    catch (error) { next(error); }
  });

  return router;
}
