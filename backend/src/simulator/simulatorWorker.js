import {
  INNINGS_STATUS,
  MATCH_STATUS,
  assertMatchInvariants,
  chooseNextBowler,
  recordDelivery,
  replaceDismissedPlayer,
} from "../engine/index.js";
import { generateDeliveryInput } from "./deliveryGenerator.js";

export const DEFAULT_DELIVERY_INTERVAL_MS = 3000;

export const WORKER_STATUS = Object.freeze({
  IDLE: "IDLE",
  RUNNING: "RUNNING",
  PAUSED: "PAUSED",
  STOPPED: "STOPPED",
});

export const PAUSE_REASON = Object.freeze({
  INNINGS_COMPLETED: "INNINGS_COMPLETED",
  MATCH_COMPLETED: "MATCH_COMPLETED",
  MISSING_BOWLER: "MISSING_BOWLER",
  MISSING_BATTER: "MISSING_BATTER",
  ERROR: "ERROR",
  STOPPED: "STOPPED",
});

const DEFINITIVE_ROLLBACK_ERROR_CODES = new Set([
  "OPTIMISTIC_CONCURRENCY_CONFLICT",
  "DUPLICATE_SEQUENCE",
  "INVALID_VERSION",
  "MISSING_INNINGS",
]);

function cloneMatchSnapshot(match) {
  if (!match || typeof match !== "object") {
    return match;
  }

  return {
    config:
      match.config && typeof match.config === "object"
        ? Object.isFrozen(match.config)
          ? match.config
          : Object.freeze(structuredClone(match.config))
        : match.config,
    state:
      match.state && typeof match.state === "object"
        ? structuredClone(match.state)
        : match.state,
  };
}

function cloneResult(result) {
  if (result === null || typeof result !== "object") {
    return result;
  }
  return Object.freeze({ ...result });
}

function cloneDeliveryResult(deliveryResult) {
  if (!deliveryResult || typeof deliveryResult !== "object") {
    return deliveryResult;
  }
  return {
    ...deliveryResult,
    match: cloneMatchSnapshot(deliveryResult.match),
    event:
      deliveryResult.event && typeof deliveryResult.event === "object"
        ? { ...deliveryResult.event }
        : deliveryResult.event,
  };
}

function isThenable(value) {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof value.then === "function"
  );
}

function isAmbiguousCommitError(error) {
  if (error?.ambiguous === false) {
    return false;
  }
  if (error?.ambiguous === true) {
    return true;
  }
  if (error?.code && DEFINITIVE_ROLLBACK_ERROR_CODES.has(error.code)) {
    return false;
  }
  return true;
}

function validatePersistenceOption(persistence) {
  if (persistence === undefined || persistence === null) {
    return null;
  }

  if (typeof persistence !== "object" || Array.isArray(persistence)) {
    throw new Error("persistence must be an object when provided.");
  }

  const {
    repository = undefined,
    matchId = undefined,
    initialVersion = 0,
    generateDeliveryId = undefined,
  } = persistence;

  if (repository !== undefined) {
    if (
      repository === null ||
      typeof repository !== "object" ||
      typeof repository.commitDelivery !== "function"
    ) {
      throw new Error("persistence.repository must expose a commitDelivery() function.");
    }
  }

  if (matchId !== undefined && (typeof matchId !== "string" || matchId.trim() === "")) {
    throw new Error("persistence.matchId must be a non-empty string when provided.");
  }

  if (!Number.isInteger(initialVersion) || initialVersion < 0) {
    throw new Error("persistence.initialVersion must be a non-negative integer.");
  }

  if (generateDeliveryId !== undefined && typeof generateDeliveryId !== "function") {
    throw new Error("persistence.generateDeliveryId must be a function when provided.");
  }

  return repository
    ? {
        repository,
        matchId: matchId?.trim() ?? undefined,
        initialVersion,
        generateDeliveryId,
      }
    : null;
}

