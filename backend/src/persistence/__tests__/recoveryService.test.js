import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  EXTRAS_TYPES,
  INNINGS_STATUS,
  MATCH_OUTCOME,
  MATCH_STATUS,
  beginSecondInnings,
  createMatch,
  recordDelivery,
} from "../../engine/index.js";
import {
  CONTROLLER_STATUS,
  ORCHESTRATOR_STATUS,
  createDemoMatchController,
} from "../../simulator/index.js";
import {
  RECOVERY_OUTCOME,
  RESUME_ACTION,
  RecoveryError,
  SNAPSHOT_SCHEMA_VERSION,
  createMatchRepository,
  createRecoveryService,
  migrateSnapshot,
} from "../index.js";

function createFakePrisma() {
  let state = {
    matches: new Map(),
    innings: new Map(),
    deliveries: new Map(),
    snapshots: new Map(),
  };
  let idCounter = 1;
  let failureConfig = null;

  function maybeFail(op) {
    if (failureConfig === op) {
      throw new Error(`Injected failure on ${op}`);
    }
  }

  function nextId(prefix) {
    const id = `${prefix}-${idCounter}`;
    idCounter += 1;
    return id;
  }

  function hydrateMatch(row, include) {
    if (!row) {
      return null;
    }
    const out = structuredClone(row);
    if (include?.snapshot) {
      const snap = state.snapshots.get(row.id);
      out.snapshot = snap ? structuredClone(snap) : null;
    }
    if (include?.innings) {
      out.innings = [...state.innings.values()]
        .filter((inn) => inn.matchId === row.id)
        .sort((a, b) => a.inningsNumber - b.inningsNumber)
        .map((inn) => structuredClone(inn));
    }
    return out;
  }

  function buildTx(db) {
    return {
      match: {
        async create({ data }) {
          maybeFail("match.create");
          if (db.matches.has(data.id)) {
            const err = new Error("Unique constraint failed on Match.id");
            err.code = "P2002";
            throw err;
          }
          if (data.logicalId !== null && data.logicalId !== undefined) {
            for (const m of db.matches.values()) {
              if (m.logicalId === data.logicalId && m.generation === data.generation) {
                const err = new Error("Unique constraint failed on Match(logicalId, generation)");
                err.code = "P2002";
                throw err;
              }
            }
          }
          const row = { ...data, completedAt: data.completedAt ?? null };
          db.matches.set(row.id, row);
          return row;
        },
        async findUnique({ where }) {
          return db.matches.get(where.id) ?? null;
        },
        async update({ where, data }) {
          maybeFail("match.update");
          const existing = db.matches.get(where.id);
          if (!existing) {
            throw new Error(`Match ${where.id} not found`);
          }
          const updated = { ...existing, ...data };
          db.matches.set(where.id, updated);
          return updated;
        },
      },
      innings: {
        async create({ data }) {
          maybeFail("innings.create");
          const row = { id: nextId("inn"), ...data };
          db.innings.set(row.id, row);
          return row;
        },
        async findUnique({ where }) {
          const { matchId, inningsNumber } = where.matchId_inningsNumber;
          for (const inn of db.innings.values()) {
            if (inn.matchId === matchId && inn.inningsNumber === inningsNumber) {
              return inn;
            }
          }
          return null;
        },
        async update({ where, data }) {
          maybeFail("innings.update");
          const existing = db.innings.get(where.id);
          const updated = { ...existing, ...data };
          db.innings.set(where.id, updated);
          return updated;
        },
        async upsert({ where, update, create }) {
          maybeFail("innings.upsert");
          const { matchId, inningsNumber } = where.matchId_inningsNumber;
          for (const inn of db.innings.values()) {
            if (inn.matchId === matchId && inn.inningsNumber === inningsNumber) {
              const updated = { ...inn, ...update };
              db.innings.set(inn.id, updated);
              return updated;
            }
          }
          const row = { id: nextId("inn"), ...create };
          db.innings.set(row.id, row);
          return row;
        },
      },
      delivery: {
        async create({ data }) {
          maybeFail("delivery.create");
          for (const d of db.deliveries.values()) {
            if (d.matchId === data.matchId && d.seq === data.seq) {
              const err = new Error("Unique constraint failed on Delivery(matchId, seq)");
              err.code = "P2002";
              throw err;
            }
          }
          const row = { id: nextId("del"), ...data };
          db.deliveries.set(row.id, row);
          return row;
        },
      },
      matchSnapshot: {
        async create({ data }) {
          maybeFail("matchSnapshot.create");
          const row = { id: nextId("snap"), ...data };
          db.snapshots.set(row.matchId, row);
          return row;
        },
        async updateMany({ where, data }) {
          maybeFail("matchSnapshot.updateMany");
          const existing = db.snapshots.get(where.matchId);
          if (!existing || existing.version !== where.version) {
            return { count: 0 };
          }
          const updated = { ...existing, ...data };
          db.snapshots.set(where.matchId, updated);
          return { count: 1 };
        },
      },
    };
  }

  return {
    rawState: () => state,
    setFailure(op) {
      failureConfig = op;
    },
    async $transaction(fn) {
      const staged = structuredClone(state);
      const tx = buildTx(staged);
      const result = await fn(tx);
      state = staged;
      return result;
    },
    match: {
      async findUnique({ where, include }) {
        return hydrateMatch(state.matches.get(where.id), include);
      },
      async findFirst({ where, orderBy, include }) {
        let rows = [...state.matches.values()].filter((row) =>
          where?.logicalId ? row.logicalId === where.logicalId : true
        );
        if (orderBy?.generation === "desc") {
          rows.sort((a, b) => b.generation - a.generation);
        }
        return hydrateMatch(rows[0] ?? null, include);
      },
    },
    delivery: {
      async aggregate({ where }) {
        const rows = [...state.deliveries.values()].filter((d) =>
          where?.matchId ? d.matchId === where.matchId : true
        );
        if (rows.length === 0) {
          return { _count: { _all: 0 }, _min: { seq: null }, _max: { seq: null } };
        }
        const seqs = rows.map((d) => d.seq);
        return {
          _count: { _all: rows.length },
          _min: { seq: Math.min(...seqs) },
          _max: { seq: Math.max(...seqs) },
        };
      },
      async findMany({ where }) {
        return [...state.deliveries.values()]
          .filter((d) => (where?.matchId ? d.matchId === where.matchId : true))
          .sort((a, b) => a.seq - b.seq);
      },
    },
  };
}

