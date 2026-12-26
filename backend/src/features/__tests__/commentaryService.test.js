import { test } from "node:test";
import assert from "node:assert/strict";
import { createCommentaryService, generateDeliveryCommentary } from "../commentaryService.js";
import { deliveryEnvelope } from "../../realtime/deliveryReplayService.js";

const state = { currentInningsNumber: 1, innings: [{ inningsNumber: 1, score: 4, wickets: 0 }], teams: {
  teamA: { players: [{ id: "b1", name: "A. Batter" }, { id: "b2", name: "B. Batter" }] },
  teamB: { players: [{ id: "bowler", name: "C. Bowler" }] },
} };

test("commentary is deterministic from persisted delivery fields and does not credit a run-out to the bowler", () => {
  const boundary = { overNumber: 0, ballNumber: 1, batter: "b1", bowler: "bowler", batterRuns: 4, totalRuns: 4, matchState: { state } };
  assert.equal(generateDeliveryCommentary(boundary), "Over 1.1: A. Batter finds the boundary for four. Score 4/0.");
  assert.equal(generateDeliveryCommentary(boundary), generateDeliveryCommentary(boundary));

  const runOut = { overNumber: 0, ballNumber: 2, batter: "b1", bowler: "bowler", batterRuns: 0, totalRuns: 0, isWicket: true, dismissalType: "RUN_OUT", dismissedPlayerId: "b2", matchState: { state: { ...state, innings: [{ inningsNumber: 1, score: 4, wickets: 1 }] } } };
  assert.equal(generateDeliveryCommentary(runOut), "Over 1.2: B. Batter is out, run out. Score 4/1.");
});

test("commentary distinguishes wides, no-balls, byes, and leg-byes", () => {
  const deliveries = [
    ["WIDE", 1, "Over 1.1: Wide from C. Bowler; 1 run added. Score 5/0."],
    ["NO_BALL", 1, "Over 1.1: No-ball from C. Bowler; 1 run added. Score 5/0."],
    ["BYE", 2, "Over 1.1: 2 runs via byes. Score 5/0."],
    ["LEG_BYE", 1, "Over 1.1: 1 run via leg-byes. Score 5/0."],
  ];
  for (const [extrasType, totalRuns, expected] of deliveries) {
    assert.equal(generateDeliveryCommentary({
      overNumber: 0,
      ballNumber: 1,
      batter: "b1",
      bowler: "bowler",
      batterRuns: 0,
      totalRuns,
      extrasType,
      matchState: { state: { ...state, innings: [{ inningsNumber: 1, score: 5, wickets: 0 }] } },
    }), expected);
  }
});

test("commentary service reads the persisted delivery and upserts only its separate commentary row", async () => {
  const persistedDelivery = { id: "delivery-1", overNumber: 0, ballNumber: 1, batter: "b1", bowler: "bowler", batterRuns: 6, totalRuns: 6, matchState: { state: { ...state, innings: [{ inningsNumber: 1, score: 6, wickets: 0 }] } } };
  let write;
  const service = createCommentaryService({
    matchRepository: { async getDeliveryById(id) { assert.equal(id, "delivery-1"); return persistedDelivery; } },
    prisma: { commentary: { async upsert(args) { write = args; return { id: "commentary-1", deliveryId: args.where.deliveryId, text: args.create.text, status: args.create.status }; } } },
  });

  const result = await service.createForDelivery({ deliveryId: "delivery-1" });

  assert.equal(result.status, "GENERATED");
  assert.equal(result.text, "Over 1.1: A. Batter clears the rope for six. Score 6/0.");
  assert.equal(write.where.deliveryId, "delivery-1");
  assert.equal(write.create.status, "GENERATED");
  assert.equal(Object.hasOwn(write.create, "matchState"), false);
});

test("commentary reconciliation handles a concurrent unique-key insert", async () => {
  const persistedDelivery = { id: "delivery-race", overNumber: 0, ballNumber: 1, batter: "b1", bowler: "bowler", batterRuns: 0, totalRuns: 0, matchState: { state } };
  let update;
  const service = createCommentaryService({
    matchRepository: { async getDeliveryById() { return persistedDelivery; } },
    prisma: { commentary: {
      async upsert() { const error = new Error("concurrent insert"); error.code = "P2002"; throw error; },
      async update(args) { update = args; return { id: "commentary-race", deliveryId: args.where.deliveryId, ...args.data }; },
    } },
  });

  const result = await service.createForDelivery({ deliveryId: "delivery-race" });

  assert.equal(result.status, "GENERATED");
  assert.equal(update.where.deliveryId, "delivery-race");
  assert.match(result.text, /Dot ball/);
});

test("restart reconciliation fills missing commentary and replay exposes the persisted text", async () => {
  const persistedDelivery = { id: "delivery-2", overNumber: 0, ballNumber: 2, batter: "b1", bowler: "bowler", batterRuns: 1, totalRuns: 1, innings: { inningsNumber: 1 }, matchState: { state } };
  let generatedText;
  const service = createCommentaryService({
    matchRepository: { async getDeliveryById(id) { return id === persistedDelivery.id ? persistedDelivery : null; } },
    prisma: {
      delivery: { async findMany() { return [{ id: persistedDelivery.id }]; } },
      commentary: { async upsert(args) { generatedText = args.create.text; return { id: "commentary-2", deliveryId: args.where.deliveryId, text: generatedText, status: "GENERATED" }; } },
    },
    logger: { error() {} },
  });

  assert.deepEqual(await service.reconcileMissingBatch(), { checked: 1, generated: 1, failed: 0 });
  const envelope = deliveryEnvelope({ id: "demo-gen-1", logicalId: "demo", generation: 1 }, {
    ...persistedDelivery,
    seq: 2,
    commentary: { status: "GENERATED", text: generatedText, updatedAt: new Date("2026-12-26T12:00:00.000Z") },
  });
  assert.equal(envelope.commentary.text, generatedText);
  assert.equal(envelope.instanceId, "demo-gen-1");
});