function validateCommitResult(
  commitResult,
  { matchId, expectedVersion, expectedSeq, deliveryId }
) {
  if (
    commitResult === null ||
    typeof commitResult !== "object" ||
    Array.isArray(commitResult)
  ) {
    return new Error("commitDelivery() must resolve to a plain result object.");
  }

  if (commitResult.matchId !== matchId) {
    return new Error(
      `commitDelivery() result matchId mismatch (expected "${matchId}", received "${commitResult.matchId}").`
    );
  }

  if (typeof commitResult.deliveryId !== "string" || commitResult.deliveryId.trim() === "") {
    return new Error("commitDelivery() result must include a non-empty deliveryId string.");
  }

  if (
    commitResult.clientDeliveryId !== undefined &&
    commitResult.clientDeliveryId !== deliveryId
  ) {
    return new Error(
      `commitDelivery() result clientDeliveryId mismatch (expected "${deliveryId}", received "${commitResult.clientDeliveryId}").`
    );
  }

  const expectedNextVersion = expectedVersion + 1;
  if (
    !Number.isInteger(commitResult.version) ||
    commitResult.version !== expectedNextVersion
  ) {
    return new Error(
      `commitDelivery() result version mismatch (expected ${expectedNextVersion}, received ${commitResult.version}).`
    );
  }

  if (
    !Number.isInteger(commitResult.lastSeq) ||
    commitResult.lastSeq !== expectedSeq
  ) {
    return new Error(
      `commitDelivery() result lastSeq mismatch (expected ${expectedSeq}, received ${commitResult.lastSeq}).`
    );
  }

  return null;
}

function getTeamById(state, teamId) {
  if (state?.teams?.teamA?.id === teamId) {
    return state.teams.teamA;
  }
  if (state?.teams?.teamB?.id === teamId) {
    return state.teams.teamB;
  }
  return null;
}

export function getMaxOversPerBowler(config) {
  if (config?.maxOversPerBowler !== undefined) {
    if (!Number.isInteger(config.maxOversPerBowler) || config.maxOversPerBowler < 1) {
      throw new Error("config.maxOversPerBowler must be a positive integer.");
    }
    return config.maxOversPerBowler;
  }

  if (Number.isInteger(config?.oversPerInnings) && config.oversPerInnings >= 1) {
    // Derive limited-overs per-bowler quota from innings length without hardcoding T20 (4 overs for 20, 10 for 50).
    return Math.ceil(config.oversPerInnings / 5);
  }

  return null;
}

export function selectEligibleBowler(match, innings) {
  const bowlingTeam = getTeamById(match.state, innings.bowlingTeamId);
  if (!bowlingTeam || !Array.isArray(bowlingTeam.players)) {
    return null;
  }

  const maxOversPerBowler = getMaxOversPerBowler(match.config);
  const ballsPerOver = match.config?.ballsPerOver ?? 6;
  const maxBallsPerBowler =
    maxOversPerBowler !== null ? maxOversPerBowler * ballsPerOver : null;

  const eligible = bowlingTeam.players.filter((player) => {
    if (!player || player.id === innings.previousBowlerId) {
      return false;
    }

    const stats = innings.bowlingStats?.[player.id];
    if (!stats) {
      return false;
    }

    if (maxBallsPerBowler !== null && stats.legalBalls >= maxBallsPerBowler) {
      return false;
    }

    return true;
  });

  if (eligible.length === 0) {
    return null;
  }

  // Deterministically rotate through eligible bowlers by choosing fewest legal balls bowled,
  // preserving roster order on ties (strict `<`).
  let chosen = eligible[0];
  let minBalls = innings.bowlingStats[chosen.id].legalBalls;

  for (let i = 1; i < eligible.length; i += 1) {
    const candidate = eligible[i];
    const candidateBalls = innings.bowlingStats[candidate.id].legalBalls;
    if (candidateBalls < minBalls) {
      chosen = candidate;
      minBalls = candidateBalls;
    }
  }

  return chosen.id;
}

function findNextEligibleBatter(innings) {
  if (!Array.isArray(innings.battingOrder)) {
    return null;
  }

  return (
    innings.battingOrder.find((playerId) => {
      if (playerId === innings.strikerId || playerId === innings.nonStrikerId) {
        return false;
      }
      const stats = innings.battingStats?.[playerId];
      return Boolean(stats) && !stats.isOut;
    }) ?? null
  );
}