function createFakeScheduler() {
  let nextId = 1;
  const timers = new Map();
  return {
    pendingCount: () => timers.size,
    setTimeout(fn, ms) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    runNext() {
      const first = timers.entries().next().value;
      if (!first) {
        return false;
      }
      const [id, timer] = first;
      timers.delete(id);
      timer.fn();
      return true;
    },
  };
}

async function flushPromises() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function buildTestMatch(configOverrides = {}) {
  return createMatch({
    matchId: "demo",
    config: {
      oversPerInnings: 1,
      ballsPerOver: 6,
      maxWickets: 2,
      ...configOverrides,
    },
    teamA: {
      id: "ind",
      name: "India",
      shortName: "IND",
      players: [
        { id: "ind-1", name: "Batter One", role: "BATTER" },
        { id: "ind-2", name: "Batter Two", role: "BATTER" },
        { id: "ind-3", name: "Batter Three", role: "BATTER" },
      ],
    },
    teamB: {
      id: "aus",
      name: "Australia",
      shortName: "AUS",
      players: [
        { id: "aus-1", name: "Opener One", role: "BATTER" },
        { id: "aus-2", name: "Opener Two", role: "BATTER" },
        { id: "aus-3", name: "Finisher Three", role: "BATTER" },
      ],
    },
  });
}

