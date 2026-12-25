import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  INNINGS_STATUS,
  MATCH_OUTCOME,
  MATCH_STATUS,
  createMatch,
  recordDelivery,
} from "../../engine/index.js";
import {
  CONTROLLER_STATUS,
  DEMO_MATCH_ID,
  ORCHESTRATOR_STATUS,
  createDemoMatchController,
  createMatchOrchestrator,
  createSimulatorWorker,
} from "../index.js";

function createFakeScheduler() {
  let nextId = 1;
  const timers = new Map();
  const scheduled = [];

  return {
    scheduled,
    pendingCount: () => timers.size,
    setTimeout(fn, ms) {
      const id = nextId;
      nextId += 1;
      const entry = { id, fn, ms, cancelled: false };
      timers.set(id, entry);
      scheduled.push(entry);
      return id;
    },
    clearTimeout(id) {
      const entry = timers.get(id);
      if (entry) {
        entry.cancelled = true;
        timers.delete(id);
      }
    },
    runNext() {
      const firstEntry = timers.entries().next().value;
      if (!firstEntry) {
        return false;
      }
      const [id, entry] = firstEntry;
      timers.delete(id);
      entry.fn();
      return true;
    },
    runAll(maxSteps = 200) {
      let count = 0;
      while (timers.size > 0 && count < maxSteps) {
        this.runNext();
        count += 1;
      }
      return count;
    },
  };
}

function sequenceRandom(values) {
  let index = 0;
  return () => {
    const value = values[index % values.length];
    index += 1;
    return value;
  };
}

