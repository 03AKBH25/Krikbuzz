import { createMatch } from "../engine/index.js";
import { RECOVERY_OUTCOME, createRecoveryService } from "../persistence/index.js";
import {
  ORCHESTRATOR_STATUS,
  createMatchOrchestrator,
} from "./matchOrchestrator.js";

export const DEMO_MATCH_ID = "demo";
export const DEFAULT_RECYCLE_DELAY_MS = 10000;

export const CONTROLLER_STATUS = Object.freeze({
  IDLE: "IDLE",
  RUNNING: "RUNNING",
  RECYCLING: "RECYCLING",
  STOPPED: "STOPPED",
});

export const DEFAULT_DEMO_TEAMS = Object.freeze({
  teamA: Object.freeze({
    id: "ind",
    name: "India",
    shortName: "IND",
    players: Object.freeze([
      Object.freeze({ id: "ind-1", name: "R. Sharma", role: "BATTER" }),
      Object.freeze({ id: "ind-2", name: "S. Gill", role: "BATTER" }),
      Object.freeze({ id: "ind-3", name: "V. Kohli", role: "BATTER" }),
      Object.freeze({ id: "ind-4", name: "S. Yadav", role: "BATTER" }),
      Object.freeze({ id: "ind-5", name: "R. Pant", role: "WICKET_KEEPER" }),
      Object.freeze({ id: "ind-6", name: "H. Pandya", role: "ALL_ROUNDER" }),
      Object.freeze({ id: "ind-7", name: "R. Jadeja", role: "ALL_ROUNDER" }),
      Object.freeze({ id: "ind-8", name: "K. Yadav", role: "BOWLER" }),
      Object.freeze({ id: "ind-9", name: "J. Bumrah", role: "BOWLER" }),
      Object.freeze({ id: "ind-10", name: "M. Siraj", role: "BOWLER" }),
      Object.freeze({ id: "ind-11", name: "A. Singh", role: "BOWLER" }),
    ]),
  }),
  teamB: Object.freeze({
    id: "aus",
    name: "Australia",
    shortName: "AUS",
    players: Object.freeze([
      Object.freeze({ id: "aus-1", name: "T. Head", role: "BATTER" }),
      Object.freeze({ id: "aus-2", name: "M. Marsh", role: "ALL_ROUNDER" }),
      Object.freeze({ id: "aus-3", name: "S. Smith", role: "BATTER" }),
      Object.freeze({ id: "aus-4", name: "G. Maxwell", role: "ALL_ROUNDER" }),
      Object.freeze({ id: "aus-5", name: "M. Stoinis", role: "ALL_ROUNDER" }),
      Object.freeze({ id: "aus-6", name: "J. Inglis", role: "WICKET_KEEPER" }),
      Object.freeze({ id: "aus-7", name: "P. Cummins", role: "BOWLER" }),
      Object.freeze({ id: "aus-8", name: "M. Starc", role: "BOWLER" }),
      Object.freeze({ id: "aus-9", name: "A. Zampa", role: "BOWLER" }),
      Object.freeze({ id: "aus-10", name: "J. Hazlewood", role: "BOWLER" }),
      Object.freeze({ id: "aus-11", name: "N. Ellis", role: "BOWLER" }),
    ]),
  }),
});

function safeInvoke(callback, payload, onError, isErrorCallback = false) {
  if (typeof callback !== "function") {
    return;
  }

  try {
    callback(payload);
  } catch (error) {
    if (!isErrorCallback && typeof onError === "function") {
      try {
        onError({
          error,
          source: "callback",
          instanceId: payload?.instanceId ?? null,
        });
      } catch {
        // Never allow a failing error callback to corrupt controller state.
      }
    }
  }
}

function defaultDemoMatchFactory({ matchId, matchConfig }) {
  return createMatch({
    matchId,
    config: matchConfig,
    teamA: DEFAULT_DEMO_TEAMS.teamA,
    teamB: DEFAULT_DEMO_TEAMS.teamB,
  });
}

