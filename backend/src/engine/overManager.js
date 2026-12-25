import { EXTRAS_TYPES } from "./deliveryEvent.js";
import { INNINGS_STATUS } from "./inningsState.js";
import { MATCH_STATUS } from "./matchState.js";

/**
 * Separates penalty extras from runs physically completed between the wickets.
 * Boundaries (4 or 6, or 4-run byes/leg-byes/wide-byes) do not rotate strike.
 */
export function calculateCompletedRuns({
  batterRuns = 0,
  extras = 0,
  extrasType = null,
  completedRuns = undefined,
} = {}) {
  if (completedRuns !== undefined) {
    if (!Number.isInteger(completedRuns) || completedRuns < 0) {
      throw new Error("completedRuns must be a non-negative integer.");
    }

    const maxCompletedRuns =
      extrasType === EXTRAS_TYPES.WIDE
        ? Math.max(0, extras - 1)
        : extrasType === EXTRAS_TYPES.BYE || extrasType === EXTRAS_TYPES.LEG_BYE
          ? extras
          : batterRuns;

    if (completedRuns > maxCompletedRuns) {
      throw new Error(
        `completedRuns (${completedRuns}) cannot exceed actual scored runs (${maxCompletedRuns}); use battersCrossed for unfinished run-out crossings.`
      );
    }

    return completedRuns;
  }

  if (extrasType === EXTRAS_TYPES.WIDE) {
    const additionalRuns = extras - 1;
    // A wide boundary (1 penalty + 4) yields 0 completed running runs.
    return additionalRuns === 4 ? 0 : additionalRuns;
  }

  if (extrasType === EXTRAS_TYPES.NO_BALL) {
    // The 1-run no-ball penalty never rotates strike; only completed batter runs do.
    return batterRuns === 4 || batterRuns === 6 ? 0 : batterRuns;
  }

  if (extrasType === EXTRAS_TYPES.BYE || extrasType === EXTRAS_TYPES.LEG_BYE) {
    return extras === 4 ? 0 : extras;
  }

  return batterRuns === 4 || batterRuns === 6 ? 0 : batterRuns;
}

export function rotateStrike(innings) {
  const previousStrikerId = innings.strikerId;
  innings.strikerId = innings.nonStrikerId;
  innings.nonStrikerId = previousStrikerId;
}

export function validateIncomingBatter(innings, incomingBatterId, dismissedPlayerId) {
  if (typeof incomingBatterId !== "string" || incomingBatterId.trim() === "") {
    throw new Error("incomingBatterId must be a non-empty string.");
  }

  const normalizedId = incomingBatterId.trim();
  const batterStats = innings.battingStats[normalizedId];

  if (!batterStats) {
    throw new Error(`Incoming batter "${normalizedId}" is not in innings battingStats.`);
  }

  if (normalizedId === dismissedPlayerId) {
    throw new Error(`Dismissed batter "${normalizedId}" cannot replace themselves.`);
  }

  if (normalizedId === innings.strikerId || normalizedId === innings.nonStrikerId) {
    throw new Error(`Incoming batter "${normalizedId}" is already at the crease.`);
  }

  if (batterStats.isOut) {
    throw new Error(`Incoming batter "${normalizedId}" has already been dismissed.`);
  }

  return normalizedId;
}

export function replaceDismissedBatter(innings, dismissedPlayerId, incomingBatterId) {
  if (innings.strikerId === dismissedPlayerId) {
    innings.strikerId = incomingBatterId;
  } else if (innings.nonStrikerId === dismissedPlayerId) {
    innings.nonStrikerId = incomingBatterId;
  } else {
    throw new Error(`Dismissed player "${dismissedPlayerId}" is not currently at the crease.`);
  }
}

export function applyOverProgression(innings, config, isLegal) {
  if (!isLegal) {
    return false;
  }

  innings.currentOverLegalBalls += 1;

  if (innings.currentOverLegalBalls < config.ballsPerOver) {
    return false;
  }

  innings.currentOver += 1;
  innings.currentOverLegalBalls = 0;
  innings.previousBowlerId = innings.currentBowlerId;
  innings.currentBowlerId = null;
  innings.needsNextBowler = true;
  rotateStrike(innings);

  return true;
}

export function selectNextBowler(match, bowlerId) {
  if (!match || !match.config || !match.state || !Array.isArray(match.state.innings)) {
    throw new Error("match must be a valid match object created by createMatchState.");
  }

  const { state } = match;

  if (state.status === MATCH_STATUS.COMPLETED || state.status === MATCH_STATUS.ABANDONED) {
    throw new Error(`Cannot select bowler when match status is "${state.status}".`);
  }

  const innings = state.innings.find(
    (entry) => entry.inningsNumber === state.currentInningsNumber
  );

  if (!innings) {
    throw new Error(`Current innings #${state.currentInningsNumber} was not found.`);
  }

  if (innings.status === INNINGS_STATUS.COMPLETED) {
    throw new Error(`Cannot select bowler when innings #${innings.inningsNumber} is completed.`);
  }

  if (!innings.needsNextBowler) {
    throw new Error("Cannot change bowler before the current over is complete.");
  }

  if (typeof bowlerId !== "string" || bowlerId.trim() === "") {
    throw new Error("bowlerId must be a non-empty string.");
  }

  const normalizedBowlerId = bowlerId.trim();

  if (!innings.bowlingStats[normalizedBowlerId]) {
    throw new Error(`Bowler "${normalizedBowlerId}" is not in innings bowlingStats.`);
  }

  if (normalizedBowlerId === innings.previousBowlerId) {
    throw new Error(`Bowler "${normalizedBowlerId}" cannot bowl consecutive overs.`);
  }

  const nextMatch = {
    config: match.config,
    state: structuredClone(match.state),
  };

  const nextInnings = nextMatch.state.innings.find(
    (entry) => entry.inningsNumber === state.currentInningsNumber
  );

  nextInnings.currentBowlerId = normalizedBowlerId;
  nextInnings.needsNextBowler = false;

  return nextMatch;
}
