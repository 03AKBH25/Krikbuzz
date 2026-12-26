import { FeatureError } from "../security/authService.js";

const API_TO_DB_BUCKET = Object.freeze({ "0-5": "ZERO_TO_FIVE", "6-10": "SIX_TO_TEN", "11+": "ELEVEN_PLUS" });
const DB_TO_API_BUCKET = Object.freeze({ ZERO_TO_FIVE: "0-5", SIX_TO_TEN: "6-10", ELEVEN_PLUS: "11+" });

async function resolveRecord(db, matchId) {
  const record = await db.match.findUnique({ where: { id: matchId }, include: { snapshot: true, innings: true } })
    ?? await db.match.findFirst({ where: { logicalId: matchId }, orderBy: { generation: "desc" }, include: { snapshot: true, innings: true } });
  if (!record?.snapshot?.snapshot) throw new FeatureError(404, "MATCH_NOT_FOUND", "Match was not found.");
  return record;
}

function readCurrentInnings(record) {
  const match = record.snapshot.snapshot;
  const state = match?.state;
  const innings = state?.innings?.find((item) => item.inningsNumber === state.currentInningsNumber);
  const row = record.innings?.find((item) => item.inningsNumber === state?.currentInningsNumber);
  if (!innings || !row) throw new FeatureError(409, "NO_ACTIVE_INNINGS", "There is no active innings for predictions.");
  return { match, state, innings, row };
}

function toPublicPrediction(prediction) {
  if (!prediction) return null;
  return { id: prediction.id, overNumber: prediction.overNumber + 1, bucket: DB_TO_API_BUCKET[prediction.bucket] ?? prediction.bucket, points: prediction.points, settled: prediction.settledAt !== null, createdAt: prediction.createdAt, settledAt: prediction.settledAt };
}

export function createPredictionService(prisma) {
  async function getStatus(matchId, userId) {
    const record = await resolveRecord(prisma, matchId);
    const { state, innings, row } = readCurrentInnings(record);
    const overNumber = innings.currentOver;
    const startedDelivery = await prisma.delivery.findFirst({ where: { matchId: record.id, inningsId: row.id, overNumber }, select: { id: true } });
    const open = state.status === "LIVE" && innings.status === "LIVE" && !startedDelivery;
    const [prediction, history, points] = await Promise.all([
      prisma.prediction.findUnique({ where: { userId_inningsId_overNumber: { userId, inningsId: row.id, overNumber } } }),
      prisma.prediction.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 30, include: { match: { select: { id: true, logicalId: true, generation: true, teamA: true, teamB: true } }, innings: { select: { inningsNumber: true } } } }),
      prisma.prediction.aggregate({ where: { userId }, _sum: { points: true } }),
    ]);
    return {
      matchId: record.logicalId ?? record.id,
      instanceId: record.id,
      generation: record.generation,
      inningsNumber: innings.inningsNumber,
      overNumber: overNumber + 1,
      cutoff: { open, rule: "Predictions close when the first delivery of the over is committed.", reason: open ? null : state.status !== "LIVE" || innings.status !== "LIVE" ? "MATCH_NOT_LIVE" : "OVER_STARTED" },
      buckets: ["0-5", "6-10", "11+"],
      prediction: toPublicPrediction(prediction),
      history: history.map((item) => ({ ...toPublicPrediction(item), matchId: item.match.logicalId ?? item.match.id, generation: item.match.generation, teams: [item.match.teamA, item.match.teamB], inningsNumber: item.innings.inningsNumber })),
      totalPoints: points._sum.points ?? 0,
    };
  }

  async function submit({ matchId, userId, bucket }) {
    if (!Object.hasOwn(API_TO_DB_BUCKET, bucket)) throw new FeatureError(400, "INVALID_BUCKET", "Choose one of the available run buckets.");
    return prisma.$transaction(async (tx) => {
      const record = await resolveRecord(tx, matchId);
      const { state, innings, row } = readCurrentInnings(record);
      if (state.status !== "LIVE" || innings.status !== "LIVE") throw new FeatureError(409, "PREDICTION_CLOSED", "Predictions are closed because the match is not live.");
      await tx.$queryRaw`SELECT id FROM Innings WHERE id = ${row.id} FOR UPDATE`;
      const startedDelivery = await tx.delivery.findFirst({ where: { matchId: record.id, inningsId: row.id, overNumber: innings.currentOver }, select: { id: true } });
      if (startedDelivery) throw new FeatureError(409, "PREDICTION_CLOSED", "This over has started. Predictions are closed.");
      try {
        const prediction = await tx.prediction.create({ data: { userId, matchId: record.id, inningsId: row.id, overNumber: innings.currentOver, bucket: API_TO_DB_BUCKET[bucket] } });
        return toPublicPrediction(prediction);
      } catch (error) {
        if (error?.code === "P2002") throw new FeatureError(409, "PREDICTION_EXISTS", "You already submitted a prediction for this over.");
        throw error;
      }
    });
  }

  async function settleCommittedDelivery({ deliveryId }) {
    const row = await prisma.delivery.findUnique({ where: { id: deliveryId }, include: { innings: true } });
    if (!row?.matchState?.state) return;
    const stateInnings = row.matchState.state.innings?.find((item) => item.inningsNumber === row.innings.inningsNumber);
    const inningsCompleted = stateInnings?.status === "COMPLETED" || row.matchState.state.status === "COMPLETED";
    if (!stateInnings || (stateInnings.currentOver <= row.overNumber && !inningsCompleted)) return;
    const totals = await prisma.delivery.aggregate({ where: { inningsId: row.inningsId, overNumber: row.overNumber }, _sum: { totalRuns: true } });
    const runs = totals._sum.totalRuns ?? 0;
    const bucket = runs <= 5 ? "ZERO_TO_FIVE" : runs <= 10 ? "SIX_TO_TEN" : "ELEVEN_PLUS";
    const hasPendingPrediction = await prisma.prediction.findFirst({
      where: { inningsId: row.inningsId, overNumber: row.overNumber, settledAt: null },
      select: { id: true },
    });
    if (!hasPendingPrediction) return;
    await prisma.$transaction(async (tx) => {
      const settledAt = new Date();
      await tx.prediction.updateMany({ where: { inningsId: row.inningsId, overNumber: row.overNumber, bucket, settledAt: null }, data: { points: 10, settledAt } });
      await tx.prediction.updateMany({ where: { inningsId: row.inningsId, overNumber: row.overNumber, settledAt: null }, data: { points: 0, settledAt } });
    });
  }

  async function reconcilePendingSettlements() {
    const pendingOvers = await prisma.prediction.findMany({
      where: { settledAt: null },
      select: { inningsId: true, overNumber: true },
      distinct: ["inningsId", "overNumber"],
    });
    for (const over of pendingOvers) {
      const lastDelivery = await prisma.delivery.findFirst({
        where: { inningsId: over.inningsId, overNumber: over.overNumber },
        orderBy: { seq: "desc" },
        select: { id: true },
      });
      if (lastDelivery) await settleCommittedDelivery({ deliveryId: lastDelivery.id });
    }
    return { checkedOvers: pendingOvers.length };
  }

  return { getStatus, submit, settleCommittedDelivery, reconcilePendingSettlements };
}
