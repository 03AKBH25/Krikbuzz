import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DISMISSAL_TYPES,
  INNINGS_END_REASON,
  INNINGS_STATUS,
  MATCH_STATUS,
  beginSecondInnings,
  createMatch,
  recordDelivery,
} from "../../engine/index.js";
import {
  DEFAULT_DELIVERY_INTERVAL_MS,
  PAUSE_REASON,
  WORKER_STATUS,
  createSimulatorWorker,
  getMaxOversPerBowler,
  selectEligibleBowler,
} from "../index.js";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function createFakeScheduler() {
  let nextId = 1;
  const timers = new Map();
  const scheduledDelays = [];

  return {
    scheduledDelays,
    pendingCount: () => timers.size,
    setTimeout(fn, ms) {
      const id = nextId;
      nextId += 1;
      scheduledDelays.push(ms);
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    runNext() {
      const firstEntry = timers.entries().next().value;
      if (!firstEntry) {
        return false;
      }
      const [id, timer] = firstEntry;
      timers.delete(id);
      timer.fn();
      return true;
    },
  };
}

function buildTestMatch({
  oversPerInnings = 2,
  ballsPerOver = 6,
  maxWickets = 3,
  teamAPlayers = 4,
  teamBPlayers = 2,
} = {}) {
  const playersA = Array.from({ length: teamAPlayers }, (_, idx) => ({
    id: `ind-${idx + 1}`,
    name: `India Player ${idx + 1}`,
    role: "BATTER",
  }));
  const playersB = Array.from({ length: teamBPlayers }, (_, idx) => ({
    id: `aus-${idx + 1}`,
    name: `Australia Player ${idx + 1}`,
    role: "BOWLER",
  }));

  return createMatch({
    matchId: "worker-test",
    config: { oversPerInnings, ballsPerOver, maxWickets },
    teamA: { id: "ind", name: "India", shortName: "IND", players: playersA },
    teamB: { id: "aus", name: "Australia", shortName: "AUS", players: playersB },
  });
}

describe("Stage 4B: Continuous simulator worker", () => {
  it("starts, processes deliveries continuously, and uses the default 3000ms interval", () => {
    const scheduler = createFakeScheduler();
    const deliveries = [];

    const worker = createSimulatorWorker(buildTestMatch(), {
      scheduler,
      random: () => 0.35, // ONE run
      getTimestamp: () => "2026-12-25T11:00:00.000Z",
      onDelivery: (payload) => deliveries.push(payload),
    });

    assert.equal(worker.getStatus(), WORKER_STATUS.IDLE);
    assert.equal(worker.isRunning(), false);
    assert.equal(worker.isPaused(), false);

    assert.equal(worker.start(), true);
    assert.equal(worker.isRunning(), true);
    assert.equal(worker.isProcessing(), false);
    assert.equal(deliveries.length, 1);
    assert.equal(scheduler.pendingCount(), 1);
    assert.equal(scheduler.scheduledDelays[0], DEFAULT_DELIVERY_INTERVAL_MS);

    scheduler.runNext();
    scheduler.runNext();
    assert.equal(deliveries.length, 3);
    assert.equal(worker.getMatchState().state.innings[0].score, 3);
    assert.equal(worker.getMatchState().state.innings[0].legalBalls, 3);
    assert.equal(worker.getNextSeq(), 4);

    worker.stop();
    assert.equal(worker.getStatus(), WORKER_STATUS.STOPPED);
    assert.equal(scheduler.pendingCount(), 0);
  });

  it("respects a custom interval and prevents overlapping processing", () => {
    const scheduler = createFakeScheduler();
    let sawProcessingTrue = false;
    let sawPendingDuringCallback = false;

    const worker = createSimulatorWorker(buildTestMatch(), {
      intervalMs: 1250,
      scheduler,
      random: () => 0.0, // DOT
      onDelivery: () => {
        sawProcessingTrue = worker.isProcessing();
        // Next delivery must NOT be scheduled until after the current delivery finishes.
        sawPendingDuringCallback = scheduler.pendingCount() > 0;
      },
    });

    worker.start();
    assert.equal(sawProcessingTrue, true);
    assert.equal(sawPendingDuringCallback, false);
    assert.equal(worker.isProcessing(), false);
    assert.deepEqual(scheduler.scheduledDelays, [1250]);

    scheduler.runNext();
    assert.deepEqual(scheduler.scheduledDelays, [1250, 1250]);
    worker.stop();
  });

  it("ignores duplicate start() calls so only one loop runs", () => {
    const scheduler = createFakeScheduler();
    const deliveries = [];

    const worker = createSimulatorWorker(buildTestMatch(), {
      scheduler,
      random: () => 0.0,
      onDelivery: (payload) => deliveries.push(payload),
    });

    assert.equal(worker.start(), true);
    assert.equal(worker.start(), false);
    assert.equal(deliveries.length, 1);
    assert.equal(scheduler.pendingCount(), 1);

    scheduler.runNext();
    assert.equal(deliveries.length, 2);
    assert.equal(scheduler.pendingCount(), 1);
    worker.stop();
  });

  it("stops cleanly while waiting and prevents future deliveries", () => {
    const scheduler = createFakeScheduler();
    const events = [];
    const stops = [];

    const worker = createSimulatorWorker(buildTestMatch(), {
      scheduler,
      random: () => 0.0,
      onDelivery: (payload) => events.push(payload.event),
      onStop: (payload) => stops.push(payload),
    });

    worker.start();
    assert.equal(events.length, 1);
    assert.equal(scheduler.pendingCount(), 1);

    assert.equal(worker.stop(), true);
    assert.equal(worker.getStatus(), WORKER_STATUS.STOPPED);
    assert.equal(worker.getPauseReason(), PAUSE_REASON.STOPPED);
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(stops.length, 1);

    // Calling runNext after stop does nothing.
    assert.equal(scheduler.runNext(), false);
    assert.equal(events.length, 1);
    assert.equal(worker.stop(), false);
  });

  it("stops safely when stop() is called inside onDelivery callback", () => {
    const scheduler = createFakeScheduler();
    let count = 0;

    const worker = createSimulatorWorker(buildTestMatch(), {
      scheduler,
      random: () => 0.35,
      onDelivery: () => {
        count += 1;
        worker.stop();
      },
    });

    worker.start();
    assert.equal(count, 1);
    assert.equal(worker.getStatus(), WORKER_STATUS.STOPPED);
    assert.equal(worker.isProcessing(), false);
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(worker.getMatchState().state.innings[0].score, 1);
  });

  it("selects an eligible next bowler after an over and never repeats the previous bowler consecutively", () => {
    const scheduler = createFakeScheduler();
    const seenBowlers = [];

    const worker = createSimulatorWorker(
      buildTestMatch({ oversPerInnings: 3, ballsPerOver: 6, teamBPlayers: 3 }),
      {
        scheduler,
        random: () => 0.0, // DOT
        onDelivery: ({ event }) => seenBowlers.push(event.bowlerId),
      }
    );

    worker.start();
    for (let i = 0; i < 12; i += 1) {
      scheduler.runNext();
    }

    assert.equal(seenBowlers.length, 13);
    // Over 1: aus-1 (6 balls)
    assert.deepEqual(seenBowlers.slice(0, 6), Array(6).fill("aus-1"));
    // Over 2: aus-2 (6 balls), never aus-1
    assert.deepEqual(seenBowlers.slice(6, 12), Array(6).fill("aus-2"));
    // Over 3 starts with aus-3 (fewest legal balls bowled, different from aus-2)
    assert.equal(seenBowlers[12], "aus-3");

    worker.stop();
  });

  it("pauses and reports missing eligible bowler when only one bowler exists", () => {
    const scheduler = createFakeScheduler();
    const errors = [];
    const pauses = [];

    const worker = createSimulatorWorker(
      buildTestMatch({ oversPerInnings: 2, ballsPerOver: 6, teamBPlayers: 1 }),
      {
        scheduler,
        random: () => 0.0, // DOT
        onError: (payload) => errors.push(payload),
        onPause: (payload) => pauses.push(payload),
      }
    );

    worker.start();
    // Complete Over 1 (balls 2..6), then trigger Over 2 start.
    for (let i = 0; i < 6; i += 1) {
      scheduler.runNext();
    }

    assert.equal(worker.isPaused(), true);
    assert.equal(worker.isRunning(), false);
    assert.equal(worker.isProcessing(), false);
    assert.equal(worker.getPauseReason(), PAUSE_REASON.MISSING_BOWLER);
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0].error.message, /No eligible bowler/);
    assert.equal(pauses.length, 1);
  });

  it("pauses at first-innings completion without automatically starting the second innings", () => {
    const scheduler = createFakeScheduler();
    const inningsEvents = [];
    const pauses = [];

    const worker = createSimulatorWorker(
      buildTestMatch({ oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 }),
      {
        scheduler,
        random: () => 0.35, // ONE run
        onInningsComplete: (payload) => inningsEvents.push(payload),
        onPause: (payload) => pauses.push(payload),
      }
    );

    worker.start();
    for (let i = 0; i < 5; i += 1) {
      scheduler.runNext();
    }

    assert.equal(worker.isPaused(), true);
    assert.equal(worker.getPauseReason(), PAUSE_REASON.INNINGS_COMPLETED);
    assert.equal(worker.isProcessing(), false);
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(inningsEvents.length, 1);
    assert.equal(inningsEvents[0].inningsNumber, 1);
    assert.equal(inningsEvents[0].reason, INNINGS_END_REASON.OVERS_EXHAUSTED);
    assert.equal(pauses.length, 1);

    const state = worker.getMatchState().state;
    assert.equal(state.currentInningsNumber, 1);
    assert.equal(state.innings[0].status, INNINGS_STATUS.COMPLETED);
    assert.equal(state.innings[1].status, INNINGS_STATUS.PENDING);
  });

  it("stops cleanly at match completion and refuses to restart a completed match", () => {
    const scheduler = createFakeScheduler();
    const matchCompletedEvents = [];
    const stopEvents = [];

    // Complete first innings manually with score 6 (target 7).
    let match = buildTestMatch({ oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 });
    for (let i = 0; i < 6; i += 1) {
      match = recordDelivery(match, {
        batterRuns: 1,
        seq: i + 1,
        timestamp: "2026-12-25T11:00:00.000Z",
      }).match;
    }
    const secondReady = beginSecondInnings(match);

    const worker = createSimulatorWorker(secondReady, {
      scheduler,
      initialSeq: 7,
      random: () => 0.85, // SIX
      onMatchComplete: (payload) => matchCompletedEvents.push(payload),
      onStop: (payload) => stopEvents.push(payload),
    });

    // Ball 1: 6 runs (still short of 7).
    worker.start();
    assert.equal(worker.isRunning(), true);
    assert.equal(matchCompletedEvents.length, 0);

    // Ball 2: 6 runs -> total 12 >= 7 -> match completed!
    scheduler.runNext();
    assert.equal(worker.getStatus(), WORKER_STATUS.STOPPED);
    assert.equal(worker.getPauseReason(), PAUSE_REASON.MATCH_COMPLETED);
    assert.equal(worker.isProcessing(), false);
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(matchCompletedEvents.length, 1);
    assert.equal(stopEvents.length, 1);
    assert.equal(worker.getMatchState().state.status, MATCH_STATUS.COMPLETED);
    assert.equal(worker.getMatchState().state.result.winnerTeamId, "aus");

    // Attempting to start again does not start a loop.
    assert.equal(worker.start(), false);
    assert.equal(worker.getStatus(), WORKER_STATUS.STOPPED);
    assert.equal(scheduler.pendingCount(), 0);
  });

  it("isolates callback failures without corrupting state or replaying deliveries", () => {
    const scheduler = createFakeScheduler();
    const errors = [];

    const worker = createSimulatorWorker(buildTestMatch(), {
      scheduler,
      random: () => 0.68, // FOUR
      onDelivery: () => {
        throw new Error("Observer exploded");
      },
      onError: (payload) => errors.push(payload),
    });

    worker.start();
    assert.equal(worker.getMatchState().state.innings[0].score, 4);
    assert.equal(worker.getMatchState().state.innings[0].legalBalls, 1);
    assert.equal(worker.getNextSeq(), 2);
    assert.equal(worker.isProcessing(), false);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].source, "callback");
    assert.match(errors[0].error.message, /Observer exploded/);

    // Next tick still advances cleanly to seq 2 with total 8 (not replaying seq 1).
    scheduler.runNext();
    assert.equal(worker.getMatchState().state.innings[0].score, 8);
    assert.equal(worker.getMatchState().state.innings[0].legalBalls, 2);
    assert.equal(worker.getNextSeq(), 3);
    worker.stop();
  });

  it("resolves a pending deferred batter replacement before generating the next delivery", () => {
    const scheduler = createFakeScheduler();
    const base = buildTestMatch({ maxWickets: 2, teamAPlayers: 3 });
    const afterWicket = recordDelivery(base, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      seq: 1,
      timestamp: "2026-12-25T11:00:00.000Z",
    }).match;

    const worker = createSimulatorWorker(afterWicket, {
      scheduler,
      initialSeq: 2,
      random: () => 0.35, // ONE
    });

    worker.start();
    const innings = worker.getMatchState().state.innings[0];
    assert.equal(innings.battingStats["ind-3"].runs, 1);
    assert.equal(innings.score, 1);
    assert.equal(innings.legalBalls, 2);
    worker.stop();
  });

  it("reconciles an in-flight committed delivery after stop() without stale callbacks or duplicate seq", async () => {
    const scheduler = createFakeScheduler();
    const deferred = createDeferred();
    const commits = [];
    const deliveries = [];
    const errors = [];

    const repository = {
      commitDelivery(payload) {
        commits.push(payload);
        if (commits.length === 1) {
          return deferred.promise;
        }
        return Promise.resolve({
          matchId: payload.matchId,
          deliveryId: `db-${payload.deliveryResult.event.seq}`,
          clientDeliveryId: payload.deliveryId,
          version: payload.expectedVersion + 1,
          lastSeq: payload.deliveryResult.event.seq,
        });
      },
    };

    const worker = createSimulatorWorker(buildTestMatch(), {
      scheduler,
      random: () => 0.35, // ONE
      persistence: { repository, matchId: "race-1", initialVersion: 0 },
      onDelivery: (p) => deliveries.push(p),
      onError: (p) => errors.push(p),
    });

    assert.equal(worker.start(), true);
    assert.equal(worker.isProcessing(), true);
    assert.equal(worker.hasPendingCommit(), true);
    assert.equal(worker.getPendingCommit().deliveryId, "race-1:seq:1");
    assert.equal(commits.length, 1);

    // Stop while commit #1 is still in flight.
    assert.equal(worker.stop(), true);
    assert.equal(worker.getStatus(), WORKER_STATUS.STOPPED);

    // Attempt restart while commit #1 is unsettled -> refused, never stuck in RUNNING.
    assert.equal(worker.start(), false);
    assert.equal(worker.getStatus(), WORKER_STATUS.STOPPED);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].reason, "PENDING_COMMIT");
    assert.equal(commits.length, 1);

    // Commit #1 now resolves with a valid result AFTER stop().
    deferred.resolve({
      matchId: "race-1",
      deliveryId: "db-1",
      clientDeliveryId: "race-1:seq:1",
      version: 1,
      lastSeq: 1,
    });
    await flushMicrotasks();

    // State is reconciled cleanly so commit #1 is never discarded; no stale callbacks fired.
    assert.equal(worker.hasPendingCommit(), false);
    assert.equal(worker.isProcessing(), false);
    assert.equal(worker.getStatus(), WORKER_STATUS.STOPPED);
    assert.equal(worker.getLastSeq(), 1);
    assert.equal(worker.getNextSeq(), 2);
    assert.equal(worker.getSnapshotVersion(), 1);
    assert.equal(worker.getMatchState().state.innings[0].score, 1);
    assert.equal(deliveries.length, 0);
    assert.equal(scheduler.pendingCount(), 0);

    // Restart resumes cleanly at seq 2 / expectedVersion 1.
    assert.equal(worker.start(), true);
    await flushMicrotasks();
    assert.equal(commits.length, 2);
    assert.equal(commits[1].expectedVersion, 1);
    assert.equal(commits[1].deliveryId, "race-1:seq:2");
    assert.equal(worker.getLastSeq(), 2);
    assert.equal(worker.getSnapshotVersion(), 2);
    assert.equal(worker.getMatchState().state.innings[0].score, 2);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].event.seq, 2);
    worker.stop();
  });

  it("blocks blind retries on ambiguous commit rejections and invalid commit results", async () => {
    // Case 1: ambiguous network/timeout rejection
    const deferredReject = createDeferred();
    const errors1 = [];
    const repo1 = {
      commitDelivery: () => deferredReject.promise,
    };

    const worker1 = createSimulatorWorker(buildTestMatch(), {
      scheduler: createFakeScheduler(),
      random: () => 0.7, // FOUR
      persistence: { repository: repo1, matchId: "ambig-1", initialVersion: 0 },
      onError: (p) => errors1.push(p),
    });

    worker1.start();
    deferredReject.reject(new Error("ECONNRESET"));
    await flushMicrotasks();

    assert.equal(worker1.getStatus(), WORKER_STATUS.PAUSED);
    assert.equal(worker1.hasAmbiguousCommit(), true);
    assert.equal(worker1.getAmbiguousCommit().deliveryId, "ambig-1:seq:1");
    assert.equal(worker1.getLastSeq(), null);
    assert.equal(worker1.getNextSeq(), 1);
    assert.equal(worker1.getSnapshotVersion(), 0);
    assert.equal(worker1.getMatchState().state.innings[0].score, 0);

    // Restart must refuse blind retry while commit outcome is ambiguous.
    assert.equal(worker1.start(), false);
    assert.equal(worker1.getStatus(), WORKER_STATUS.PAUSED);
    assert.equal(errors1[errors1.length - 1].reason, "AMBIGUOUS_COMMIT");

    // Case 2: invalid resolved commit result (mismatched version / lastSeq / matchId)
    const badResults = [
      null,
      { matchId: "wrong-id", deliveryId: "d1", version: 1, lastSeq: 1 },
      { matchId: "bad-res", deliveryId: "", version: 1, lastSeq: 1 },
      { matchId: "bad-res", deliveryId: "d1", version: 5, lastSeq: 1 },
      { matchId: "bad-res", deliveryId: "d1", version: 1, lastSeq: 9 },
      {
        matchId: "bad-res",
        deliveryId: "d1",
        clientDeliveryId: "wrong-client-id",
        version: 1,
        lastSeq: 1,
      },
    ];

    for (const bad of badResults) {
      const repo2 = { commitDelivery: () => Promise.resolve(bad) };
      const worker2 = createSimulatorWorker(buildTestMatch(), {
        scheduler: createFakeScheduler(),
        random: () => 0.35,
        persistence: { repository: repo2, matchId: "bad-res", initialVersion: 0 },
      });

      worker2.start();
      await flushMicrotasks();

      assert.equal(worker2.getStatus(), WORKER_STATUS.PAUSED);
      assert.equal(worker2.hasAmbiguousCommit(), true);
      assert.equal(worker2.getLastSeq(), null);
      assert.equal(worker2.getSnapshotVersion(), 0);
      assert.equal(worker2.start(), false);
    }

    // Case 3: definitive rollback error does NOT lock ambiguousCommit
    const rollbackErr = Object.assign(new Error("conflict"), {
      code: "OPTIMISTIC_CONCURRENCY_CONFLICT",
    });
    const worker3 = createSimulatorWorker(buildTestMatch(), {
      scheduler: createFakeScheduler(),
      random: () => 0.35,
      persistence: {
        repository: { commitDelivery: () => Promise.reject(rollbackErr) },
        matchId: "rollback-1",
        initialVersion: 0,
      },
    });
    worker3.start();
    await flushMicrotasks();
    assert.equal(worker3.getStatus(), WORKER_STATUS.PAUSED);
    assert.equal(worker3.hasAmbiguousCommit(), false);
  });

  it("handles synchronous commitDelivery throws and stale rejections after stop()", async () => {
    const syncThrowWorker = createSimulatorWorker(buildTestMatch(), {
      scheduler: createFakeScheduler(),
      random: () => 0.35,
      persistence: {
        repository: {
          commitDelivery() {
            throw new Error("sync db failure");
          },
        },
        matchId: "sync-err",
        initialVersion: 0,
      },
    });
    syncThrowWorker.start();
    assert.equal(syncThrowWorker.getStatus(), WORKER_STATUS.PAUSED);
    assert.equal(syncThrowWorker.isProcessing(), false);
    assert.equal(syncThrowWorker.hasPendingCommit(), false);
    assert.equal(syncThrowWorker.hasAmbiguousCommit(), true);

    const deferred = createDeferred();
    const pauses = [];
    const staleRejectWorker = createSimulatorWorker(buildTestMatch(), {
      scheduler: createFakeScheduler(),
      random: () => 0.35,
      persistence: {
        repository: { commitDelivery: () => deferred.promise },
        matchId: "stale-rej",
        initialVersion: 0,
      },
      onPause: (p) => pauses.push(p),
    });

    staleRejectWorker.start();
    staleRejectWorker.stop();
    deferred.reject(new Error("late timeout"));
    await flushMicrotasks();

    assert.equal(staleRejectWorker.getStatus(), WORKER_STATUS.STOPPED);
    assert.equal(staleRejectWorker.isProcessing(), false);
    assert.equal(staleRejectWorker.hasAmbiguousCommit(), true);
    assert.equal(pauses.length, 0);
    assert.equal(staleRejectWorker.start(), false);
  });

  it("fires onMatchComplete at most once across repeated start() calls and re-entrancy", () => {
    const scheduler = createFakeScheduler();
    let completeCount = 0;

    let match = buildTestMatch({ oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 });
    for (let i = 0; i < 6; i += 1) {
      match = recordDelivery(match, {
        batterRuns: 1,
        seq: i + 1,
        timestamp: "2026-12-26T13:00:00.000Z",
      }).match;
    }
    const secondReady = beginSecondInnings(match);

    const worker = createSimulatorWorker(secondReady, {
      scheduler,
      initialSeq: 7,
      random: () => 0.85, // SIX
      onMatchComplete: () => {
        completeCount += 1;
        // Re-entrant start inside onMatchComplete must not trigger a second callback.
        worker.start();
      },
    });

    worker.start();
    scheduler.runNext(); // 12 >= 7 -> COMPLETED

    assert.equal(completeCount, 1);
    assert.equal(worker.start(), false);
    assert.equal(worker.start(), false);
    assert.equal(completeCount, 1);

    // Worker created directly with an already-completed match also fires at most once.
    let preCompletedCount = 0;
    const preCompletedWorker = createSimulatorWorker(worker.getMatchState(), {
      scheduler: createFakeScheduler(),
      onMatchComplete: () => {
        preCompletedCount += 1;
        preCompletedWorker.start();
      },
    });
    assert.equal(preCompletedWorker.start(), false);
    assert.equal(preCompletedWorker.start(), false);
    assert.equal(preCompletedCount, 1);
  });

  it("enforces configurable and derived max overs per bowler with roster-order tie-breaking", () => {
    // Derived quota (no hardcoded T20 value): ceil(oversPerInnings / 5)
    assert.equal(getMaxOversPerBowler({ oversPerInnings: 20 }), 4);
    assert.equal(getMaxOversPerBowler({ oversPerInnings: 50 }), 10);
    assert.equal(getMaxOversPerBowler({ oversPerInnings: 10 }), 2);
    assert.equal(getMaxOversPerBowler({ oversPerInnings: 3, maxOversPerBowler: 2 }), 2);

    // Explicit maxOversPerBowler: 2 in a 4-over match with 2 bowlers succeeds cleanly.
    const matchConfigured = createMatch({
      matchId: "quota-cfg",
      config: { oversPerInnings: 4, ballsPerOver: 6, maxWickets: 2, maxOversPerBowler: 2 },
      teamA: {
        id: "ind",
        name: "India",
        players: [
          { id: "ind-1", name: "B1" },
          { id: "ind-2", name: "B2" },
          { id: "ind-3", name: "B3" },
        ],
      },
      teamB: {
        id: "aus",
        name: "Australia",
        players: [
          { id: "aus-1", name: "P1" },
          { id: "aus-2", name: "P2" },
        ],
      },
    });

    const scheduler = createFakeScheduler();
    const bowlers = [];
    const worker = createSimulatorWorker(matchConfigured, {
      scheduler,
      random: () => 0.0,
      onDelivery: ({ event }) => bowlers.push(event.bowlerId),
    });

    worker.start();
    for (let i = 0; i < 23; i += 1) {
      scheduler.runNext();
    }
    assert.equal(worker.getPauseReason(), PAUSE_REASON.INNINGS_COMPLETED);
    assert.deepEqual(bowlers.slice(0, 6), Array(6).fill("aus-1"));
    assert.deepEqual(bowlers.slice(6, 12), Array(6).fill("aus-2"));
    assert.deepEqual(bowlers.slice(12, 18), Array(6).fill("aus-1"));
    assert.deepEqual(bowlers.slice(18, 24), Array(6).fill("aus-2"));

    // All eligible bowlers exhausted -> selectEligibleBowler returns null and worker pauses.
    const matchExhausted = createMatch({
      matchId: "quota-exhausted",
      config: { oversPerInnings: 3, ballsPerOver: 6, maxWickets: 2, maxOversPerBowler: 1 },
      teamA: {
        id: "ind",
        name: "India",
        players: [
          { id: "ind-1", name: "B1" },
          { id: "ind-2", name: "B2" },
          { id: "ind-3", name: "B3" },
        ],
      },
      teamB: {
        id: "aus",
        name: "Australia",
        players: [
          { id: "aus-1", name: "P1" },
          { id: "aus-2", name: "P2" },
        ],
      },
    });

    const scheduler2 = createFakeScheduler();
    const worker2 = createSimulatorWorker(matchExhausted, {
      scheduler: scheduler2,
      random: () => 0.0,
    });
    worker2.start();
    // 2 overs (11 ticks) complete, then over 3 tick finds zero bowlers under quota.
    for (let i = 0; i < 12; i += 1) {
      scheduler2.runNext();
    }
    assert.equal(worker2.getStatus(), WORKER_STATUS.PAUSED);
    assert.equal(worker2.getPauseReason(), PAUSE_REASON.MISSING_BOWLER);
    assert.equal(
      selectEligibleBowler(worker2.getMatchState(), worker2.getMatchState().state.innings[0]),
      null
    );

    // Pre-assigned bowler already at max quota is rejected cleanly before bowling.
    const preExhausted = matchConfigured;
    preExhausted.state.innings[0].bowlingStats["aus-1"].legalBalls = 12;
    const worker3 = createSimulatorWorker(preExhausted, {
      scheduler: createFakeScheduler(),
      random: () => 0.0,
    });
    worker3.start();
    assert.equal(worker3.getStatus(), WORKER_STATUS.PAUSED);
    assert.equal(worker3.getPauseReason(), PAUSE_REASON.MISSING_BOWLER);
    assert.match(worker3.getLastError().message, /maximum over limit/);
  });

  it("protects internal match state from external mutation via initialMatch, getters, and callbacks", () => {
    const scheduler = createFakeScheduler();
    const initial = buildTestMatch();
    let seenCallbackMatch = null;

    const worker = createSimulatorWorker(initial, {
      scheduler,
      random: () => 0.35, // ONE
      onDelivery: ({ match, event, result }) => {
        seenCallbackMatch = match;
        match.state.innings[0].score = 999;
        event.batterRuns = 999;
        result.match.state.innings[0].score = 888;
        result.event.batterRuns = 888;
      },
    });

    // Mutate original input after worker construction.
    initial.state.innings[0].score = 777;

    worker.start();
    assert.equal(seenCallbackMatch.state.innings[0].score, 999);
    assert.equal(worker.getMatchState().state.innings[0].score, 1);

    // Mutate object returned from getMatchState().
    const readCopy = worker.getMatchState();
    readCopy.state.innings[0].score = 555;
    assert.equal(worker.getMatchState().state.innings[0].score, 1);

    scheduler.runNext();
    assert.equal(worker.getMatchState().state.innings[0].score, 2);
    worker.stop();
  });

  it("handles rejecting async callbacks safely without breaking callback ordering", async () => {
    const scheduler = createFakeScheduler();
    const order = [];
    const errors = [];

    const worker = createSimulatorWorker(buildTestMatch(), {
      scheduler,
      random: () => 0.35, // ONE
      onDelivery: async () => {
        order.push("onDelivery");
        throw new Error("async delivery failure");
      },
      onPause: async () => {
        order.push("onPause");
        throw new Error("async pause failure");
      },
      onError: async (payload) => {
        order.push("onError");
        errors.push(payload);
        throw new Error("async error callback failure");
      },
    });

    worker.start();
    await flushMicrotasks();

    assert.equal(worker.getStatus(), WORKER_STATUS.RUNNING);
    assert.equal(worker.getMatchState().state.innings[0].score, 1);
    assert.equal(worker.getNextSeq(), 2);
    assert.equal(order[0], "onDelivery");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].source, "callback");
    assert.match(errors[0].error.message, /async delivery failure/);

    worker.stop();
  });

  it("handles setTimeout and clearTimeout failures without corrupting lifecycle or creating duplicate timers", () => {
    // Failing setTimeout pauses cleanly with scheduler error and leaves worker NOT running.
    const errors = [];
    const worker1 = createSimulatorWorker(buildTestMatch(), {
      scheduler: {
        setTimeout() {
          throw new Error("setTimeout boom");
        },
        clearTimeout() {},
      },
      random: () => 0.35,
      onError: (p) => errors.push(p),
    });

    worker1.start();
    assert.equal(worker1.getStatus(), WORKER_STATUS.PAUSED);
    assert.equal(worker1.getPauseReason(), PAUSE_REASON.ERROR);
    assert.equal(worker1.isProcessing(), false);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].source, "scheduler");
    assert.match(errors[0].error.message, /setTimeout boom/);

    // Failing clearTimeout still transitions cleanly to STOPPED and prevents stale timer runs.
    let savedCallback = null;
    const errors2 = [];
    const deliveries2 = [];
    const worker2 = createSimulatorWorker(buildTestMatch(), {
      scheduler: {
        setTimeout(fn) {
          savedCallback = fn;
          return 42;
        },
        clearTimeout() {
          throw new Error("clearTimeout boom");
        },
      },
      random: () => 0.35,
      onDelivery: (p) => deliveries2.push(p),
      onError: (p) => errors2.push(p),
    });

    worker2.start();
    assert.equal(deliveries2.length, 1);
    assert.equal(worker2.stop(), true);
    assert.equal(worker2.getStatus(), WORKER_STATUS.STOPPED);
    assert.equal(errors2.length, 1);
    assert.equal(errors2[0].source, "scheduler");
    assert.equal(errors2[0].operation, "clearTimeout");

    // Stale timer firing after failed clearTimeout is a complete no-op.
    savedCallback();
    assert.equal(deliveries2.length, 1);
    assert.equal(worker2.getStatus(), WORKER_STATUS.STOPPED);

    // Double stop does not re-throw or call clearTimeout again.
    assert.equal(worker2.stop(), false);
    assert.equal(errors2.length, 1);

    // Validates invalid persistence configuration up front.
    assert.throws(
      () =>
        createSimulatorWorker(buildTestMatch(), {
          persistence: { repository: {} },
        }),
      /commitDelivery/
    );
    assert.throws(
      () =>
        createSimulatorWorker(buildTestMatch(), {
          persistence: { initialVersion: -1 },
        }),
      /initialVersion/
    );
  });
});
