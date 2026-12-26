import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  INNINGS_STATUS,
  MATCH_OUTCOME,
  MATCH_STATUS,
  createMatch,
} from "../../engine/index.js";
import {
  CONTROLLER_STATUS,
  DEFAULT_DELIVERY_INTERVAL_MS,
  DEMO_MATCH_ID,
  ORCHESTRATOR_STATUS,
  WORKER_STATUS,
  createDemoMatchController,
  createMatchOrchestrator,
  createSimulatorWorker,
} from "../index.js";

function createFakeScheduler() {
  let nextId = 1;
  const timers = new Map();
  const history = [];

  return {
    history,
    pendingCount: () => timers.size,
    setTimeout(fn, ms) {
      const id = nextId;
      nextId += 1;
      const entry = { id, fn, ms, cancelled: false, executed: false };
      timers.set(id, entry);
      history.push(entry);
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
      entry.executed = true;
      entry.fn();
      return true;
    },
  };
}

function buildCompactMatch(matchId = "e2e-match", configOverrides = {}) {
  return createMatch({
    matchId,
    config: {
      oversPerInnings: 2,
      ballsPerOver: 6,
      maxWickets: 3,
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
        { id: "ind-4", name: "Bowler One", role: "BOWLER" },
      ],
    },
    teamB: {
      id: "aus",
      name: "Australia",
      shortName: "AUS",
      players: [
        { id: "aus-1", name: "Opener One", role: "BATTER" },
        { id: "aus-2", name: "Opener Two", role: "BATTER" },
        { id: "aus-3", name: "Batter Three", role: "BATTER" },
        { id: "aus-4", name: "Bowler Two", role: "BOWLER" },
      ],
    },
  });
}