export function createDemoMatchController(options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("options must be an object.");
  }

  const {
    matchConfig = undefined,
    recycleDelayMs = DEFAULT_RECYCLE_DELAY_MS,
    inningsBreakMs = undefined,
    deliveryIntervalMs = undefined,
    random = undefined,
    outcomeProbabilities = undefined,
    extrasProbabilities = undefined,
    dismissalProbabilities = undefined,
    getTimestamp = undefined,
    scheduler = undefined,
    persistence = undefined,
    recoveryService = undefined,
    matchFactory = defaultDemoMatchFactory,
    orchestratorFactory = createMatchOrchestrator,
    onMatchCreated = undefined,
    onDelivery = undefined,
    onInningsComplete = undefined,
    onInningsBreakStart = undefined,
    onSecondInningsStart = undefined,
    onMatchComplete = undefined,
    onRecycleScheduled = undefined,
    onError = undefined,
    onStop = undefined,
  } = options;

  if (
    typeof recycleDelayMs !== "number" ||
    !Number.isFinite(recycleDelayMs) ||
    recycleDelayMs < 0
  ) {
    throw new Error("recycleDelayMs must be a finite non-negative number.");
  }

  if (typeof matchFactory !== "function") {
    throw new Error("matchFactory must be a function.");
  }

  if (typeof orchestratorFactory !== "function") {
    throw new Error("orchestratorFactory must be a function.");
  }

  const scheduleFn = scheduler?.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelFn = scheduler?.clearTimeout ?? ((handle) => clearTimeout(handle));

  if (typeof scheduleFn !== "function" || typeof cancelFn !== "function") {
    throw new Error("scheduler must provide setTimeout and clearTimeout functions.");
  }

  let status = CONTROLLER_STATUS.IDLE;
  let generation = 0;
  let completedCount = 0;
  let currentInstanceId = null;
  let activeOrchestrator = null;
  let recycleTimer = null;
  let controllerToken = 0;
  let lastError = null;
  let isRecovering = false;

  function clearRecycleTimer() {
    if (recycleTimer !== null) {
      cancelFn(recycleTimer);
      recycleTimer = null;
    }
  }

  function stopActiveOrchestrator() {
    const orchestrator = activeOrchestrator;
    activeOrchestrator = null;
    if (orchestrator) {
      orchestrator.stop();
    }
  }

  function buildOrchestratorOptions(token, instanceId, instanceGeneration, initialSeq = 1) {
    const orchestratorOptions = {
      instanceId,
      initialSeq,
      scheduler: { setTimeout: scheduleFn, clearTimeout: cancelFn },
      onDelivery: (payload) => {
        if (token !== controllerToken || currentInstanceId !== instanceId) {
          return;
        }
        safeInvoke(onDelivery, { ...payload, generation: instanceGeneration }, onError);
      },
      onInningsComplete: (payload) => {
        if (token !== controllerToken || currentInstanceId !== instanceId) {
          return;
        }
        safeInvoke(
          onInningsComplete,
          { ...payload, generation: instanceGeneration },
          onError
        );
      },
      onInningsBreakStart: (payload) => {
        if (token !== controllerToken || currentInstanceId !== instanceId) {
          return;
        }
        safeInvoke(
          onInningsBreakStart,
          { ...payload, generation: instanceGeneration },
          onError
        );
      },
      onSecondInningsStart: (payload) => {
        if (token !== controllerToken || currentInstanceId !== instanceId) {
          return;
        }
        safeInvoke(
          onSecondInningsStart,
          { ...payload, generation: instanceGeneration },
          onError
        );
      },
      onMatchComplete: (payload) => {
        if (token !== controllerToken || currentInstanceId !== instanceId) {
          return;
        }
        handleDemoMatchComplete(token, instanceId, instanceGeneration, payload);
      },
      onError: (payload) => {
        if (token !== controllerToken || currentInstanceId !== instanceId) {
          return;
        }
        lastError = payload.error;
        safeInvoke(
          onError,
          { ...payload, generation: instanceGeneration },
          onError,
          true
        );
      },
    };

    if (inningsBreakMs !== undefined) {
      orchestratorOptions.inningsBreakMs = inningsBreakMs;
    }
    if (deliveryIntervalMs !== undefined) {
      orchestratorOptions.deliveryIntervalMs = deliveryIntervalMs;
    }
    if (random !== undefined) {
      orchestratorOptions.random = random;
    }
    if (outcomeProbabilities !== undefined) {
      orchestratorOptions.outcomeProbabilities = outcomeProbabilities;
    }
    if (extrasProbabilities !== undefined) {
      orchestratorOptions.extrasProbabilities = extrasProbabilities;
    }
    if (dismissalProbabilities !== undefined) {
      orchestratorOptions.dismissalProbabilities = dismissalProbabilities;
    }
    if (getTimestamp !== undefined) {
      orchestratorOptions.getTimestamp = getTimestamp;
    }

    return orchestratorOptions;
  }

  function launchNextDemoMatch(token) {
    if (token !== controllerToken) {
      return;
    }

    clearRecycleTimer();
    stopActiveOrchestrator();

    generation += 1;
    const instanceGeneration = generation;
    const instanceId = `${DEMO_MATCH_ID}-gen-${instanceGeneration}`;
    currentInstanceId = instanceId;
    lastError = null;

    let freshMatch;
    try {
      freshMatch = matchFactory({
        matchId: DEMO_MATCH_ID,
        instanceId,
        generation: instanceGeneration,
        matchConfig,
      });
    } catch (error) {
      lastError = error;
      status = CONTROLLER_STATUS.STOPPED;
      safeInvoke(onError, { error, source: "matchFactory", instanceId }, onError, true);
      return;
    }

    const orchestratorOptions = buildOrchestratorOptions(
      token,
      instanceId,
      instanceGeneration,
      1
    );

    const startOrchestrator = (initialVersion = 0) => {
      if (token !== controllerToken || currentInstanceId !== instanceId) {
        return;
      }

      if (persistence?.repository) {
        orchestratorOptions.persistence = {
          repository: persistence.repository,
          matchId: instanceId,
          initialVersion,
        };
      }

      const orchestrator = orchestratorFactory(freshMatch, orchestratorOptions);
      activeOrchestrator = orchestrator;
      status = CONTROLLER_STATUS.RUNNING;

      safeInvoke(
        onMatchCreated,
        {
          matchId: DEMO_MATCH_ID,
          instanceId,
          generation: instanceGeneration,
          match: freshMatch,
        },
        onError
      );

      if (token === controllerToken && activeOrchestrator === orchestrator) {
        orchestrator.start();
      }
    };

    if (
      persistence?.repository &&
      typeof persistence.repository.createNextGeneration === "function"
    ) {
      Promise.resolve(
        persistence.repository.createNextGeneration({
          logicalId: DEMO_MATCH_ID,
          matchId: instanceId,
          generation: instanceGeneration,
          match: freshMatch,
        })
      )
        .then((persisted) => {
          startOrchestrator(persisted?.version ?? 0);
        })
        .catch((error) => {
          if (token !== controllerToken || currentInstanceId !== instanceId) {
            return;
          }
          lastError = error;
          status = CONTROLLER_STATUS.STOPPED;
          safeInvoke(
            onError,
            { error, source: "persistence", instanceId, generation: instanceGeneration },
            onError,
            true
          );
        });
      return;
    }

    startOrchestrator(0);
  }

  function handleDemoMatchComplete(token, instanceId, instanceGeneration, payload) {
    if (
      token !== controllerToken ||
      currentInstanceId !== instanceId ||
      status !== CONTROLLER_STATUS.RUNNING
    ) {
      return;
    }

    // Ensure the completed orchestrator is released before scheduling recycling.
    stopActiveOrchestrator();
    clearRecycleTimer();
    completedCount += 1;
    status = CONTROLLER_STATUS.RECYCLING;

    safeInvoke(
      onMatchComplete,
      {
        ...payload,
        matchId: DEMO_MATCH_ID,
        instanceId,
        generation: instanceGeneration,
      },
      onError
    );

    if (token !== controllerToken || status !== CONTROLLER_STATUS.RECYCLING) {
      return;
    }

    safeInvoke(
      onRecycleScheduled,
      {
        matchId: DEMO_MATCH_ID,
        previousInstanceId: instanceId,
        delayMs: recycleDelayMs,
        generation: instanceGeneration,
      },
      onError
    );

    if (token !== controllerToken || status !== CONTROLLER_STATUS.RECYCLING) {
      return;
    }

    recycleTimer = scheduleFn(() => {
      recycleTimer = null;
      launchNextDemoMatch(token);
    }, recycleDelayMs);
  }

  function resolveRecoveryService() {
    if (recoveryService) {
      return recoveryService;
    }
    if (persistence?.repository) {
      return createRecoveryService(persistence.repository);
    }
    return null;
  }

  async function recoverAndStart() {
    if (
      status === CONTROLLER_STATUS.RUNNING ||
      status === CONTROLLER_STATUS.RECYCLING ||
      isRecovering
    ) {
      return {
        started: false,
        outcome: "ALREADY_ACTIVE",
        instanceId: currentInstanceId,
        generation,
      };
    }

    const activeRecoveryService = resolveRecoveryService();
    if (!activeRecoveryService) {
      const error = new Error(
        "Recovery requires either recoveryService or persistence.repository."
      );
      lastError = error;
      status = CONTROLLER_STATUS.STOPPED;
      safeInvoke(onError, { error, source: "recovery", instanceId: null }, onError, true);
      return { started: false, outcome: "ERROR", error };
    }

    clearRecycleTimer();
    stopActiveOrchestrator();
    controllerToken += 1;
    const token = controllerToken;
    lastError = null;
    isRecovering = true;

    try {
      const recovered = await activeRecoveryService.recoverMatch({
        logicalId: DEMO_MATCH_ID,
      });

      if (token !== controllerToken) {
        return {
          started: false,
          outcome: "CANCELLED",
          instanceId: currentInstanceId,
          generation,
        };
      }

      if (recovered.outcome === RECOVERY_OUTCOME.NO_MATCH) {
        generation = 0;
        currentInstanceId = null;
        launchNextDemoMatch(token);
        return {
          started: true,
          outcome: recovered.outcome,
          matchId: DEMO_MATCH_ID,
          instanceId: currentInstanceId,
          generation,
        };
      }

      if (recovered.outcome === RECOVERY_OUTCOME.UNRECOVERABLE_ABANDONED) {
        generation = recovered.generation;
        currentInstanceId = recovered.matchId;
        const error = new Error(
          `Latest demo match "${recovered.matchId}" is ABANDONED and cannot be resumed automatically.`
        );
        lastError = error;
        status = CONTROLLER_STATUS.STOPPED;
        safeInvoke(
          onError,
          { error, source: "recovery", instanceId: recovered.matchId, generation: recovered.generation },
          onError,
          true
        );
        return {
          started: false,
          outcome: recovered.outcome,
          matchId: DEMO_MATCH_ID,
          instanceId: recovered.matchId,
          generation: recovered.generation,
          error,
        };
      }

      if (recovered.outcome === RECOVERY_OUTCOME.RECOVERED_COMPLETED) {
        generation = recovered.generation;
        currentInstanceId = recovered.matchId;
        completedCount += 1;
        status = CONTROLLER_STATUS.RECYCLING;

        safeInvoke(
          onRecycleScheduled,
          {
            matchId: DEMO_MATCH_ID,
            previousInstanceId: recovered.matchId,
            delayMs: recycleDelayMs,
            generation: recovered.generation,
          },
          onError
        );

        if (token === controllerToken && status === CONTROLLER_STATUS.RECYCLING) {
          recycleTimer = scheduleFn(() => {
            recycleTimer = null;
            launchNextDemoMatch(token);
          }, recycleDelayMs);
        }

        return {
          started: false,
          outcome: recovered.outcome,
          matchId: DEMO_MATCH_ID,
          instanceId: recovered.matchId,
          generation: recovered.generation,
          result: recovered.match.state.result,
        };
      }

      // RECOVERED_ACTIVE or RECOVERED_INNINGS_BREAK
      generation = recovered.generation;
      currentInstanceId = recovered.matchId;

      const orchestratorOptions = buildOrchestratorOptions(
        token,
        recovered.matchId,
        recovered.generation,
        recovered.nextSeq
      );

      if (persistence?.repository) {
        orchestratorOptions.persistence = {
          repository: persistence.repository,
          matchId: recovered.matchId,
          initialVersion: recovered.version,
        };
      }

      const orchestrator = orchestratorFactory(recovered.match, orchestratorOptions);
      activeOrchestrator = orchestrator;
      status = CONTROLLER_STATUS.RUNNING;

      if (token === controllerToken && activeOrchestrator === orchestrator) {
        orchestrator.start();
      }

      return {
        started: true,
        outcome: recovered.outcome,
        resumeAction: recovered.resumeAction,
        matchId: DEMO_MATCH_ID,
        instanceId: recovered.matchId,
        generation: recovered.generation,
        version: recovered.version,
        lastSeq: recovered.lastSeq,
        nextSeq: recovered.nextSeq,
      };
    } catch (error) {
      if (token === controllerToken) {
        lastError = error;
        status = CONTROLLER_STATUS.STOPPED;
        safeInvoke(
          onError,
          { error, source: "recovery", instanceId: currentInstanceId, generation },
          onError,
          true
        );
      }
      return { started: false, outcome: "ERROR", error };
    } finally {
      isRecovering = false;
    }
  }

  function start() {
    if (
      status === CONTROLLER_STATUS.RUNNING ||
      status === CONTROLLER_STATUS.RECYCLING ||
      isRecovering
    ) {
      return false;
    }

    clearRecycleTimer();
    stopActiveOrchestrator();
    controllerToken += 1;
    lastError = null;

    launchNextDemoMatch(controllerToken);
    return true;
  }

  function stop() {
    if (status === CONTROLLER_STATUS.STOPPED && !isRecovering) {
      return false;
    }

    controllerToken += 1;
    clearRecycleTimer();
    stopActiveOrchestrator();
    status = CONTROLLER_STATUS.STOPPED;

    safeInvoke(
      onStop,
      { matchId: DEMO_MATCH_ID, instanceId: currentInstanceId, generation },
      onError
    );
    return true;
  }

  async function stopAndDrain() {
    const orchestrator = activeOrchestrator;
    stop();
    await orchestrator?.waitForPendingPersistence?.();
  }

  return {
    start,
    recoverAndStart,
    stop,
    stopAndDrain,
    getStatus: () => status,
    isRunning: () => status === CONTROLLER_STATUS.RUNNING,
    isRecycling: () => status === CONTROLLER_STATUS.RECYCLING,
    isRecovering: () => isRecovering,
    getPublicMatchId: () => DEMO_MATCH_ID,
    getCurrentInstanceId: () => currentInstanceId,
    getGeneration: () => generation,
    getCompletedCount: () => completedCount,
    getActiveOrchestratorCount: () => (activeOrchestrator ? 1 : 0),
    getMatchState: () => activeOrchestrator?.getMatchState() ?? null,
    getMatchSummary: () => activeOrchestrator?.getMatchSummary() ?? null,
    getOrchestratorStatus: () => activeOrchestrator?.getStatus?.() ?? null,
    getWorkerStatus: () => activeOrchestrator?.getWorkerStatus?.() ?? null,
    getLastSeq: () => activeOrchestrator?.getLastSeq?.() ?? null,
    getStatusSnapshot: () => {
      const summary = activeOrchestrator?.getMatchSummary?.() ?? null;
      return Object.freeze({
        matchId: DEMO_MATCH_ID,
        generation,
        instanceId: currentInstanceId,
        controllerStatus: status,
        orchestratorStatus: activeOrchestrator?.getStatus?.() ?? null,
        workerStatus: activeOrchestrator?.getWorkerStatus?.() ?? null,
        currentInningsNumber: summary?.currentInningsNumber ?? null,
        lastSeq: activeOrchestrator?.getLastSeq?.() ?? null,
        score: summary?.currentInnings?.score ?? null,
        wickets: summary?.currentInnings?.wickets ?? null,
        legalBalls: summary?.currentInnings?.legalBalls ?? null,
        completedCount,
        isAwaitingInningsBreak:
          activeOrchestrator?.getStatus?.() === ORCHESTRATOR_STATUS.INNINGS_BREAK,
        isRecycling: status === CONTROLLER_STATUS.RECYCLING,
        lastError,
      });
    },
    getLastError: () => lastError,
  };
}
