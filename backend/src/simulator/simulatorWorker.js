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

function getTeamById(state, teamId) {
  if (state?.teams?.teamA?.id === teamId) {
    return state.teams.teamA;
  }
  if (state?.teams?.teamB?.id === teamId) {
    return state.teams.teamB;
  }
  return null;
}

export function selectEligibleBowler(match, innings) {
  const bowlingTeam = getTeamById(match.state, innings.bowlingTeamId);
  if (!bowlingTeam || !Array.isArray(bowlingTeam.players)) {
    return null;
  }

  const eligible = bowlingTeam.players.filter(
    (player) =>
      player &&
      player.id !== innings.previousBowlerId &&
      Boolean(innings.bowlingStats?.[player.id])
  );

  if (eligible.length === 0) {
    return null;
  }

  // Deterministically rotate through eligible bowlers by choosing fewest legal balls bowled.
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
        });
      } catch {
        // Never allow a failing error callback to corrupt worker lifecycle state.
      }
    }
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

  let currentMatch = initialMatch;
  let status = WORKER_STATUS.IDLE;
  let pauseReason = null;
  let lastError = null;
  let nextSeq = initialSeq;
  let isProcessing = false;
  let timerHandle = null;
  let runToken = 0;

  function clearPendingTimer() {
    if (timerHandle !== null) {
      cancelFn(timerHandle);
      timerHandle = null;
    }
  }

  function transitionToPaused(reason, error = null) {
    clearPendingTimer();
    runToken += 1;
    status = WORKER_STATUS.PAUSED;
    pauseReason = reason;
    lastError = error;

    if (error !== null) {
      safeInvoke(onError, { error, reason, match: currentMatch }, onError, true);
    }

    safeInvoke(onPause, { reason, error, match: currentMatch }, onError);
  }

  function transitionToStopped(reason) {
    clearPendingTimer();
    runToken += 1;
    status = WORKER_STATUS.STOPPED;
    pauseReason = reason;

    safeInvoke(onStop, { reason, match: currentMatch }, onError);
  }

  function scheduleNextTick(token) {
    if (status !== WORKER_STATUS.RUNNING || token !== runToken) {
      return;
    }

    clearPendingTimer();
    timerHandle = scheduleFn(() => {
      timerHandle = null;
      runTick(token);
    }, intervalMs);
  }

  function runTick(token) {
    if (status !== WORKER_STATUS.RUNNING || token !== runToken || isProcessing) {
      return;
    }

    isProcessing = true;
    let shouldScheduleNext = false;

    try {
      assertMatchInvariants(currentMatch);

      const { config, state } = currentMatch;

      if (state.status === MATCH_STATUS.COMPLETED) {
        transitionToStopped(PAUSE_REASON.MATCH_COMPLETED);
        safeInvoke(onMatchComplete, { match: currentMatch, result: state.result }, onError);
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
          { match: currentMatch, inningsNumber: innings.inningsNumber },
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

      // Commit latest match state and sequence before invoking callbacks so a
      // callback failure can never corrupt state or replay the same delivery.
      currentMatch = deliveryResult.match;
      nextSeq += 1;

      safeInvoke(
        onDelivery,
        {
          match: currentMatch,
          result: deliveryResult,
          event: deliveryResult.event,
        },
        onError
      );

      // If a callback stopped or paused the worker, honor it without overwriting status.
      if (status !== WORKER_STATUS.RUNNING || token !== runToken) {
        return;
      }

      if (deliveryResult.matchCompleted) {
        transitionToStopped(PAUSE_REASON.MATCH_COMPLETED);
        safeInvoke(
          onMatchComplete,
          {
            match: currentMatch,
            result: currentMatch.state.result,
            lastDelivery: deliveryResult,
          },
          onError
        );
        return;
      }

      if (deliveryResult.inningsCompleted) {
        transitionToPaused(PAUSE_REASON.INNINGS_COMPLETED);
        safeInvoke(
          onInningsComplete,
          {
            match: currentMatch,
            inningsNumber: deliveryResult.event.inningsNumber,
            reason: deliveryResult.inningsEndReason,
            lastDelivery: deliveryResult,
          },
          onError
        );
        return;
      }

      shouldScheduleNext = true;
    } catch (error) {
      if (status === WORKER_STATUS.RUNNING && token === runToken) {
        transitionToPaused(PAUSE_REASON.ERROR, error);
      }
    } finally {
      isProcessing = false;
    }

    if (shouldScheduleNext && status === WORKER_STATUS.RUNNING && token === runToken) {
      scheduleNextTick(token);
    }
  }

  function start() {
    if (status === WORKER_STATUS.RUNNING) {
      return false;
    }

    if (currentMatch?.state?.status === MATCH_STATUS.COMPLETED) {
      transitionToStopped(PAUSE_REASON.MATCH_COMPLETED);
      safeInvoke(
        onMatchComplete,
        { match: currentMatch, result: currentMatch.state.result },
        onError
      );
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
    getPauseReason: () => pauseReason,
    getLastError: () => lastError,
    getMatchState: () => currentMatch,
    getNextSeq: () => nextSeq,
  };
}