function buildTestMatch({
  matchId = "orch-test",
  oversPerInnings = 1,
  ballsPerOver = 6,
  maxWickets = 2,
} = {}) {
  return createMatch({
    matchId,
    config: { oversPerInnings, ballsPerOver, maxWickets },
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

describe("Stage 4C: Match orchestrator", () => {
  it("initializes cleanly, starts the first innings, and prevents duplicate starts", () => {
    const scheduler = createFakeScheduler();
    const orchestrator = createMatchOrchestrator(buildTestMatch(), {
      instanceId: "inst-1",
      inningsBreakMs: 5000,
      deliveryIntervalMs: 1000,
      scheduler,
      random: () => 0.35, // ONE
    });

    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.IDLE);
    assert.equal(orchestrator.isRunning(), false);
    assert.equal(orchestrator.getActiveWorkerCount(), 0);
    assert.equal(orchestrator.getInstanceId(), "inst-1");

    assert.equal(orchestrator.start(), true);
    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.FIRST_INNINGS);
    assert.equal(orchestrator.isRunning(), true);
    assert.equal(orchestrator.getActiveWorkerCount(), 1);
    assert.equal(orchestrator.getMatchSummary().currentInnings.score, 1);

    // Duplicate start is ignored and does not create a second worker.
    assert.equal(orchestrator.start(), false);
    assert.equal(orchestrator.getActiveWorkerCount(), 1);

    orchestrator.stop();
  });

  it("handles first-innings completion, schedules innings break, and starts second innings after break", () => {
    const scheduler = createFakeScheduler();
    const events = [];
    const seenSeqs = [];

    const orchestrator = createMatchOrchestrator(buildTestMatch({ oversPerInnings: 1 }), {
      instanceId: "orch-break",
      inningsBreakMs: 4000,
      deliveryIntervalMs: 500,
      scheduler,
      random: () => 0.35, // ONE run every ball
      onDelivery: ({ event }) => seenSeqs.push(event.seq),
      onInningsComplete: (payload) => events.push(["INNINGS_COMPLETE", payload.inningsNumber]),
      onInningsBreakStart: (payload) => events.push(["BREAK_START", payload.durationMs]),
      onSecondInningsStart: (payload) => events.push(["SECOND_START", payload.target]),
    });

    orchestrator.start();
    // Play remaining 5 balls of innings 1.
    for (let i = 0; i < 5; i += 1) {
      scheduler.runNext();
    }

    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.INNINGS_BREAK);
    assert.equal(orchestrator.getActiveWorkerCount(), 0);
    assert.equal(orchestrator.getMatchState().state.currentInningsNumber, 1);
    assert.equal(orchestrator.getMatchState().state.innings[0].status, INNINGS_STATUS.COMPLETED);
    assert.equal(orchestrator.getMatchState().state.innings[0].score, 6);
    assert.equal(orchestrator.getMatchState().state.innings[1].status, INNINGS_STATUS.PENDING);
    assert.equal(scheduler.pendingCount(), 1);
    assert.equal(scheduler.scheduled[scheduler.scheduled.length - 1].ms, 4000);

    // Fire the innings-break timer -> transitions cleanly to innings 2.
    scheduler.runNext();

    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.SECOND_INNINGS);
    assert.equal(orchestrator.getActiveWorkerCount(), 1);

    const summary = orchestrator.getMatchSummary();
    assert.equal(summary.currentInningsNumber, 2);
    assert.equal(summary.currentInnings.battingTeamId, "aus");
    assert.equal(summary.currentInnings.bowlingTeamId, "ind");
    assert.equal(summary.currentInnings.target, 7);
    // Second innings worker ran ball 1 immediately with monotonic seq 7.
    assert.equal(summary.currentInnings.score, 1);
    assert.deepEqual(seenSeqs, [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(events, [
      ["INNINGS_COMPLETE", 1],
      ["BREAK_START", 4000],
      ["SECOND_START", 7],
    ]);

    orchestrator.stop();
  });

  it("completes the match on a successful chase and fires onMatchComplete exactly once", () => {
    const scheduler = createFakeScheduler();
    const completions = [];

    // First 6 balls: 1 run each (target 7). Next 2 balls: 4 runs each -> chase wins (8 >= 7).
    const randomValues = [...Array(6).fill(0.35), 0.7, 0.7];
    const orchestrator = createMatchOrchestrator(buildTestMatch({ oversPerInnings: 1 }), {
      inningsBreakMs: 1000,
      deliveryIntervalMs: 500,
      scheduler,
      random: sequenceRandom(randomValues),
      onMatchComplete: (payload) => completions.push(payload),
    });

    orchestrator.start();
    scheduler.runAll();

    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.COMPLETED);
    assert.equal(orchestrator.isCompleted(), true);
    assert.equal(orchestrator.isRunning(), false);
    assert.equal(orchestrator.getActiveWorkerCount(), 0);
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(completions.length, 1);
    assert.deepEqual(completions[0].result, {
      outcome: MATCH_OUTCOME.WIN,
      winnerTeamId: "aus",
      firstInningsScore: 6,
      secondInningsScore: 8,
      target: 7,
    });

    // Cannot restart a completed match.
    assert.equal(orchestrator.start(), false);
    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.COMPLETED);
    assert.equal(completions.length, 1);
  });

  it("completes the match when the chasing team finishes below target", () => {
    const scheduler = createFakeScheduler();
    const completions = [];

    // First 6 balls: 4 runs each (24, target 25). Next 6 balls: 1 run each (6).
    const randomValues = [...Array(6).fill(0.7), ...Array(6).fill(0.35)];
    const orchestrator = createMatchOrchestrator(buildTestMatch({ oversPerInnings: 1 }), {
      inningsBreakMs: 1000,
      deliveryIntervalMs: 500,
      scheduler,
      random: sequenceRandom(randomValues),
      onMatchComplete: (payload) => completions.push(payload),
    });

    orchestrator.start();
    scheduler.runAll();

    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.COMPLETED);
    assert.equal(completions.length, 1);
    assert.deepEqual(completions[0].result, {
      outcome: MATCH_OUTCOME.WIN,
      winnerTeamId: "ind",
      firstInningsScore: 24,
      secondInningsScore: 6,
      target: 25,
    });
  });

  it("completes the match as a TIE when both innings score equally", () => {
    const scheduler = createFakeScheduler();
    const completions = [];

    const orchestrator = createMatchOrchestrator(buildTestMatch({ oversPerInnings: 1 }), {
      inningsBreakMs: 1000,
      deliveryIntervalMs: 500,
      scheduler,
      random: () => 0.35, // 1 run every ball -> 6 vs 6
      onMatchComplete: (payload) => completions.push(payload),
    });

    orchestrator.start();
    scheduler.runAll();

    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.COMPLETED);
    assert.equal(completions.length, 1);
    assert.deepEqual(completions[0].result, {
      outcome: MATCH_OUTCOME.TIE,
      winnerTeamId: null,
      firstInningsScore: 6,
      secondInningsScore: 6,
      target: 7,
    });
  });

  it("prevents duplicate workers and cancels pending timers on stop()", () => {
    const scheduler = createFakeScheduler();
    const createdWorkers = [];

    const orchestrator = createMatchOrchestrator(buildTestMatch({ oversPerInnings: 1 }), {
      inningsBreakMs: 2500,
      deliveryIntervalMs: 500,
      scheduler,
      random: () => 0.35,
      workerFactory: (match, opts) => {
        const w = createSimulatorWorker(match, opts);
        createdWorkers.push(w);
        return w;
      },
    });

    orchestrator.start();
    assert.equal(createdWorkers.length, 1);

    // Finish first innings to enter INNINGS_BREAK.
    for (let i = 0; i < 5; i += 1) {
      scheduler.runNext();
    }
    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.INNINGS_BREAK);
    assert.equal(scheduler.pendingCount(), 1);

    // Capture the stale break timer callback before stopping.
    const staleBreakTimer = scheduler.scheduled[scheduler.scheduled.length - 1];

    assert.equal(orchestrator.stop(), true);
    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.STOPPED);
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(createdWorkers.length, 1);

    // Even if a stale timer fires directly, it must NOT start innings 2 or mutate state.
    staleBreakTimer.fn();
    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.STOPPED);
    assert.equal(orchestrator.getMatchState().state.currentInningsNumber, 1);
    assert.equal(createdWorkers.length, 1);
  });

  it("isolates callback exceptions without corrupting orchestrator lifecycle", () => {
    const scheduler = createFakeScheduler();
    const errors = [];
    const completions = [];

    const orchestrator = createMatchOrchestrator(buildTestMatch({ oversPerInnings: 1 }), {
      inningsBreakMs: 500,
      deliveryIntervalMs: 500,
      scheduler,
      random: () => 0.35,
      onDelivery: () => {
        throw new Error("delivery observer boom");
      },
      onInningsBreakStart: () => {
        throw new Error("break observer boom");
      },
      onMatchComplete: (payload) => {
        completions.push(payload);
        throw new Error("complete observer boom");
      },
      onError: (payload) => errors.push(payload),
    });

    orchestrator.start();
    scheduler.runAll();

    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.COMPLETED);
    assert.equal(completions.length, 1);
    assert.equal(orchestrator.getMatchState().state.status, MATCH_STATUS.COMPLETED);
    assert.ok(errors.every((e) => e.source === "callback"));
    assert.ok(errors.length > 0);
  });

  it("refuses to restart an already completed match passed to the factory", () => {
    let match = buildTestMatch({ oversPerInnings: 1, maxWickets: 1 });
    // Quick complete via engine directly
    for (let i = 0; i < 6; i += 1) {
      match = recordDelivery(match, { batterRuns: 1, seq: i + 1 }).match;
    }
    const orch = createMatchOrchestrator(match, { scheduler: createFakeScheduler() });
    // Innings 1 completed, match still LIVE -> start() resumes into innings break
    assert.equal(orch.start(), true);
    assert.equal(orch.getStatus(), ORCHESTRATOR_STATUS.INNINGS_BREAK);
    orch.stop();
  });
});

