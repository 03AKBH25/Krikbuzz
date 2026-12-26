import { test } from "node:test";
import assert from "node:assert/strict";
import { createPredictionService } from "../predictionService.js";

function createSettlementStore() {
  const predictions = [
    { id: "exact", inningsId: "inn-complete", overNumber: 0, bucket: "SIX_TO_TEN", points: 0, settledAt: null },
    { id: "miss", inningsId: "inn-complete", overNumber: 0, bucket: "ZERO_TO_FIVE", points: 0, settledAt: null },
    { id: "still-open", inningsId: "inn-active", overNumber: 1, bucket: "ZERO_TO_FIVE", points: 0, settledAt: null },
  ];
  const deliveries = [
    { id: "completed-final-ball", inningsId: "inn-complete", overNumber: 0, totalRuns: 8,
      matchState: { state: { status: "LIVE", innings: [{ inningsNumber: 1, currentOver: 1, status: "LIVE" }] } },
      innings: { inningsNumber: 1 } },
    { id: "active-wide", inningsId: "inn-active", overNumber: 1, totalRuns: 1,
      matchState: { state: { status: "LIVE", innings: [{ inningsNumber: 1, currentOver: 1, status: "LIVE" }] } },
      innings: { inningsNumber: 1 } },
  ];
  const prisma = {
    prediction: {
      async findFirst({ where }) {
        return predictions.find((item) => item.inningsId === where.inningsId && item.overNumber === where.overNumber && item.settledAt === null) ?? null;
      },
      async findMany() {
        return predictions.filter((item) => item.settledAt === null)
          .map(({ inningsId, overNumber }) => ({ inningsId, overNumber }))
          .filter((item, index, all) => all.findIndex((entry) => entry.inningsId === item.inningsId && entry.overNumber === item.overNumber) === index);
      },
      async updateMany({ where, data }) {
        let count = 0;
        for (const item of predictions) {
          if (item.inningsId === where.inningsId && item.overNumber === where.overNumber && item.settledAt === where.settledAt && (where.bucket === undefined || item.bucket === where.bucket)) {
            Object.assign(item, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    delivery: {
      async findFirst({ where }) {
        const row = deliveries.filter((item) => item.inningsId === where.inningsId && item.overNumber === where.overNumber).at(-1);
        return row ? { id: row.id } : null;
      },
      async findUnique({ where }) { return deliveries.find((item) => item.id === where.id) ?? null; },
      async aggregate({ where }) {
        return { _sum: { totalRuns: deliveries.filter((item) => item.inningsId === where.inningsId && item.overNumber === where.overNumber).reduce((sum, item) => sum + item.totalRuns, 0) } };
      },
    },
    async $transaction(callback) { return callback(prisma); },
  };
  return { prisma, predictions };
}

test("startup reconciliation settles completed overs exactly once and leaves the active over open", async () => {
  const { prisma, predictions } = createSettlementStore();
  const service = createPredictionService(prisma);

  const result = await service.reconcilePendingSettlements();

  assert.deepEqual(result, { checkedOvers: 2 });
  assert.equal(predictions.find((item) => item.id === "exact").points, 10);
  assert.ok(predictions.find((item) => item.id === "exact").settledAt instanceof Date);
  assert.equal(predictions.find((item) => item.id === "miss").points, 0);
  assert.ok(predictions.find((item) => item.id === "miss").settledAt instanceof Date);
  assert.equal(predictions.find((item) => item.id === "still-open").settledAt, null);
});