/**
 * Callback contract:
 * - Callbacks are synchronous, fire-and-forget observers invoked in deterministic order.
 * - Both synchronous throws and returned Promise rejections are captured and forwarded
 *   to `onError` with `{ error, source: "callback", match }` (never crashing or stalling).
 * - Failures inside `onError` itself are swallowed to avoid recursive loops.
 */
function safeInvoke(callback, payload, onError, isErrorCallback = false) {
  if (typeof callback !== "function") {
    return;
  }

  const reportCallbackError = (error) => {
    if (!isErrorCallback && typeof onError === "function") {
      try {
        const res = onError({
          error,
          source: "callback",
          match: payload?.match ? cloneMatchSnapshot(payload.match) : null,
        });
        if (isThenable(res)) {
          res.then(undefined, () => {
            // Never allow a rejecting error callback to cause unhandled rejections.
          });
        }
      } catch {
        // Never allow a failing error callback to corrupt worker lifecycle state.
      }
    }
  };

  try {
    const result = callback(payload);
    if (isThenable(result)) {
      result.then(undefined, reportCallbackError);
    }
  } catch (error) {
    reportCallbackError(error);
  }
}

export function createSimulatorWorker(initialMatch, options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("options must be an object.");
  }

  const {
    intervalMs = DEFAULT_DELIVERY_INTERVAL_MS,
    initialSeq = 1,
    random = undefined,
    outcomeProbabilities = undefined,
    extrasProbabilities = undefined,
    dismissalProbabilities = undefined,
    getTimestamp = undefined,
    scheduler = undefined,
    persistence = undefined,
    onDelivery = undefined,
    onInningsComplete = undefined,
    onMatchComplete = undefined,
    onError = undefined,
    onPause = undefined,
    onStop = undefined,
  } = options;

  if (typeof intervalMs !== "number" || !Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new Error("intervalMs must be a finite non-negative number.");
  }

  if (!Number.isInteger(initialSeq) || initialSeq < 1) {
    throw new Error("initialSeq must be a positive integer.");
  }

  const scheduleFn = scheduler?.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelFn = scheduler?.clearTimeout ?? ((handle) => clearTimeout(handle));

  if (typeof scheduleFn !== "function" || typeof cancelFn !== "function") {
    throw new Error("scheduler must provide setTimeout and clearTimeout functions.");
  }

  const validatedPersistence = validatePersistenceOption(persistence);

  // Clone initial match so external mutations cannot corrupt worker state.
  let currentMatch = cloneMatchSnapshot(initialMatch);
  let status = WORKER_STATUS.IDLE;
  let pauseReason = null;
  let lastError = null;
  let nextSeq = initialSeq;
  let lastSeq = null;
  let snapshotVersion = validatedPersistence?.initialVersion ?? 0;
  let isProcessing = false;
  let timerHandle = null;
  let runToken = 0;
  let matchCompletionNotified = false;
  let pendingCommit = null;
  let pendingCommitPromise = null;
  let ambiguousCommit = null;

  function notifyMatchComplete(payload) {
    if (matchCompletionNotified) {
      return;
    }
    matchCompletionNotified = true;
    safeInvoke(onMatchComplete, payload, onError);
  }

  function clearPendingTimer() {
    if (timerHandle === null || timerHandle === undefined) {
      timerHandle = null;
      return;
    }

    const handleToClear = timerHandle;
    timerHandle = null;

    try {
      cancelFn(handleToClear);
    } catch (error) {
      // Never allow clearTimeout failures to abort lifecycle transitions or retain stale handles.
      safeInvoke(
        onError,
        {
          error,
          source: "scheduler",
          operation: "clearTimeout",
          match: cloneMatchSnapshot(currentMatch),
        },
        onError,
        true
      );
    }
  }

  function transitionToPaused(reason, error = null, errorSource = undefined) {
    runToken += 1;
    status = WORKER_STATUS.PAUSED;
    pauseReason = reason;
    lastError = error;
    clearPendingTimer();

    if (error !== null) {
      safeInvoke(
        onError,
        {
          error,
          reason,
          ...(errorSource ? { source: errorSource } : {}),
          match: cloneMatchSnapshot(currentMatch),
        },
        onError,
        true
      );
    }

    safeInvoke(
      onPause,
      { reason, error, match: cloneMatchSnapshot(currentMatch) },
      onError
    );
  }

  function transitionToStopped(reason) {
    runToken += 1;
    status = WORKER_STATUS.STOPPED;
    pauseReason = reason;
    clearPendingTimer();

    safeInvoke(
      onStop,
      { reason, match: cloneMatchSnapshot(currentMatch) },
      onError
    );
  }

  function scheduleNextTick(token) {
    if (status !== WORKER_STATUS.RUNNING || token !== runToken) {
      return false;
    }

    clearPendingTimer();

    if (status !== WORKER_STATUS.RUNNING || token !== runToken) {
      return false;
    }

    let firedSynchronously = false;
    let handle;
    try {
      handle = scheduleFn(() => {
        firedSynchronously = true;
        timerHandle = null;
        runTick(token);
      }, intervalMs);
    } catch (error) {
      if (status === WORKER_STATUS.RUNNING && token === runToken) {
        transitionToPaused(PAUSE_REASON.ERROR, error, "scheduler");
      }
      return false;
    }

    if (!firedSynchronously) {
      if (status === WORKER_STATUS.RUNNING && token === runToken) {
        if (handle !== null && handle !== undefined) {
          timerHandle = handle;
        }
      } else if (handle !== null && handle !== undefined) {
        try {
          cancelFn(handle);
        } catch (cancelError) {
          safeInvoke(
            onError,
            {
              error: cancelError,
              source: "scheduler",
              operation: "clearTimeout",
              match: cloneMatchSnapshot(currentMatch),
            },
            onError,
            true
          );
        }
      }
    }

    return true;
  }

  function finalizeTick(token, deliveryResult) {
    // Commit latest match state, version, and sequence before invoking callbacks so a
    // callback failure can never corrupt state or replay the same delivery.
    currentMatch = deliveryResult.match;
    lastSeq = deliveryResult.event.seq;
    nextSeq += 1;

    safeInvoke(
      onDelivery,
      {
        match: cloneMatchSnapshot(currentMatch),
        result: cloneDeliveryResult(deliveryResult),
        event: { ...deliveryResult.event },
        snapshotVersion,
      },
      onError
    );

    // If a callback stopped or paused the worker, honor it without overwriting status.
    if (status !== WORKER_STATUS.RUNNING || token !== runToken) {
      return false;
    }

    if (deliveryResult.matchCompleted) {
      transitionToStopped(PAUSE_REASON.MATCH_COMPLETED);
      notifyMatchComplete({
        match: cloneMatchSnapshot(currentMatch),
        result: cloneResult(currentMatch.state.result),
        lastDelivery: cloneDeliveryResult(deliveryResult),
        snapshotVersion,
      });
      return false;
    }

    if (deliveryResult.inningsCompleted) {
      transitionToPaused(PAUSE_REASON.INNINGS_COMPLETED);
      safeInvoke(
        onInningsComplete,
        {
          match: cloneMatchSnapshot(currentMatch),
          inningsNumber: deliveryResult.event.inningsNumber,
          reason: deliveryResult.inningsEndReason,
          lastDelivery: cloneDeliveryResult(deliveryResult),
          snapshotVersion,
        },
        onError
      );
      return false;
    }

    return true;
  }

  function buildDeliveryId({ matchId, seq, deliveryInput, deliveryResult }) {
    if (validatedPersistence?.generateDeliveryId) {
      const customId = validatedPersistence.generateDeliveryId({
        matchId,
        seq,
        deliveryInput,
        deliveryResult,
      });
      if (typeof customId !== "string" || customId.trim() === "") {
        throw new Error("persistence.generateDeliveryId() must return a non-empty string.");
      }
      return customId.trim();
    }

    return `${matchId}:seq:${seq}`;
  }

  function runTick(token) {
    if (status !== WORKER_STATUS.RUNNING || token !== runToken || isProcessing) {
      return;
    }

    isProcessing = true;
    let shouldScheduleNext = false;
    let deferredCommit = false;

    try {
      assertMatchInvariants(currentMatch);

      const { config, state } = currentMatch;

      if (state.status === MATCH_STATUS.COMPLETED) {
        transitionToStopped(PAUSE_REASON.MATCH_COMPLETED);
        notifyMatchComplete({
          match: cloneMatchSnapshot(currentMatch),
          result: cloneResult(state.result),
        });
        return;
      }

      if (state.status === MATCH_STATUS.ABANDONED) {
        transitionToPaused(
          PAUSE_REASON.ERROR,
          new Error(`Cannot simulate match with status "${state.status}".`)
        );
        return;
      }

      const innings = state.innings.find(
        (entry) => entry.inningsNumber === state.currentInningsNumber
      );

      if (!innings) {
        transitionToPaused(
          PAUSE_REASON.ERROR,
          new Error(`Active innings #${state.currentInningsNumber} was not found.`)
        );
        return;
      }

      if (innings.status === INNINGS_STATUS.COMPLETED || innings.wickets >= config.maxWickets) {
        transitionToPaused(PAUSE_REASON.INNINGS_COMPLETED);
        safeInvoke(
          onInningsComplete,
          {
            match: cloneMatchSnapshot(currentMatch),
            inningsNumber: innings.inningsNumber,
          },
          onError
        );
        return;
      }

      let workingMatch = currentMatch;
      let activeInnings = innings;

      // Resolve pending deferred batter replacement if an eligible batter exists.
      const hasDismissedStriker =
        Boolean(activeInnings.strikerId) &&
        Boolean(activeInnings.battingStats?.[activeInnings.strikerId]?.isOut);
      const hasDismissedNonStriker =
        Boolean(activeInnings.nonStrikerId) &&
        Boolean(activeInnings.battingStats?.[activeInnings.nonStrikerId]?.isOut);

      if (hasDismissedStriker || hasDismissedNonStriker) {
        const eligibleBatterId = findNextEligibleBatter(activeInnings);
        if (!eligibleBatterId) {
          transitionToPaused(
            PAUSE_REASON.MISSING_BATTER,
            new Error("No eligible incoming batter available for pending replacement.")
          );
          return;
        }
        workingMatch = replaceDismissedPlayer(workingMatch, eligibleBatterId);
        activeInnings = workingMatch.state.innings.find(
          (entry) => entry.inningsNumber === workingMatch.state.currentInningsNumber
        );
      }

      if (
        !activeInnings.strikerId ||
        !activeInnings.battingStats?.[activeInnings.strikerId] ||
        !activeInnings.nonStrikerId ||
        !activeInnings.battingStats?.[activeInnings.nonStrikerId]
      ) {
        transitionToPaused(
          PAUSE_REASON.MISSING_BATTER,
          new Error("Valid striker and non-striker are required before simulating a delivery.")
        );
        return;
      }

      // Select the next eligible bowler after an over completes.
      if (activeInnings.needsNextBowler) {
        const nextBowlerId = selectEligibleBowler(workingMatch, activeInnings);
        if (!nextBowlerId) {
          transitionToPaused(
            PAUSE_REASON.MISSING_BOWLER,
            new Error("No eligible bowler available for the next over.")
          );
          return;
        }
        workingMatch = chooseNextBowler(workingMatch, nextBowlerId);
        activeInnings = workingMatch.state.innings.find(
          (entry) => entry.inningsNumber === workingMatch.state.currentInningsNumber
        );
      }

      if (
        !activeInnings.currentBowlerId ||
        !activeInnings.bowlingStats?.[activeInnings.currentBowlerId]
      ) {
        transitionToPaused(
          PAUSE_REASON.MISSING_BOWLER,
          new Error("A valid current bowler is required before simulating a delivery.")
        );
        return;
      }

      // Enforce per-bowler over limit when starting a fresh over with a pre-assigned bowler.
      const maxOversPerBowler = getMaxOversPerBowler(workingMatch.config);
      const maxBallsPerBowler =
        maxOversPerBowler !== null
          ? maxOversPerBowler * (workingMatch.config.ballsPerOver ?? 6)
          : null;
      const currentBowlerBalls =
        activeInnings.bowlingStats[activeInnings.currentBowlerId].legalBalls;
      if (
        maxBallsPerBowler !== null &&
        activeInnings.currentOverLegalBalls === 0 &&
        currentBowlerBalls >= maxBallsPerBowler
      ) {
        transitionToPaused(
          PAUSE_REASON.MISSING_BOWLER,
          new Error(
            `Current bowler "${activeInnings.currentBowlerId}" has reached the maximum over limit (${maxOversPerBowler}).`
          )
        );
        return;
      }

      const generatorOptions = { seq: nextSeq };
      if (random !== undefined) {
        generatorOptions.random = random;
      }
      if (outcomeProbabilities !== undefined) {
        generatorOptions.outcomeProbabilities = outcomeProbabilities;
      }
      if (extrasProbabilities !== undefined) {
        generatorOptions.extrasProbabilities = extrasProbabilities;
      }
      if (dismissalProbabilities !== undefined) {
        generatorOptions.dismissalProbabilities = dismissalProbabilities;
      }
      if (typeof getTimestamp === "function") {
        generatorOptions.timestamp = getTimestamp();
      }

      const deliveryInput = generateDeliveryInput(workingMatch, generatorOptions);
      const deliveryResult = recordDelivery(workingMatch, deliveryInput);

      if (validatedPersistence) {
        const matchId = validatedPersistence.matchId ?? workingMatch.state.matchId;
        const expectedVersion = snapshotVersion;
        const expectedSeq = deliveryResult.event.seq;
        const deliveryId = buildDeliveryId({
          matchId,
          seq: expectedSeq,
          deliveryInput,
          deliveryResult,
        });

        deferredCommit = true;
        pendingCommit = {
          token,
          deliveryId,
          matchId,
          seq: expectedSeq,
          expectedVersion,
        };

        let persistPromise;
        try {
          persistPromise = validatedPersistence.repository.commitDelivery({
            matchId,
            deliveryId,
            expectedVersion,
            match: cloneMatchSnapshot(deliveryResult.match),
            deliveryResult: cloneDeliveryResult(deliveryResult),
            deliveryInput: { ...deliveryInput },
          });
        } catch (syncError) {
          pendingCommit = null;
          pendingCommitPromise = null;
          deferredCommit = false;
          if (isAmbiguousCommitError(syncError)) {
            ambiguousCommit = {
              deliveryId,
              matchId,
              seq: expectedSeq,
              expectedVersion,
              error: syncError,
            };
          }
          if (status === WORKER_STATUS.RUNNING && token === runToken) {
            transitionToPaused(PAUSE_REASON.ERROR, syncError, "persistence");
          } else {
            lastError = syncError;
          }
          return;
        }

        pendingCommitPromise = Promise.resolve(persistPromise);

        pendingCommitPromise.then(
          (commitResult) => {
            const validationError = validateCommitResult(commitResult, {
              matchId,
              expectedVersion,
              expectedSeq,
              deliveryId,
            });

            pendingCommit = null;
            pendingCommitPromise = null;

            if (validationError) {
              // Resolved with invalid payload: DB outcome is ambiguous; do not advance or blindly retry.
              ambiguousCommit = {
                deliveryId,
                matchId,
                seq: expectedSeq,
                expectedVersion,
                error: validationError,
              };
              lastError = validationError;
              isProcessing = false;
              if (status === WORKER_STATUS.RUNNING && token === runToken) {
                transitionToPaused(PAUSE_REASON.ERROR, validationError, "persistence");
              }
              return;
            }

            // Reconcile the verified committed delivery even if stop() was called while in-flight,
            // so a committed delivery is never discarded or replayed on restart.
            snapshotVersion = commitResult.version;

            if (status !== WORKER_STATUS.RUNNING || token !== runToken) {
              currentMatch = deliveryResult.match;
              lastSeq = expectedSeq;
              nextSeq = expectedSeq + 1;
              isProcessing = false;
              return;
            }

            const continueLoop = finalizeTick(token, deliveryResult);
            isProcessing = false;
            if (continueLoop && status === WORKER_STATUS.RUNNING && token === runToken) {
              scheduleNextTick(token);
            }
          },
          (error) => {
            pendingCommit = null;
            pendingCommitPromise = null;
            if (isAmbiguousCommitError(error)) {
              ambiguousCommit = {
                deliveryId,
                matchId,
                seq: expectedSeq,
                expectedVersion,
                error,
              };
            }
            lastError = error;
            isProcessing = false;
            if (status === WORKER_STATUS.RUNNING && token === runToken) {
              transitionToPaused(PAUSE_REASON.ERROR, error, "persistence");
            }
          }
        );
        return;
      }

      shouldScheduleNext = finalizeTick(token, deliveryResult);
    } catch (error) {
      if (status === WORKER_STATUS.RUNNING && token === runToken) {
        transitionToPaused(PAUSE_REASON.ERROR, error);
      }
    } finally {
      if (!deferredCommit) {
        isProcessing = false;
      }
    }

    if (shouldScheduleNext && status === WORKER_STATUS.RUNNING && token === runToken) {
      scheduleNextTick(token);
    }
  }

  function start() {
    if (status === WORKER_STATUS.RUNNING) {
      return false;
    }

    if (pendingCommit !== null || isProcessing) {
      const error = new Error(
        "Cannot restart worker while an in-flight delivery commit is still pending reconciliation."
      );
      lastError = error;
      safeInvoke(
        onError,
        {
          error,
          source: "lifecycle",
          reason: "PENDING_COMMIT",
          match: cloneMatchSnapshot(currentMatch),
        },
        onError,
        true
      );
      return false;
    }

    if (ambiguousCommit !== null) {
      const error = new Error(
        `Cannot restart worker while delivery "${ambiguousCommit.deliveryId}" (seq ${ambiguousCommit.seq}) has an ambiguous commit outcome.`
      );
      lastError = error;
      safeInvoke(
        onError,
        {
          error,
          source: "persistence",
          reason: "AMBIGUOUS_COMMIT",
          match: cloneMatchSnapshot(currentMatch),
        },
        onError,
        true
      );
      return false;
    }

    if (currentMatch?.state?.status === MATCH_STATUS.COMPLETED) {
      if (status !== WORKER_STATUS.STOPPED || pauseReason !== PAUSE_REASON.MATCH_COMPLETED) {
        const shouldNotifyStop = status !== WORKER_STATUS.STOPPED;
        runToken += 1;
        status = WORKER_STATUS.STOPPED;
        pauseReason = PAUSE_REASON.MATCH_COMPLETED;
        clearPendingTimer();
        if (shouldNotifyStop) {
          safeInvoke(
            onStop,
            { reason: PAUSE_REASON.MATCH_COMPLETED, match: cloneMatchSnapshot(currentMatch) },
            onError
          );
        }
      }
      notifyMatchComplete({
        match: cloneMatchSnapshot(currentMatch),
        result: cloneResult(currentMatch.state.result),
      });
      return false;
    }

    clearPendingTimer();
    runToken += 1;
    const token = runToken;
    status = WORKER_STATUS.RUNNING;
    pauseReason = null;
    lastError = null;

    runTick(token);
    return true;
  }

  function stop() {
    if (status === WORKER_STATUS.STOPPED && timerHandle === null) {
      return false;
    }

    transitionToStopped(PAUSE_REASON.STOPPED);
    return true;
  }

  return {
    start,
    stop,
    getStatus: () => status,
    isRunning: () => status === WORKER_STATUS.RUNNING,
    isPaused: () => status === WORKER_STATUS.PAUSED,
    isProcessing: () => isProcessing,
    hasPendingCommit: () => pendingCommit !== null,
    getPendingCommit: () =>
      pendingCommit
        ? Object.freeze({
            deliveryId: pendingCommit.deliveryId,
            matchId: pendingCommit.matchId,
            seq: pendingCommit.seq,
            expectedVersion: pendingCommit.expectedVersion,
          })
        : null,
    hasAmbiguousCommit: () => ambiguousCommit !== null,
    getAmbiguousCommit: () =>
      ambiguousCommit ? Object.freeze({ ...ambiguousCommit }) : null,
    getPauseReason: () => pauseReason,
    getLastError: () => lastError,
    getMatchState: () => cloneMatchSnapshot(currentMatch),
    getNextSeq: () => nextSeq,
    getLastSeq: () => lastSeq,
    getSnapshotVersion: () => snapshotVersion,
    async waitForPendingPersistence() {
      const pending = pendingCommitPromise;
      if (!pending) return;
      try { await pending; } catch { /* The worker records commit errors for recovery. */ }
    },
  };
}