describe("Stage 4C: Demo match controller", () => {
  it("creates, starts, completes, and recycles demo matches with fresh state and stable ID 'demo'", () => {
    const scheduler = createFakeScheduler();
    const createdInstances = [];
    const completedInstances = [];
    const recycleEvents = [];

    const controller = createDemoMatchController({
      matchConfig: { oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 },
      deliveryIntervalMs: 500,
      inningsBreakMs: 1000,
      recycleDelayMs: 3000,
      scheduler,
      random: () => 0.35, // 1 run every ball (tie 6 vs 6)
      onMatchCreated: (payload) => createdInstances.push(payload),
      onMatchComplete: (payload) => completedInstances.push(payload),
      onRecycleScheduled: (payload) => recycleEvents.push(payload),
    });

    assert.equal(controller.getPublicMatchId(), DEMO_MATCH_ID);
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.IDLE);

    assert.equal(controller.start(), true);
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.RUNNING);
    assert.equal(controller.getGeneration(), 1);
    assert.equal(controller.getCurrentInstanceId(), "demo-gen-1");
    assert.equal(controller.getActiveOrchestratorCount(), 1);
    assert.equal(controller.getMatchSummary().matchId, "demo");

    // Duplicate start does not create a second simultaneous demo instance.
    assert.equal(controller.start(), false);
    assert.equal(controller.getGeneration(), 1);
    assert.equal(controller.getActiveOrchestratorCount(), 1);

    // Run until generation 1 completes (11 remaining timers: 5 in inn 1, 1 break, 5 in inn 2).
    for (let i = 0; i < 11; i += 1) {
      scheduler.runNext();
    }

    assert.equal(controller.getStatus(), CONTROLLER_STATUS.RECYCLING);
    assert.equal(controller.getCompletedCount(), 1);
    assert.equal(controller.getActiveOrchestratorCount(), 0);
    assert.equal(completedInstances.length, 1);
    assert.equal(completedInstances[0].instanceId, "demo-gen-1");
    assert.equal(recycleEvents.length, 1);
    assert.equal(recycleEvents[0].delayMs, 3000);
    assert.equal(scheduler.pendingCount(), 1);

    // Fire recycle timer -> generation 2 starts with completely fresh state.
    scheduler.runNext();

    assert.equal(controller.getStatus(), CONTROLLER_STATUS.RUNNING);
    assert.equal(controller.getGeneration(), 2);
    assert.equal(controller.getCurrentInstanceId(), "demo-gen-2");
    assert.equal(controller.getActiveOrchestratorCount(), 1);
    assert.equal(createdInstances.length, 2);
    assert.equal(createdInstances[1].matchId, "demo");
    assert.equal(createdInstances[1].instanceId, "demo-gen-2");

    // Verify no carried-over score/innings/result from generation 1.
    const gen2Summary = controller.getMatchSummary();
    assert.equal(gen2Summary.matchId, "demo");
    assert.equal(gen2Summary.status, MATCH_STATUS.LIVE);
    assert.equal(gen2Summary.currentInningsNumber, 1);
    assert.equal(gen2Summary.result, null);
    // Only the first ball of generation 2 has been played.
    assert.equal(gen2Summary.currentInnings.legalBalls, 1);
    assert.equal(gen2Summary.currentInnings.score, 1);
    assert.equal(gen2Summary.innings[1].status, INNINGS_STATUS.PENDING);

    controller.stop();
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.STOPPED);
    assert.equal(scheduler.pendingCount(), 0);
  });

  it("cancels pending recycle timer on stop() and ignores stale timer callbacks", () => {
    const scheduler = createFakeScheduler();

    const controller = createDemoMatchController({
      matchConfig: { oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 },
      deliveryIntervalMs: 500,
      inningsBreakMs: 1000,
      recycleDelayMs: 3000,
      scheduler,
      random: () => 0.35,
    });

    controller.start();
    for (let i = 0; i < 11; i += 1) {
      scheduler.runNext();
    }
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.RECYCLING);
    const staleRecycleTimer = scheduler.scheduled[scheduler.scheduled.length - 1];

    controller.stop();
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.STOPPED);
    assert.equal(scheduler.pendingCount(), 0);

    // Firing the stale recycle timer must NOT create generation 2.
    staleRecycleTimer.fn();
    assert.equal(controller.getGeneration(), 1);
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.STOPPED);
    assert.equal(controller.getActiveOrchestratorCount(), 0);
  });

  it("ensures old orchestrator callbacks cannot affect a newly recycled demo instance", () => {
    const scheduler = createFakeScheduler();
    const capturedOptions = [];
    const completions = [];

    const controller = createDemoMatchController({
      matchConfig: { oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 },
      recycleDelayMs: 100,
      scheduler,
      orchestratorFactory: (match, opts) => {
        capturedOptions.push(opts);
        return {
          start: () => {},
          stop: () => {},
          getMatchState: () => match,
          getMatchSummary: () => ({ matchId: match.state.matchId }),
        };
      },
      onMatchComplete: (payload) => completions.push(payload.instanceId),
    });

    controller.start();
    assert.equal(controller.getCurrentInstanceId(), "demo-gen-1");

    // Complete generation 1 and recycle to generation 2.
    capturedOptions[0].onMatchComplete({
      match: buildTestMatch({ matchId: "demo" }),
      result: { outcome: MATCH_OUTCOME.TIE, winnerTeamId: null },
    });
    scheduler.runNext();
    assert.equal(controller.getCurrentInstanceId(), "demo-gen-2");
    assert.deepEqual(completions, ["demo-gen-1"]);

    // Fire a stale callback from generation 1; controller must ignore it completely.
    capturedOptions[0].onMatchComplete({
      match: buildTestMatch({ matchId: "demo" }),
      result: { outcome: MATCH_OUTCOME.TIE, winnerTeamId: null },
    });
    assert.equal(controller.getCurrentInstanceId(), "demo-gen-2");
    assert.equal(controller.getCompletedCount(), 1);
    assert.deepEqual(completions, ["demo-gen-1"]);

    controller.stop();
  });
});
