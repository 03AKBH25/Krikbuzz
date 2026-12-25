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
} from "../index.js";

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
});