describe("Stage 4D: Simulator reliability, integration, and final verification", () => {
  it("runs full end-to-end demo lifecycle through recycle into a clean second generation", () => {
    const scheduler = createFakeScheduler();
    const deliveryLog = [];
    const created = [];
    const completed = [];
    const inningsBreaks = [];
    const secondStarts = [];

    // Deterministic pattern: alternating dots, singles, fours, wides, and wickets.
    const rSeq = [0.35, 0.7, 0.0, 0.97, 0.0, 0.56, 0.35, 0.35];
    let rIndex = 0;
    const deterministicRandom = () => {
      const v = rSeq[rIndex % rSeq.length];
      rIndex += 1;
      return v;
    };

    const controller = createDemoMatchController({
      matchConfig: { oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 },
      deliveryIntervalMs: DEFAULT_DELIVERY_INTERVAL_MS,
      inningsBreakMs: 5000,
      recycleDelayMs: 4000,
      scheduler,
      random: deterministicRandom,
      getTimestamp: () => "2026-12-26T07:00:00.000Z",
      onMatchCreated: (p) => created.push(p),
      onDelivery: (p) =>
        deliveryLog.push({
          gen: p.generation,
          instanceId: p.instanceId,
          innings: p.event.inningsNumber,
          seq: p.event.seq,
          isLegal: p.event.isLegal,
          score: p.match.state.innings[p.event.inningsNumber - 1].score,
        }),
      onInningsBreakStart: (p) => inningsBreaks.push(p),
      onSecondInningsStart: (p) => secondStarts.push(p),
      onMatchComplete: (p) => completed.push(p),
    });

    assert.equal(controller.start(), true);
    assert.equal(created.length, 1);
    assert.equal(created[0].matchId, DEMO_MATCH_ID);
    assert.equal(created[0].instanceId, "demo-gen-1");
    assert.equal(controller.getActiveOrchestratorCount(), 1);

    // Run until gen 1 finishes and enters RECYCLING.
    let guard = 0;
    while (controller.getStatus() === CONTROLLER_STATUS.RUNNING && guard < 100) {
      assert.equal(controller.getActiveOrchestratorCount(), 1);
      scheduler.runNext();
      guard += 1;
    }

    assert.equal(controller.getStatus(), CONTROLLER_STATUS.RECYCLING);
    assert.equal(completed.length, 1);
    assert.equal(inningsBreaks.length, 1);
    assert.equal(secondStarts.length, 1);
    assert.equal(secondStarts[0].match.state.innings[1].battingTeamId, "aus");
    assert.equal(secondStarts[0].match.state.innings[1].bowlingTeamId, "ind");
    assert.equal(
      secondStarts[0].target,
      secondStarts[0].match.state.innings[0].score + 1
    );

    // Verify monotonic sequence numbers across both innings of generation 1.
    const gen1Seqs = deliveryLog.filter((d) => d.gen === 1).map((d) => d.seq);
    assert.deepEqual(
      gen1Seqs,
      Array.from({ length: gen1Seqs.length }, (_, i) => i + 1)
    );
    assert.ok(deliveryLog.some((d) => d.gen === 1 && d.innings === 1));
    assert.ok(deliveryLog.some((d) => d.gen === 1 && d.innings === 2));

    // Fire recycle timer -> generation 2 begins cleanly at seq = 1 with fresh state.
    scheduler.runNext();
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.RUNNING);
    assert.equal(controller.getGeneration(), 2);
    assert.equal(controller.getCurrentInstanceId(), "demo-gen-2");
    assert.equal(controller.getActiveOrchestratorCount(), 1);

    const gen2Deliveries = deliveryLog.filter((d) => d.gen === 2);
    assert.equal(gen2Deliveries.length, 1);
    assert.equal(gen2Deliveries[0].seq, 1);
    assert.equal(gen2Deliveries[0].innings, 1);
    assert.equal(controller.getMatchSummary().innings[1].status, INNINGS_STATUS.PENDING);
    assert.equal(controller.getMatchSummary().result, null);

    controller.stop();
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.STOPPED);
    assert.equal(scheduler.pendingCount(), 0);
  });

  it("enforces default 3000ms interval, non-overlapping scheduling, and zero lingering timers on stop", () => {
    const scheduler = createFakeScheduler();
    let activeCallbacks = 0;
    let maxConcurrent = 0;

    const worker = createSimulatorWorker(buildCompactMatch(), {
      scheduler,
      random: () => 0.35,
      onDelivery: () => {
        activeCallbacks += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCallbacks);
        // Must not schedule the next delivery while current callback is executing.
        assert.equal(scheduler.pendingCount(), 0);
        activeCallbacks -= 1;
      },
    });

    worker.start();
    assert.equal(maxConcurrent, 1);
    assert.equal(scheduler.pendingCount(), 1);
    assert.equal(scheduler.history[0].ms, 3000);
    assert.equal(worker.getLastSeq(), 1);

    scheduler.runNext();
    scheduler.runNext();
    assert.equal(worker.getLastSeq(), 3);
    assert.equal(scheduler.history.every((t) => t.ms === 3000), true);
    assert.equal(maxConcurrent, 1);

    // Stopping cancels pending timers and double-stop is safe.
    assert.equal(worker.stop(), true);
    assert.equal(worker.stop(), false);
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(scheduler.runNext(), false);
    assert.equal(worker.getLastSeq(), 3);
  });

  it("blocks duplicate execution across worker, orchestrator, and stale generation callbacks", () => {
    const scheduler = createFakeScheduler();
    let activeWorkers = 0;
    let maxActiveWorkers = 0;
    const capturedWorkerOptions = [];

    const orchestrator = createMatchOrchestrator(
      buildCompactMatch("dup-guard", { oversPerInnings: 1 }),
      {
        instanceId: "dup-1",
        inningsBreakMs: 1000,
        deliveryIntervalMs: 500,
        scheduler,
        random: () => 0.35,
        workerFactory: (match, opts) => {
          activeWorkers += 1;
          maxActiveWorkers = Math.max(maxActiveWorkers, activeWorkers);
          capturedWorkerOptions.push(opts);
          const realWorker = createSimulatorWorker(match, opts);
          return {
            ...realWorker,
            stop() {
              const stopped = realWorker.stop();
              if (stopped) {
                activeWorkers = Math.max(0, activeWorkers - 1);
              }
              return stopped;
            },
          };
        },
      }
    );

    assert.equal(orchestrator.start(), true);
    assert.equal(orchestrator.start(), false);
    assert.equal(maxActiveWorkers, 1);

    // Finish innings 1 -> enters INNINGS_BREAK.
    for (let i = 0; i < 5; i += 1) {
      scheduler.runNext();
    }
    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.INNINGS_BREAK);
    const staleInningsPayload = {
      match: orchestrator.getMatchState(),
      inningsNumber: 1,
      reason: "OVERS_EXHAUSTED",
    };

    // Repeated innings-completion callback is ignored.
    capturedWorkerOptions[0].onInningsComplete(staleInningsPayload);
    assert.equal(scheduler.pendingCount(), 1);

    // Start innings 2.
    scheduler.runNext();
    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.SECOND_INNINGS);
    assert.equal(maxActiveWorkers, 1);

    // Stale innings 1 completion callback cannot revert innings 2.
    capturedWorkerOptions[0].onInningsComplete(staleInningsPayload);
    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.SECOND_INNINGS);

    // Complete innings 2.
    for (let i = 0; i < 5; i += 1) {
      scheduler.runNext();
    }
    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.COMPLETED);

    // Repeated match-completion callbacks are ignored.
    capturedWorkerOptions[1].onMatchComplete({
      match: orchestrator.getMatchState(),
      result: orchestrator.getMatchState().state.result,
    });
    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.COMPLETED);
    assert.equal(orchestrator.getActiveWorkerCount(), 0);
  });

  it("does not advance sequence numbers when delivery generation fails", () => {
    const scheduler = createFakeScheduler();
    const errors = [];

    const worker = createSimulatorWorker(buildCompactMatch(), {
      scheduler,
      random: () => 2.5, // invalid random output (must be in [0, 1))
      onError: (p) => errors.push(p),
    });

    worker.start();
    assert.equal(worker.getStatus(), WORKER_STATUS.PAUSED);
    assert.equal(worker.getNextSeq(), 1);
    assert.equal(worker.getLastSeq(), null);
    assert.equal(worker.getMatchState().state.innings[0].score, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0].error.message, /\[0, 1\)/);
  });

  it("surfaces errors from broken workerFactory without leaving orchestrator in RUNNING state", () => {
    const scheduler = createFakeScheduler();
    const errors = [];

    const orchestrator = createMatchOrchestrator(buildCompactMatch(), {
      instanceId: "broken-worker",
      scheduler,
      workerFactory: () => {
        throw new Error("worker boot failure");
      },
      onError: (p) => errors.push(p),
    });

    assert.equal(orchestrator.start(), true);
    assert.equal(orchestrator.getStatus(), ORCHESTRATOR_STATUS.ERROR);
    assert.equal(orchestrator.isRunning(), false);
    assert.equal(orchestrator.getActiveWorkerCount(), 0);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].source, "workerFactory");
    assert.match(orchestrator.getLastError().message, /worker boot failure/);
  });

  it("handles failing matchFactory in demo controller safely", () => {
    const scheduler = createFakeScheduler();
    const errors = [];

    const controller = createDemoMatchController({
      scheduler,
      matchFactory: () => {
        throw new Error("factory boom");
      },
      onError: (p) => errors.push(p),
    });

    assert.equal(controller.start(), true);
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.STOPPED);
    assert.equal(controller.getActiveOrchestratorCount(), 0);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].source, "matchFactory");
    assert.match(controller.getLastError().message, /factory boom/);
  });

  it("runs a multi-generation stress test deterministically with clean state isolation and full observability", () => {
    const scheduler = createFakeScheduler();
    const generationsCompleted = [];
    const perGenSeqs = new Map();

    // Alternate between scoring patterns across generations.
    const rValues = [0.35, 0.7, 0.85, 0.0, 0.56, 0.97, 0.1];
    let idx = 0;
    const random = () => {
      const val = rValues[idx % rValues.length];
      idx += 1;
      return val;
    };

    const controller = createDemoMatchController({
      matchConfig: { oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 },
      deliveryIntervalMs: 1000,
      inningsBreakMs: 2000,
      recycleDelayMs: 3000,
      scheduler,
      random,
      getTimestamp: () => "2026-12-26T07:05:00.000Z",
      onDelivery: ({ generation, event }) => {
        if (!perGenSeqs.has(generation)) {
          perGenSeqs.set(generation, []);
        }
        perGenSeqs.get(generation).push(event.seq);
      },
      onMatchComplete: ({ generation, instanceId, result }) => {
        generationsCompleted.push({ generation, instanceId, result });
      },
    });

    controller.start();

    // Verify observability snapshot while running.
    const runningSnapshot = controller.getStatusSnapshot();
    assert.equal(runningSnapshot.matchId, "demo");
    assert.equal(runningSnapshot.generation, 1);
    assert.equal(runningSnapshot.instanceId, "demo-gen-1");
    assert.equal(runningSnapshot.controllerStatus, CONTROLLER_STATUS.RUNNING);
    assert.equal(runningSnapshot.orchestratorStatus, ORCHESTRATOR_STATUS.FIRST_INNINGS);
    assert.equal(runningSnapshot.workerStatus, WORKER_STATUS.RUNNING);
    assert.equal(runningSnapshot.currentInningsNumber, 1);
    assert.equal(runningSnapshot.lastSeq, 1);
    assert.equal(runningSnapshot.isAwaitingInningsBreak, false);
    assert.equal(runningSnapshot.isRecycling, false);

    // Run 5 complete generations sequentially.
    const targetGenerations = 5;
    let steps = 0;
    while (generationsCompleted.length < targetGenerations && steps < 500) {
      assert.ok(controller.getActiveOrchestratorCount() <= 1);
      assert.ok(scheduler.pendingCount() <= 1);
      scheduler.runNext();
      steps += 1;
    }

    assert.equal(generationsCompleted.length, targetGenerations);
    assert.equal(controller.getCompletedCount(), targetGenerations);
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.RECYCLING);

    const recyclingSnapshot = controller.getStatusSnapshot();
    assert.equal(recyclingSnapshot.isRecycling, true);
    assert.equal(recyclingSnapshot.completedCount, targetGenerations);

    // Every generation must have unique monotonic seqs starting at 1 and a valid result.
    for (let gen = 1; gen <= targetGenerations; gen += 1) {
      const seqs = perGenSeqs.get(gen);
      assert.ok(seqs && seqs.length > 0);
      assert.deepEqual(
        seqs,
        Array.from({ length: seqs.length }, (_, i) => i + 1)
      );

      const completion = generationsCompleted[gen - 1];
      assert.equal(completion.instanceId, `demo-gen-${gen}`);
      assert.ok(
        completion.result.outcome === MATCH_OUTCOME.WIN ||
          completion.result.outcome === MATCH_OUTCOME.TIE
      );
    }

    // Stop cleanly during recycling; double stop is safe and no new generation starts.
    assert.equal(controller.stop(), true);
    assert.equal(controller.stop(), false);
    assert.equal(controller.getStatus(), CONTROLLER_STATUS.STOPPED);
    assert.equal(scheduler.pendingCount(), 0);
    assert.equal(controller.getGeneration(), targetGenerations);
    assert.equal(controller.getActiveOrchestratorCount(), 0);
  });
});
