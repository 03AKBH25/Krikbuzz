import {
  INNINGS_STATUS,
  MATCH_STATUS,
  assertMatchInvariants,
  beginSecondInnings,
  getMatchSummary,
} from "../engine/index.js";
import { createSimulatorWorker } from "./simulatorWorker.js";

export const DEFAULT_INNINGS_BREAK_MS = 10000;

export const ORCHESTRATOR_STATUS = Object.freeze({
  IDLE: "IDLE",
  FIRST_INNINGS: "FIRST_INNINGS",
  INNINGS_BREAK: "INNINGS_BREAK",
  SECOND_INNINGS: "SECOND_INNINGS",
  COMPLETED: "COMPLETED",
  STOPPED: "STOPPED",
  ERROR: "ERROR",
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
          match: payload?.match ?? null,
          instanceId: payload?.instanceId ?? null,
        });
      } catch {
        // Never allow a failing error callback to corrupt orchestrator state.
      }
    }
  }
}

export function createMatchOrchestrator(initialMatch, options = {}) {
  assertMatchInvariants(initialMatch);

  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("options must be an object.");
  }

  const {
    instanceId = null,
    inningsBreakMs = DEFAULT_INNINGS_BREAK_MS,
    deliveryIntervalMs = undefined,
    initialSeq = 1,
    random = undefined,
    outcomeProbabilities = undefined,
    extrasProbabilities = undefined,
    dismissalProbabilities = undefined,
    getTimestamp = undefined,
    scheduler = undefined,
    persistence = undefined,
    workerFactory = createSimulatorWorker,
    onDelivery = undefined,
    onInningsComplete = undefined,
    onInningsBreakStart = undefined,
    onSecondInningsStart = undefined,
    onMatchComplete = undefined,
    onError = undefined,
    onStop = undefined,
  } = options;

  if (
    typeof inningsBreakMs !== "number" ||
    !Number.isFinite(inningsBreakMs) ||
    inningsBreakMs < 0
  ) {
    throw new Error("inningsBreakMs must be a finite non-negative number.");
  }

  if (!Number.isInteger(initialSeq) || initialSeq < 1) {
    throw new Error("initialSeq must be a positive integer.");
  }

  if (typeof workerFactory !== "function") {
    throw new Error("workerFactory must be a function.");
  }

  const scheduleFn = scheduler?.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelFn = scheduler?.clearTimeout ?? ((handle) => clearTimeout(handle));

  if (typeof scheduleFn !== "function" || typeof cancelFn !== "function") {
    throw new Error("scheduler must provide setTimeout and clearTimeout functions.");
  }

  let currentMatch = initialMatch;
  let status =
    initialMatch.state.status === MATCH_STATUS.COMPLETED
      ? ORCHESTRATOR_STATUS.COMPLETED
      : ORCHESTRATOR_STATUS.IDLE;
  let nextSeq = initialSeq;
  let lastSeq = initialSeq > 1 ? initialSeq - 1 : null;
  let snapshotVersion = persistence?.initialVersion ?? 0;
  let lastError = null;
  let activeWorker = null;
  let pendingPersistenceDrain = Promise.resolve();
  const pendingPersistence = new Set();
  let breakTimer = null;
  let lifecycleToken = 0;
  let completionNotified = false;
  let isTransitioning = false;

  function clearBreakTimer() {
    if (breakTimer !== null) {
      cancelFn(breakTimer);
      breakTimer = null;
    }
  }

  function stopActiveWorker() {
    const worker = activeWorker;
    activeWorker = null;
    if (worker) {
      pendingPersistenceDrain = Promise.resolve(worker.waitForPendingPersistence?.());
      worker.stop();
    }
  }

  function isActiveStatus() {
    return (
      status === ORCHESTRATOR_STATUS.FIRST_INNINGS ||
      status === ORCHESTRATOR_STATUS.INNINGS_BREAK ||
      status === ORCHESTRATOR_STATUS.SECOND_INNINGS
    );
  }

  function finalizeCompletedMatch(token, matchState, lastDelivery = null) {
    if (token !== lifecycleToken || status === ORCHESTRATOR_STATUS.COMPLETED) {
      return;
    }

    clearBreakTimer();
    stopActiveWorker();
    lifecycleToken += 1;

    currentMatch = matchState;
    status = ORCHESTRATOR_STATUS.COMPLETED;

    if (!completionNotified) {
      completionNotified = true;
      safeInvoke(
        onMatchComplete,
        {
          match: currentMatch,
          result: currentMatch.state.result,
          lastDelivery,
          instanceId,
        },
        onError
      );
    }
  }

  function handleOrchestratorError(token, error, source = "orchestrator") {
    if (token !== lifecycleToken) {
      return;
    }

    lastError = error;

    if (source === "callback") {
      safeInvoke(
        onError,
        { error, source, match: currentMatch, instanceId },
        onError,
        true
      );
      return;
    }

    clearBreakTimer();
    stopActiveWorker();
    lifecycleToken += 1;
    status = ORCHESTRATOR_STATUS.ERROR;

    safeInvoke(
      onError,
      { error, source, match: currentMatch, instanceId },
      onError,
      true
    );
  }

  function launchWorkerForCurrentInnings(token) {
    if (token !== lifecycleToken) {
      return;
    }

    // Never allow overlapping workers.
    stopActiveWorker();

    const workerOptions = {
      initialSeq: nextSeq,
      scheduler: { setTimeout: scheduleFn, clearTimeout: cancelFn },
      ...(persistence?.repository
        ? {
            persistence: {
              repository: persistence.repository,
              matchId: persistence.matchId ?? instanceId ?? currentMatch.state.matchId,
              initialVersion: snapshotVersion,
            },
          }
        : {}),
      onDelivery: (payload) => {
        if (token !== lifecycleToken) {
          return;
        }
        currentMatch = payload.match;
        if (payload.snapshotVersion !== undefined) {
          snapshotVersion = payload.snapshotVersion;
        } else if (activeWorker?.getSnapshotVersion) {
          snapshotVersion = activeWorker.getSnapshotVersion();
        }
        if (payload.event?.seq !== undefined) {
          lastSeq = payload.event.seq;
        }
        if (activeWorker) {
          nextSeq = activeWorker.getNextSeq();
        }
        safeInvoke(onDelivery, { ...payload, instanceId }, onError);
      },
      onInningsComplete: (payload) => {
        if (
          token !== lifecycleToken ||
          status !== ORCHESTRATOR_STATUS.FIRST_INNINGS
        ) {
          return;
        }
        currentMatch = payload.match;
        if (payload.snapshotVersion !== undefined) {
          snapshotVersion = payload.snapshotVersion;
        } else if (activeWorker?.getSnapshotVersion) {
          snapshotVersion = activeWorker.getSnapshotVersion();
        }
        if (activeWorker) {
          nextSeq = activeWorker.getNextSeq();
        }
        handleFirstInningsComplete(token, payload);
      },
      onMatchComplete: (payload) => {
        if (token !== lifecycleToken) {
          return;
        }
        currentMatch = payload.match;
        if (payload.snapshotVersion !== undefined) {
          snapshotVersion = payload.snapshotVersion;
        } else if (activeWorker?.getSnapshotVersion) {
          snapshotVersion = activeWorker.getSnapshotVersion();
        }
        finalizeCompletedMatch(token, payload.match, payload.lastDelivery ?? null);
      },
      onError: (payload) => {
        if (token !== lifecycleToken) {
          return;
        }
        if (payload.match) {
          currentMatch = payload.match;
        }
        handleOrchestratorError(
          token,
          payload.error,
          payload.source ?? "worker"
        );
      },
    };

    if (deliveryIntervalMs !== undefined) {
      workerOptions.intervalMs = deliveryIntervalMs;
    }
    if (random !== undefined) {
      workerOptions.random = random;
    }
    if (outcomeProbabilities !== undefined) {
      workerOptions.outcomeProbabilities = outcomeProbabilities;
    }
    if (extrasProbabilities !== undefined) {
      workerOptions.extrasProbabilities = extrasProbabilities;
    }
    if (dismissalProbabilities !== undefined) {
      workerOptions.dismissalProbabilities = dismissalProbabilities;
    }
    if (getTimestamp !== undefined) {
      workerOptions.getTimestamp = getTimestamp;
    }


    let worker;
    try {
      worker = workerFactory(currentMatch, workerOptions);
      activeWorker = worker;
      worker.start();
    } catch (error) {
      handleOrchestratorError(token, error, "workerFactory");
      return;
    }

    // If worker synchronously completed or paused during start, avoid keeping a stale ref
    // if the lifecycle already transitioned away.
    if (activeWorker === worker && token !== lifecycleToken) {
      activeWorker = null;
      worker.stop();
    }
  }

  function transitionToSecondInnings(token) {
    if (
      token !== lifecycleToken ||
      status !== ORCHESTRATOR_STATUS.INNINGS_BREAK ||
      isTransitioning
    ) {
      return;
    }

    isTransitioning = true;
    clearBreakTimer();

    try {
      const nextMatch = beginSecondInnings(currentMatch);

      if (
        persistence?.repository &&
        typeof persistence.repository.persistInningsTransition === "function"
      ) {
        const matchId = persistence.matchId ?? instanceId ?? nextMatch.state.matchId;
        const transitionPromise = Promise.resolve(
          persistence.repository.persistInningsTransition({
            matchId,
            expectedVersion: snapshotVersion,
            match: nextMatch,
          })
        );
        pendingPersistence.add(transitionPromise);
        transitionPromise
          .then((transitionResult) => {
            isTransitioning = false;
            if (token !== lifecycleToken || status !== ORCHESTRATOR_STATUS.INNINGS_BREAK) {
              return;
            }
            if (transitionResult?.version !== undefined) {
              snapshotVersion = transitionResult.version;
            }
            currentMatch = nextMatch;
            status = ORCHESTRATOR_STATUS.SECOND_INNINGS;

            safeInvoke(
              onSecondInningsStart,
              {
                match: currentMatch,
                inningsNumber: 2,
                target: currentMatch.state.innings[1]?.target ?? null,
                instanceId,
                snapshotVersion,
              },
              onError
            );

            if (token === lifecycleToken && status === ORCHESTRATOR_STATUS.SECOND_INNINGS) {
              launchWorkerForCurrentInnings(token);
            }
          })
          .catch((error) => {
            isTransitioning = false;
            handleOrchestratorError(token, error, "persistence");
          })
          .finally(() => pendingPersistence.delete(transitionPromise));
        return;
      }

      currentMatch = nextMatch;
      status = ORCHESTRATOR_STATUS.SECOND_INNINGS;

      safeInvoke(
        onSecondInningsStart,
        {
          match: currentMatch,
          inningsNumber: 2,
          target: currentMatch.state.innings[1]?.target ?? null,
          instanceId,
        },
        onError
      );

      if (token === lifecycleToken && status === ORCHESTRATOR_STATUS.SECOND_INNINGS) {
        launchWorkerForCurrentInnings(token);
      }
      isTransitioning = false;
    } catch (error) {
      isTransitioning = false;
      handleOrchestratorError(token, error, "transition");
    }
  }

  function handleFirstInningsComplete(token, payload) {
    if (
      token !== lifecycleToken ||
      status !== ORCHESTRATOR_STATUS.FIRST_INNINGS ||
      isTransitioning
    ) {
      return;
    }

    stopActiveWorker();
    clearBreakTimer();
    status = ORCHESTRATOR_STATUS.INNINGS_BREAK;

    safeInvoke(onInningsComplete, { ...payload, instanceId }, onError);

    if (token !== lifecycleToken || status !== ORCHESTRATOR_STATUS.INNINGS_BREAK) {
      return;
    }

    safeInvoke(
      onInningsBreakStart,
      {
        match: currentMatch,
        durationMs: inningsBreakMs,
        instanceId,
      },
      onError
    );

    if (token !== lifecycleToken || status !== ORCHESTRATOR_STATUS.INNINGS_BREAK) {
      return;
    }

    breakTimer = scheduleFn(() => {
      breakTimer = null;
      transitionToSecondInnings(token);
    }, inningsBreakMs);
  }

  function start() {
    if (isActiveStatus()) {
      return false;
    }

    if (
      status === ORCHESTRATOR_STATUS.COMPLETED ||
      currentMatch.state.status === MATCH_STATUS.COMPLETED
    ) {
      status = ORCHESTRATOR_STATUS.COMPLETED;
      if (!completionNotified) {
        completionNotified = true;
        safeInvoke(
          onMatchComplete,
          {
            match: currentMatch,
            result: currentMatch.state.result,
            lastDelivery: null,
            instanceId,
          },
          onError
        );
      }
      return false;
    }

    if (currentMatch.state.status === MATCH_STATUS.ABANDONED) {
      handleOrchestratorError(
        lifecycleToken,
        new Error('Cannot orchestrate a match with status "ABANDONED".'),
        "lifecycle"
      );
      return false;
    }

    clearBreakTimer();
    stopActiveWorker();
    lifecycleToken += 1;
    const token = lifecycleToken;
    lastError = null;

    const currentInnings = currentMatch.state.innings.find(
      (entry) => entry.inningsNumber === currentMatch.state.currentInningsNumber
    );

    if (!currentInnings) {
      handleOrchestratorError(
        token,
        new Error(`Active innings #${currentMatch.state.currentInningsNumber} not found.`),
        "lifecycle"
      );
      return false;
    }

    if (
      currentInnings.inningsNumber === 1 &&
      currentInnings.status === INNINGS_STATUS.COMPLETED
    ) {
      status = ORCHESTRATOR_STATUS.FIRST_INNINGS;
      handleFirstInningsComplete(token, {
        match: currentMatch,
        inningsNumber: 1,
        reason: null,
      });
      return true;
    }

    status =
      currentInnings.inningsNumber === 2
        ? ORCHESTRATOR_STATUS.SECOND_INNINGS
        : ORCHESTRATOR_STATUS.FIRST_INNINGS;

    launchWorkerForCurrentInnings(token);
    return true;
  }

  function stop() {
    if (
      status === ORCHESTRATOR_STATUS.STOPPED ||
      status === ORCHESTRATOR_STATUS.COMPLETED
    ) {
      return false;
    }

    lifecycleToken += 1;
    clearBreakTimer();
    stopActiveWorker();
    status = ORCHESTRATOR_STATUS.STOPPED;

    safeInvoke(onStop, { match: currentMatch, instanceId }, onError);
    return true;
  }

  return {
    start,
    stop,
    getStatus: () => status,
    isRunning: () => isActiveStatus(),
    isCompleted: () => status === ORCHESTRATOR_STATUS.COMPLETED,
    isStopped: () => status === ORCHESTRATOR_STATUS.STOPPED,
    getMatchState: () => currentMatch,
    getMatchSummary: () => getMatchSummary(currentMatch),
    getInstanceId: () => instanceId,
    getLastError: () => lastError,
    getActiveWorkerCount: () => (activeWorker ? 1 : 0),
    getWorkerStatus: () => activeWorker?.getStatus?.() ?? null,
    getNextSeq: () => nextSeq,
    getLastSeq: () => lastSeq,
    getSnapshotVersion: () => snapshotVersion,
    async waitForPendingPersistence() {
      await pendingPersistenceDrain;
      await activeWorker?.waitForPendingPersistence?.();
      await Promise.allSettled([...pendingPersistence]);
    },
  };
}
