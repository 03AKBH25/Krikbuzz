import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DISMISSAL_TYPES,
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
  DEMO_MATCH_ID,
  ORCHESTRATOR_STATUS,
  PAUSE_REASON,
  WORKER_STATUS,
  createDemoMatchController,
  createMatchOrchestrator,
  createSimulatorWorker,
} from "../../simulator/index.js";
import {
  OptimisticConcurrencyError,
  PersistenceError,
  SNAPSHOT_SCHEMA_VERSION,
  createMatchRepository,
} from "../index.js";
import { createDeliveryReplayService, createDeliveryPublisher } from "../../realtime/index.js";

function createFakePrisma({ failOn = null } = {}) {
  let state = {
    matches: new Map(),
    innings: new Map(),
    deliveries: new Map(),
    snapshots: new Map(),
  };
  let idCounter = 1;
  let failureConfig = failOn;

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
                const err = new Error(
                  "Unique constraint failed on Match(logicalId, generation)"
                );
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
          for (const inn of db.innings.values()) {
            if (inn.matchId === data.matchId && inn.inningsNumber === data.inningsNumber) {
              const err = new Error("Unique constraint failed on Innings(matchId, inningsNumber)");
              err.code = "P2002";
              throw err;
            }
          }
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
          if (!existing) {
            throw new Error(`Innings ${where.id} not found`);
          }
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
          if (db.snapshots.has(data.matchId)) {
            const err = new Error("Unique constraint failed on MatchSnapshot.matchId");
            err.code = "P2002";
            throw err;
          }
          const row = { id: nextId("snap"), ...data };
          db.snapshots.set(row.matchId, row);
          return row;
        },
        async updateMany({ where, data }) {
          maybeFail("matchSnapshot.updateMany");
          const existing = db.snapshots.get(where.matchId);
          if (!existing || existing.version !== where.version ||
              (where.lastSeq !== undefined && existing.lastSeq !== where.lastSeq)) {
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
    setFailure(op) {
      failureConfig = op;
    },
    dump() {
      return structuredClone({
        matches: [...state.matches.values()],
        innings: [...state.innings.values()],
        deliveries: [...state.deliveries.values()],
        snapshots: [...state.snapshots.values()],
      });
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
        const row = state.matches.get(where.id);
        if (!row) {
          return null;
        }
        const out = { ...row };
        if (include?.snapshot) {
          out.snapshot = state.snapshots.get(row.id) ?? null;
        }
        if (include?.innings) {
          out.innings = [...state.innings.values()]
            .filter((inn) => inn.matchId === row.id)
            .sort((a, b) => a.inningsNumber - b.inningsNumber);
        }
        return out;
      },
    },
    delivery: {
      async findMany({ where, take, include }) {
        return [...state.deliveries.values()]
          .filter((d) => {
            if (where.matchId && d.matchId !== where.matchId) {
              return false;
            }
            if (where.seq && (d.seq <= where.seq.gt || d.seq > where.seq.lte)) return false;
            if (where.innings?.inningsNumber !== undefined) {
              const inn = state.innings.get(d.inningsId);
              return inn?.inningsNumber === where.innings.inningsNumber;
            }
            return true;
          })
          .sort((a, b) => a.seq - b.seq)
          .slice(0, take)
          .map((d) => include?.innings
            ? { ...d, innings: { inningsNumber: state.innings.get(d.inningsId)?.inningsNumber } }
            : d);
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

function buildTestMatch(matchId = "demo", configOverrides = {}) {
  return createMatch({
    matchId,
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

describe("Stage 5A: Match repository and atomic persistence", () => {
  it("replays committed state after repository restart and reconciles a lost notification", async () => {
    const prisma = createFakePrisma();
    const repo = createMatchRepository(prisma);
    let match = buildTestMatch();
    await repo.createMatchInstance({ matchId: "demo-gen-1", logicalId: "demo", match });
    for (let seq = 1; seq <= 3; seq++) {
      const input = { batterRuns: 1, seq };
      const result = recordDelivery(match, input);
      await repo.commitDelivery({
        matchId: "demo-gen-1", expectedVersion: seq - 1, match: result.match,
        deliveryResult: result, deliveryInput: input,
      });
      match = result.match;
    }
    const restarted = createMatchRepository(prisma);
    const replay = createDeliveryReplayService({ matchRepository: restarted });
    const page = await replay.getPage("demo-gen-1", { since: 1, limit: 1 });
    assert.deepEqual(page.events.map((event) => event.seq), [2]);
    assert.equal(page.events[0].delivery.inningsNumber, 1);
    assert.equal(page.events[0].matchState.state.innings[0].score, 2);
    assert.equal(page.hasMore, true);
    const published = [];
    const publisher = createDeliveryPublisher({ replayService: replay, publish: (event) => published.push(event) });
    try {
      await publisher.reconcile(["demo-gen-1"]);
      await flushPromises();
      assert.deepEqual(published.map((event) => event.seq), [1, 2, 3]);
      await publisher.reconcile(["demo-gen-1"]);
      await flushPromises();
      assert.equal(published.length, 3);
    } finally { publisher.close(); }
  });
  it("notifies only after commit and never on rollback", async () => {
    const prisma = createFakePrisma();
    const notifications = [];
    const repo = createMatchRepository(prisma, {
      onDeliveryCommitted(notification) {
        assert.equal(prisma.dump().deliveries.length, 1);
        notifications.push(notification);
      },
    });
    const initial = buildTestMatch();
    await repo.createMatchInstance({ matchId: "demo-gen-1", logicalId: "demo", match: initial });
    const transaction = prisma.$transaction.bind(prisma);
    let release;
    let entered;
    const gate = new Promise((resolve) => { release = resolve; });
    const started = new Promise((resolve) => { entered = resolve; });
    prisma.$transaction = (fn, options) => transaction(async (tx) => {
      const result = await fn(tx);
      entered();
      await gate;
      return result;
    }, options);
    const input = { batterRuns: 4, seq: 1 };
    const result = recordDelivery(initial, input);
    const pending = repo.commitDelivery({
      matchId: "demo-gen-1", expectedVersion: 0, match: result.match,
      deliveryResult: result, deliveryInput: input,
    });
    await started;
    assert.equal(notifications.length, 0);
    assert.equal(prisma.dump().deliveries.length, 0);
    release();
    await pending;
    assert.equal(notifications.length, 1);
    assert.deepEqual(prisma.dump().deliveries[0].matchState.state, result.match.state);
    prisma.$transaction = transaction;
    prisma.setFailure("matchSnapshot.updateMany");
    const nextInput = { batterRuns: 1, seq: 2 };
    const next = recordDelivery(result.match, nextInput);
    await assert.rejects(repo.commitDelivery({
      matchId: "demo-gen-1", expectedVersion: 1, match: next.match,
      deliveryResult: next, deliveryInput: nextInput,
    }));
    assert.equal(notifications.length, 1);
    assert.equal(prisma.dump().deliveries.length, 1);
  });
  it("creates initial match instance, innings, and complete versioned runtime snapshot", async () => {
    const prisma = createFakePrisma();
    const repo = createMatchRepository(prisma);
    const match = buildTestMatch("demo");

    const created = await repo.createMatchInstance({
      matchId: "demo-gen-1",
      logicalId: "demo",
      generation: 1,
      match,
    });

    assert.equal(created.matchId, "demo-gen-1");
    assert.equal(created.logicalId, "demo");
    assert.equal(created.generation, 1);
    assert.equal(created.version, 0);
    assert.equal(created.lastSeq, 0);
    assert.equal(created.schemaVersion, SNAPSHOT_SCHEMA_VERSION);

    const persisted = await repo.getMatchSnapshot("demo-gen-1");
    assert.equal(persisted.innings.length, 2);
    assert.equal(persisted.snapshot.schemaVersion, SNAPSHOT_SCHEMA_VERSION);
    assert.deepEqual(persisted.snapshot.snapshot, {
      config: match.config,
      state: match.state,
    });

    // Rejects duplicate (logicalId, generation).
    await assert.rejects(
      () =>
        repo.createNextGeneration({
          logicalId: "demo",
          matchId: "demo-gen-1-dup",
          generation: 1,
          match,
        }),
      (err) => err instanceof PersistenceError && err.code === "DUPLICATE_MATCH_INSTANCE"
    );
  });

  it("commits delivery atomically and rolls back on delivery, innings, snapshot, duplicate seq, or version failures", async () => {
    const prisma = createFakePrisma();
    const repo = createMatchRepository(prisma);
    const initial = buildTestMatch("demo");

    await repo.createMatchInstance({
      matchId: "demo-gen-1",
      logicalId: "demo",
      generation: 1,
      match: initial,
    });

    const deliveryInput = {
      batterRuns: 0,
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-1",
      incomingBatterId: "ind-3",
      battersCrossed: true,
      seq: 1,
      timestamp: "2026-12-26T07:35:00.000Z",
    };
    const deliveryResult = recordDelivery(initial, deliveryInput);

    // 1. Successful atomic commit
    const committed = await repo.commitDelivery({
      matchId: "demo-gen-1",
      expectedVersion: 0,
      match: deliveryResult.match,
      deliveryResult,
      deliveryInput,
    });
    assert.equal(committed.version, 1);
    assert.equal(committed.lastSeq, 1);

    const deliveries = await repo.getMatchDeliveries("demo-gen-1");
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].dismissedPlayerId, "ind-1");
    assert.equal(deliveries[0].incomingBatterId, "ind-3");
    assert.equal(deliveries[0].battersCrossed, true);

    // 2. Duplicate sequence rejection
    await assert.rejects(
      () =>
        repo.commitDelivery({
          matchId: "demo-gen-1",
          expectedVersion: 1,
          match: deliveryResult.match,
          deliveryResult,
          deliveryInput,
        }),
      (err) => err instanceof PersistenceError && err.code === "DUPLICATE_SEQUENCE"
    );

    const nextInput = { batterRuns: 4, seq: 2, timestamp: "2026-12-26T07:35:03.000Z" };
    const nextResult = recordDelivery(deliveryResult.match, nextInput);
    const beforeRollback = prisma.dump();

    // 3. Optimistic concurrency conflict rolls back delivery insert
    await assert.rejects(
      () =>
        repo.commitDelivery({
          matchId: "demo-gen-1",
          expectedVersion: 0, // stale version!
          match: nextResult.match,
          deliveryResult: nextResult,
          deliveryInput: nextInput,
        }),
      (err) => err instanceof OptimisticConcurrencyError
    );
    assert.deepEqual(prisma.dump(), beforeRollback);

    // 4. Innings update failure rolls back entire transaction
    prisma.setFailure("innings.update");
    await assert.rejects(
      () =>
        repo.commitDelivery({
          matchId: "demo-gen-1",
          expectedVersion: 1,
          match: nextResult.match,
          deliveryResult: nextResult,
          deliveryInput: nextInput,
        }),
      /innings\.update/
    );
    assert.deepEqual(prisma.dump(), beforeRollback);

    // 5. Snapshot update failure rolls back entire transaction
    prisma.setFailure("matchSnapshot.updateMany");
    await assert.rejects(
      () =>
        repo.commitDelivery({
          matchId: "demo-gen-1",
          expectedVersion: 1,
          match: nextResult.match,
          deliveryResult: nextResult,
          deliveryInput: nextInput,
        }),
      /matchSnapshot\.updateMany/
    );
    assert.deepEqual(prisma.dump(), beforeRollback);

    // 6. Delivery insert failure rolls back entire transaction
    prisma.setFailure("delivery.create");
    await assert.rejects(
      () =>
        repo.commitDelivery({
          matchId: "demo-gen-1",
          expectedVersion: 1,
          match: nextResult.match,
          deliveryResult: nextResult,
          deliveryInput: nextInput,
        }),
      /delivery\.create/
    );
    assert.deepEqual(prisma.dump(), beforeRollback);
    prisma.setFailure(null);
  });

  it("persists innings transition, final match result/tie idempotently, and isolates multiple generations", async () => {
    const prisma = createFakePrisma();
    const repo = createMatchRepository(prisma);
    let match = buildTestMatch("demo");

    let meta = await repo.createNextGeneration({
      logicalId: "demo",
      matchId: "demo-gen-1",
      generation: 1,
      match,
    });
    let version = meta.version;

    // Play 6 singles in Innings 1
    for (let i = 0; i < 6; i += 1) {
      const input = { batterRuns: 1, seq: i + 1, timestamp: "2026-12-26T07:36:00.000Z" };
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

    // Transition to Innings 2
    match = beginSecondInnings(match);
    const trans = await repo.persistInningsTransition({
      matchId: "demo-gen-1",
      expectedVersion: version,
      match,
    });
    version = trans.version;
    assert.equal(trans.target, 7);

    // Play 6 singles in Innings 2 -> TIE (6 vs 6)
    for (let i = 0; i < 6; i += 1) {
      const input = { batterRuns: 1, seq: 7 + i, timestamp: "2026-12-26T07:36:10.000Z" };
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

    const gen1Persisted = await repo.getMatchSnapshot("demo-gen-1");
    assert.equal(gen1Persisted.status, MATCH_STATUS.COMPLETED);
    assert.equal(gen1Persisted.resultOutcome, MATCH_OUTCOME.TIE);
    assert.equal(gen1Persisted.winnerTeamId, null);
    assert.equal(gen1Persisted.innings.length, 2);

    // Idempotent completion call does not overwrite or fail
    const dupComplete = await repo.persistMatchCompletion({
      matchId: "demo-gen-1",
      expectedVersion: version,
      match,
    });
    assert.equal(dupComplete.alreadyCompleted, true);

    // Generation 2 is completely isolated from generation 1
    const gen2Match = buildTestMatch("demo");
    await repo.createNextGeneration({
      logicalId: "demo",
      matchId: "demo-gen-2",
      generation: 2,
      match: gen2Match,
    });

    const gen1Deliveries = await repo.getMatchDeliveries("demo-gen-1");
    const gen2Deliveries = await repo.getMatchDeliveries("demo-gen-2");
    assert.equal(gen1Deliveries.length, 12);
    assert.equal(gen2Deliveries.length, 0);
  });

  it("halts worker without advancing in-memory state or sequence when commit fails", async () => {
    const prisma = createFakePrisma();
    const repo = createMatchRepository(prisma);
    const scheduler = createFakeScheduler();
    const initial = buildTestMatch("demo");

    await repo.createMatchInstance({
      matchId: "demo-gen-1",
      logicalId: "demo",
      generation: 1,
      match: initial,
    });

    prisma.setFailure("matchSnapshot.updateMany");
    const errors = [];

    const worker = createSimulatorWorker(initial, {
      scheduler,
      random: () => 0.7, // FOUR
      persistence: { repository: repo, matchId: "demo-gen-1", initialVersion: 0 },
      onError: (p) => errors.push(p),
    });

    worker.start();
    assert.equal(worker.isProcessing(), true);
    await flushPromises();

    assert.equal(worker.getStatus(), WORKER_STATUS.PAUSED);
    assert.equal(worker.getPauseReason(), PAUSE_REASON.ERROR);
    assert.equal(worker.isProcessing(), false);
    assert.equal(worker.getLastSeq(), null);
    assert.equal(worker.getNextSeq(), 1);
    assert.equal(worker.getSnapshotVersion(), 0);
    assert.equal(worker.getMatchState().state.innings[0].score, 0);
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(errors.length, 1);

    const deliveries = await repo.getMatchDeliveries("demo-gen-1");
    assert.equal(deliveries.length, 0);
  });

  it("integrates persistence end-to-end with demoMatchController and prevents startup on initial persistence failure", async () => {
    const prisma = createFakePrisma({ failOn: "match.create" });
    const repo = createMatchRepository(prisma);
    const scheduler = createFakeScheduler();
    const errors = [];

    const failingController = createDemoMatchController({
      matchConfig: { oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 },
      scheduler,
      random: () => 0.35,
      persistence: { repository: repo },
      onError: (p) => errors.push(p),
    });

    failingController.start();
    await flushPromises();
    assert.equal(failingController.getStatus(), CONTROLLER_STATUS.STOPPED);
    assert.equal(failingController.getActiveOrchestratorCount(), 0);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].source, "persistence");

    // Now allow persistence and run a complete demo match through completion.
    prisma.setFailure(null);
    const completions = [];

    const controller = createDemoMatchController({
      matchConfig: { oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 },
      deliveryIntervalMs: 500,
      inningsBreakMs: 1000,
      recycleDelayMs: 2000,
      scheduler,
      random: () => 0.35, // 1 run each ball -> tie 6 vs 6
      persistence: { repository: repo },
      onMatchComplete: (p) => completions.push(p),
    });

    controller.start();
    await flushPromises();

    // Drive timers until gen 1 completes.
    let guard = 0;
    while (completions.length === 0 && guard < 40) {
      scheduler.runNext();
      await flushPromises();
      guard += 1;
    }

    assert.equal(completions.length, 1);
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.RECYCLING);

    const persisted = await repo.getMatchSnapshot("demo-gen-1");
    assert.equal(persisted.status, MATCH_STATUS.COMPLETED);
    assert.equal(persisted.resultOutcome, MATCH_OUTCOME.TIE);
    assert.equal(persisted.snapshot.snapshot.state.status, MATCH_STATUS.COMPLETED);
    assert.equal(persisted.snapshot.snapshot.state.innings[0].score, 6);
    assert.equal(persisted.snapshot.snapshot.state.innings[1].score, 6);
    assert.equal(persisted.snapshot.lastSeq, 12);
    assert.equal(persisted.snapshot.version, 13); // 12 deliveries + 1 innings transition

    const deliveries = await repo.getMatchDeliveries("demo-gen-1");
    assert.equal(deliveries.length, 12);
    assert.deepEqual(
      deliveries.map((d) => d.seq),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
    );

    controller.stop();
  });
});