describe("Stage 5B: Recovery service and restart integration", () => {
  it("returns NO_MATCH when no persisted demo match exists", async () => {
    const prisma = createFakePrisma();
    const repo = createMatchRepository(prisma);
    const recovery = createRecoveryService(repo);

    const result = await recovery.recoverMatch({ logicalId: "demo" });
    assert.equal(result.outcome, RECOVERY_OUTCOME.NO_MATCH);
    assert.equal(result.resumeAction, RESUME_ACTION.NONE);
    assert.equal(result.match, null);
    assert.equal(result.lastSeq, 0);
    assert.equal(result.nextSeq, 1);
  });

  it("recovers an active first innings including wides/no-balls where seq exceeds legalBalls", async () => {
    const prisma = createFakePrisma();
    const repo = createMatchRepository(prisma);
    const recovery = createRecoveryService(repo);
    let match = buildTestMatch();

    let meta = await repo.createNextGeneration({
      logicalId: "demo",
      matchId: "demo-gen-2",
      generation: 2,
      match,
    });
    let version = meta.version;

    const inputs = [
      { extrasType: EXTRAS_TYPES.WIDE, extras: 1, seq: 1, timestamp: "2026-12-26T17:00:00.000Z" },
      { extrasType: EXTRAS_TYPES.NO_BALL, extras: 1, batterRuns: 2, seq: 2, timestamp: "2026-12-26T17:00:03.000Z" },
      { batterRuns: 4, seq: 3, timestamp: "2026-12-26T17:00:06.000Z" },
    ];

    for (const input of inputs) {
      const res = recordDelivery(match, input);
      const commit = await repo.commitDelivery({
        matchId: "demo-gen-2",
        expectedVersion: version,
        match: res.match,
        deliveryResult: res,
        deliveryInput: input,
      });
      match = res.match;
      version = commit.version;
    }

    const recovered = await recovery.recoverMatch({ logicalId: "demo" });
    assert.equal(recovered.outcome, RECOVERY_OUTCOME.RECOVERED_ACTIVE);
    assert.equal(recovered.resumeAction, RESUME_ACTION.RESUME_FIRST_INNINGS);
    assert.equal(recovered.matchId, "demo-gen-2");
    assert.equal(recovered.generation, 2);
    assert.equal(recovered.version, 3);
    assert.equal(recovered.lastSeq, 3);
    assert.equal(recovered.nextSeq, 4);
    assert.equal(recovered.match.state.innings[0].legalBalls, 1);
    assert.equal(recovered.match.state.innings[0].score, 8);
  });

  it("recovers during innings break, after second-innings start, and on completed match without starting a worker", async () => {
    const prisma = createFakePrisma();
    const repo = createMatchRepository(prisma);
    const recovery = createRecoveryService(repo);
    let match = buildTestMatch();

    const meta = await repo.createNextGeneration({
      logicalId: "demo",
      matchId: "demo-gen-1",
      generation: 1,
      match,
    });
    let version = meta.version;

    // Finish innings 1 (6 singles)
    for (let i = 0; i < 6; i += 1) {
      const input = { batterRuns: 1, seq: i + 1, timestamp: "2026-12-26T17:01:00.000Z" };
      const res = recordDelivery(match, input);
      const commit = await repo.commitDelivery({
        matchId: "demo-gen-1",
        expectedVersion: version,
        match: res.match,
        deliveryResult: res,
        deliveryInput: input,
      });
      match = res.match;
      version = commit.version;
    }

    // 1. Innings break recovery
    const atBreak = await recovery.recoverMatch({ logicalId: "demo" });
    assert.equal(atBreak.outcome, RECOVERY_OUTCOME.RECOVERED_INNINGS_BREAK);
    assert.equal(atBreak.resumeAction, RESUME_ACTION.RESUME_INNINGS_BREAK);
    assert.equal(atBreak.lastSeq, 6);
    assert.equal(atBreak.nextSeq, 7);
    assert.equal(atBreak.match.state.innings[0].status, INNINGS_STATUS.COMPLETED);
    assert.equal(atBreak.match.state.innings[1].status, INNINGS_STATUS.PENDING);

    // 2. Transition to second innings and recover active second innings
    match = beginSecondInnings(match);
    const trans = await repo.persistInningsTransition({
      matchId: "demo-gen-1",
      expectedVersion: version,
      match,
    });
    version = trans.version;

    const inSecond = await recovery.recoverMatch({ logicalId: "demo" });
    assert.equal(inSecond.outcome, RECOVERY_OUTCOME.RECOVERED_ACTIVE);
    assert.equal(inSecond.resumeAction, RESUME_ACTION.RESUME_SECOND_INNINGS);
    assert.equal(inSecond.match.state.innings[1].target, 7);
    assert.equal(inSecond.lastSeq, 6);
    assert.equal(inSecond.nextSeq, 7);

    // 3. Complete match with winning sixes
    for (const seq of [7, 8]) {
      const input = { batterRuns: 4, seq, timestamp: "2026-12-26T17:01:10.000Z" };
      const res = recordDelivery(match, input);
      const commit = await repo.commitDelivery({
        matchId: "demo-gen-1",
        expectedVersion: version,
        match: res.match,
        deliveryResult: res,
        deliveryInput: input,
      });
      match = res.match;
      version = commit.version;
    }

    const completed = await recovery.recoverMatch({ logicalId: "demo" });
    assert.equal(completed.outcome, RECOVERY_OUTCOME.RECOVERED_COMPLETED);
    assert.equal(completed.resumeAction, RESUME_ACTION.NONE);
    assert.equal(completed.match.state.result.outcome, MATCH_OUTCOME.WIN);
    assert.equal(completed.match.state.result.winnerTeamId, "aus");

    // Controller handles RECOVERED_COMPLETED by entering RECYCLING without starting a worker.
    const scheduler = createFakeScheduler();
    const controller = createDemoMatchController({
      matchConfig: { oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 },
      recycleDelayMs: 2500,
      deliveryIntervalMs: 500,
      inningsBreakMs: 500,
      scheduler,
      random: () => 0.35,
      persistence: { repository: repo },
    });

    const startRes = await controller.recoverAndStart();
    assert.equal(startRes.outcome, RECOVERY_OUTCOME.RECOVERED_COMPLETED);
    assert.equal(startRes.started, false);
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.RECYCLING);
    assert.equal(controller.getActiveOrchestratorCount(), 0);
    assert.equal(scheduler.pendingCount(), 1);

    // Recycle timer launches fresh generation 2 starting at seq 1.
    scheduler.runNext();
    await flushPromises();
    assert.equal(controller.getGeneration(), 2);
    assert.equal(controller.getCurrentInstanceId(), "demo-gen-2");
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.RUNNING);
    controller.stop();
  });

  it("rejects corrupt snapshots, unsupported versions, sequence mismatches, and DB/snapshot disagreements", async () => {
    const prisma = createFakePrisma();
    const repo = createMatchRepository(prisma);
    const recovery = createRecoveryService(repo);
    let match = buildTestMatch();

    await repo.createNextGeneration({
      logicalId: "demo",
      matchId: "demo-gen-1",
      generation: 1,
      match,
    });

    const raw = prisma.rawState();

    // 1. Unsupported snapshot version
    raw.snapshots.get("demo-gen-1").schemaVersion = 99;
    await assert.rejects(
      () => recovery.recoverMatch({ logicalId: "demo" }),
      (err) => err instanceof RecoveryError && err.code === "UNSUPPORTED_SNAPSHOT_VERSION"
    );
    raw.snapshots.get("demo-gen-1").schemaVersion = SNAPSHOT_SCHEMA_VERSION;

    // 2. Snapshot matchId mismatch
    raw.snapshots.get("demo-gen-1").matchId = "other-match";
    await assert.rejects(
      () => recovery.recoverMatch({ logicalId: "demo" }),
      (err) => err instanceof RecoveryError && err.code === "MATCH_ID_MISMATCH"
    );
    raw.snapshots.get("demo-gen-1").matchId = "demo-gen-1";

    // 3. Snapshot/delivery sequence mismatch
    raw.snapshots.get("demo-gen-1").lastSeq = 5;
    await assert.rejects(
      () => recovery.recoverMatch({ logicalId: "demo" }),
      (err) => err instanceof RecoveryError && err.code === "SEQUENCE_MISMATCH"
    );
    raw.snapshots.get("demo-gen-1").lastSeq = 0;

    // 4. DB status mismatch vs snapshot status
    raw.matches.get("demo-gen-1").status = MATCH_STATUS.LIVE;
    await assert.rejects(
      () => recovery.recoverMatch({ logicalId: "demo" }),
      (err) => err instanceof RecoveryError && err.code === "STATUS_MISMATCH"
    );
    raw.matches.get("demo-gen-1").status = MATCH_STATUS.UPCOMING;

    // 5. Innings score mismatch
    const inn1 = [...raw.innings.values()].find((i) => i.inningsNumber === 1);
    inn1.score = 42;
    await assert.rejects(
      () => recovery.recoverMatch({ logicalId: "demo" }),
      (err) => err instanceof RecoveryError && err.code === "INNINGS_MISMATCH"
    );
    inn1.score = 0;

    // 6. Valid v1 snapshot passes migration codec cleanly
    const migrated = migrateSnapshot({ config: match.config, state: match.state }, 1);
    assert.equal(migrated.schemaVersion, SNAPSHOT_SCHEMA_VERSION);
    assert.deepEqual(migrated.match.config, match.config);

    // Corrupt v1 payload missing config/state throws CORRUPT_SNAPSHOT
    assert.throws(
      () => migrateSnapshot({ bad: true }, 1),
      (err) => err instanceof RecoveryError && err.code === "CORRUPT_SNAPSHOT"
    );

    // Missing migrator for unknown version throws
    assert.throws(
      () => migrateSnapshot({ config: match.config, state: match.state }, 2),
      (err) => err instanceof RecoveryError && err.code === "UNSUPPORTED_SNAPSHOT_VERSION"
    );

    // 7. ABANDONED match is not resumed
    raw.matches.get("demo-gen-1").status = MATCH_STATUS.ABANDONED;
    raw.snapshots.get("demo-gen-1").snapshot.state.status = MATCH_STATUS.ABANDONED;
    const abandonedController = createDemoMatchController({
      scheduler: createFakeScheduler(),
      persistence: { repository: repo },
    });
    const abandonedRes = await abandonedController.recoverAndStart();
    assert.equal(abandonedRes.started, false);
    assert.equal(abandonedRes.outcome, RECOVERY_OUTCOME.UNRECOVERABLE_ABANDONED);
    assert.equal(abandonedController.getStatus(), CONTROLLER_STATUS.STOPPED);
    assert.equal(abandonedController.getActiveOrchestratorCount(), 0);
  });

  it("handles duplicate recovery calls and database failure on startup without starting a worker", async () => {
    const prisma = createFakePrisma();
    const repo = createMatchRepository(prisma);
    const scheduler = createFakeScheduler();
    const errors = [];

    const controller = createDemoMatchController({
      matchConfig: { oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 },
      deliveryIntervalMs: 500,
      inningsBreakMs: 500,
      recycleDelayMs: 500,
      scheduler,
      random: () => 0.35,
      persistence: { repository: repo },
      onError: (p) => errors.push(p),
    });

    // Simulate DB unavailable during recovery
    const failingRecovery = {
      async recoverMatch() {
        throw new Error("DB connection refused");
      },
    };
    const dbDownController = createDemoMatchController({
      scheduler: createFakeScheduler(),
      persistence: { repository: repo },
      recoveryService: failingRecovery,
      onError: (p) => errors.push(p),
    });

    const failRes = await dbDownController.recoverAndStart();
    assert.equal(failRes.started, false);
    assert.equal(failRes.outcome, "ERROR");
    assert.equal(dbDownController.getStatus(), CONTROLLER_STATUS.STOPPED);
    assert.equal(dbDownController.getActiveOrchestratorCount(), 0);
    assert.match(dbDownController.getLastError().message, /DB connection refused/);

    // Duplicate recovery calls on the same controller do not start duplicate workers.
    const [first, second] = await Promise.all([
      controller.recoverAndStart(),
      controller.recoverAndStart(),
    ]);
    await flushPromises();
    assert.equal(first.started, true);
    assert.equal(second.started, false);
    assert.equal(second.outcome, "ALREADY_ACTIVE");
    assert.equal(controller.getActiveOrchestratorCount(), 1);
    controller.stop();
  });

  it("simulates full process restart including an uncommitted crash window and resumes cleanly to completion", async () => {
    const prisma = createFakePrisma();
    const repo = createMatchRepository(prisma);
    const scheduler1 = createFakeScheduler();
    const seenSeqs = [];

    // 1. Start demo match (process instance #1)
    const controller1 = createDemoMatchController({
      matchConfig: { oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 },
      deliveryIntervalMs: 500,
      inningsBreakMs: 500,
      recycleDelayMs: 5000,
      scheduler: scheduler1,
      random: () => 0.35, // 1 run per ball (tie 6 vs 6)
      persistence: { repository: repo },
      onDelivery: ({ event }) => seenSeqs.push(`p1:${event.seq}`),
    });

    await controller1.recoverAndStart();
    await flushPromises();

    // Commit balls 2 and 3 (total 3 committed deliveries)
    scheduler1.runNext();
    await flushPromises();
    scheduler1.runNext();
    await flushPromises();
    assert.deepEqual(seenSeqs, ["p1:1", "p1:2", "p1:3"]);

    // 2. Simulate crash AFTER delivery 4 is generated but BEFORE DB transaction commits
    prisma.setFailure("delivery.create");
    scheduler1.runNext();
    await flushPromises();
    assert.deepEqual(seenSeqs, ["p1:1", "p1:2", "p1:3"]);
    assert.equal(controller1.getLastSeq(), 3);

    // 3. Stop and discard process instance #1 completely
    controller1.stop();
    prisma.setFailure(null);

    // 4. Boot fresh process instance #2 and recover persisted state
    const scheduler2 = createFakeScheduler();
    const completions2 = [];
    const controller2 = createDemoMatchController({
      matchConfig: { oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 },
      deliveryIntervalMs: 500,
      inningsBreakMs: 500,
      recycleDelayMs: 5000,
      scheduler: scheduler2,
      random: () => 0.35,
      persistence: { repository: repo },
      onDelivery: ({ event }) => seenSeqs.push(`p2:${event.seq}`),
      onMatchComplete: (p) => completions2.push(p),
    });

    const recovered = await controller2.recoverAndStart();
    await flushPromises();

    assert.equal(recovered.outcome, RECOVERY_OUTCOME.RECOVERED_ACTIVE);
    assert.equal(recovered.instanceId, "demo-gen-1");
    assert.equal(recovered.generation, 1);
    assert.equal(recovered.lastSeq, 3);
    assert.equal(recovered.nextSeq, 4);
    assert.equal(controller2.getStatus(), CONTROLLER_STATUS.RUNNING);
    assert.equal(controller2.getOrchestratorStatus(), ORCHESTRATOR_STATUS.FIRST_INNINGS);

    // Finish match from seq 4 through 12.
    let guard = 0;
    while (completions2.length === 0 && guard < 30) {
      scheduler2.runNext();
      await flushPromises();
      guard += 1;
    }

    assert.equal(completions2.length, 1);
    assert.deepEqual(seenSeqs, [
      "p1:1",
      "p1:2",
      "p1:3",
      "p2:4",
      "p2:5",
      "p2:6",
      "p2:7",
      "p2:8",
      "p2:9",
      "p2:10",
      "p2:11",
      "p2:12",
    ]);

    const finalDeliveries = await repo.getMatchDeliveries("demo-gen-1");
    assert.deepEqual(
      finalDeliveries.map((d) => d.seq),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
    );

    const finalSnap = await repo.getMatchSnapshot("demo-gen-1");
    assert.equal(finalSnap.status, MATCH_STATUS.COMPLETED);
    assert.equal(finalSnap.resultOutcome, MATCH_OUTCOME.TIE);
    assert.equal(finalSnap.snapshot.lastSeq, 12);

    controller2.stop();
  });
});
