import { EXTRAS_TYPES } from "./deliveryEvent.js";
import { INNINGS_STATUS } from "./inningsState.js";
import { MATCH_STATUS } from "./matchState.js";
import { calculateCompletedRuns, validateIncomingBatter } from "./overManager.js";

export const ALLOWED_BATTER_RUNS = Object.freeze([0, 1, 2, 3, 4, 6]);

export const DISMISSAL_TYPES = Object.freeze({
  BOWLED: "BOWLED",
  CAUGHT: "CAUGHT",
  LBW: "LBW",
  RUN_OUT: "RUN_OUT",
  STUMPED: "STUMPED",
});

export const BOWLER_CREDITED_DISMISSALS = Object.freeze([
  DISMISSAL_TYPES.BOWLED,
  DISMISSAL_TYPES.CAUGHT,
  DISMISSAL_TYPES.LBW,
  DISMISSAL_TYPES.STUMPED,
]);

const ALLOWED_BATTER_RUNS_SET = new Set(ALLOWED_BATTER_RUNS);
const VALID_EXTRAS_TYPES = new Set(Object.values(EXTRAS_TYPES));
const VALID_DISMISSAL_TYPES = new Set(Object.values(DISMISSAL_TYPES));

function validateMatchAndInnings(match) {
  if (!match || !match.config || !match.state || !Array.isArray(match.state.innings)) {
    throw new Error("match must be a valid match object created by createMatchState.");
  }

  const { config, state } = match;

  if (state.status === MATCH_STATUS.COMPLETED || state.status === MATCH_STATUS.ABANDONED) {
    throw new Error(`Cannot process delivery when match status is "${state.status}".`);
  }

  const innings = state.innings.find(
    (entry) => entry.inningsNumber === state.currentInningsNumber
  );

  if (!innings) {
    throw new Error(`Current innings #${state.currentInningsNumber} was not found.`);
  }

  if (innings.status === INNINGS_STATUS.COMPLETED) {
    throw new Error(`Cannot process delivery when innings #${innings.inningsNumber} is completed.`);
  }

  if (innings.wickets >= config.maxWickets) {
    throw new Error(`Cannot process delivery after innings has reached maxWickets (${config.maxWickets}).`);
  }

  if (innings.needsNextBowler) {
    throw new Error("Over is complete. Select the next bowler before processing the next delivery.");
  }

  if (!innings.strikerId || !innings.battingStats[innings.strikerId]) {
    throw new Error("Current striker is missing from innings battingStats.");
  }

  if (innings.battingStats[innings.strikerId].isOut) {
    throw new Error(
      `Dismissed batter "${innings.strikerId}" must be replaced before processing the next delivery.`
    );
  }

  if (
    innings.nonStrikerId &&
    innings.battingStats[innings.nonStrikerId]?.isOut
  ) {
    throw new Error(
      `Dismissed batter "${innings.nonStrikerId}" must be replaced before processing the next delivery.`
    );
  }

  if (!innings.currentBowlerId || !innings.bowlingStats[innings.currentBowlerId]) {
    throw new Error("Current bowler is missing from innings bowlingStats.");
  }

  return innings;
}

function validateExtrasAndRuns(batterRuns, extras, extrasType) {
  if (!Number.isInteger(batterRuns) || !ALLOWED_BATTER_RUNS_SET.has(batterRuns)) {
    throw new Error(`batterRuns must be one of ${ALLOWED_BATTER_RUNS.join(", ")}.`);
  }

  if (!Number.isInteger(extras) || extras < 0) {
    throw new Error("extras must be a non-negative integer.");
  }

  if (extrasType !== null && !VALID_EXTRAS_TYPES.has(extrasType)) {
    throw new Error(`Invalid extrasType "${extrasType}".`);
  }

  if (extrasType === null) {
    if (extras !== 0) {
      throw new Error("extras must be 0 when extrasType is null.");
    }
    return true;
  }

  if (extras < 1) {
    throw new Error(`extras must be at least 1 for "${extrasType}".`);
  }

  if (extrasType === EXTRAS_TYPES.WIDE) {
    if (batterRuns !== 0) {
      throw new Error("batterRuns must be 0 on a WIDE delivery.");
    }
    return false;
  }

  if (extrasType === EXTRAS_TYPES.NO_BALL) {
    if (extras !== 1) {
      throw new Error(
        `extras must be 1 for "NO_BALL" (received ${extras}); compound no-ball extras are not supported yet.`
      );
    }
    return false;
  }

  // BYE and LEG_BYE are legal deliveries with zero batter runs.
  if (batterRuns !== 0) {
    throw new Error(`batterRuns must be 0 on a "${extrasType}" delivery.`);
  }

  return true;
}

function validateWicket({
  innings,
  extrasType,
  batterRuns,
  isWicket,
  dismissalType,
  dismissedPlayerId,
}) {
  if (typeof isWicket !== "boolean") {
    throw new Error("isWicket must be a boolean.");
  }

  if (!isWicket) {
    if (dismissalType !== null) {
      throw new Error("dismissalType must be null when isWicket is false.");
    }
    if (dismissedPlayerId !== null) {
      throw new Error("dismissedPlayerId must be null when isWicket is false.");
    }
    return null;
  }

  if (dismissalType === null || !VALID_DISMISSAL_TYPES.has(dismissalType)) {
    throw new Error(`Invalid dismissalType "${dismissalType}".`);
  }

  if (extrasType === EXTRAS_TYPES.WIDE) {
    if (
      dismissalType !== DISMISSAL_TYPES.STUMPED &&
      dismissalType !== DISMISSAL_TYPES.RUN_OUT
    ) {
      throw new Error(`Dismissal "${dismissalType}" is not valid on a WIDE delivery.`);
    }
  } else if (extrasType === EXTRAS_TYPES.NO_BALL) {
    if (dismissalType !== DISMISSAL_TYPES.RUN_OUT) {
      throw new Error(`Dismissal "${dismissalType}" is not valid on a NO_BALL delivery.`);
    }
  } else if (extrasType === EXTRAS_TYPES.BYE || extrasType === EXTRAS_TYPES.LEG_BYE) {
    if (dismissalType !== DISMISSAL_TYPES.RUN_OUT) {
      throw new Error(`Dismissal "${dismissalType}" is not valid on a "${extrasType}" delivery.`);
    }
  }

  if (dismissalType !== DISMISSAL_TYPES.RUN_OUT && batterRuns !== 0) {
    throw new Error(`batterRuns must be 0 for dismissal "${dismissalType}".`);
  }

  const resolvedDismissedId = dismissedPlayerId ?? innings.strikerId;

  if (dismissalType === DISMISSAL_TYPES.RUN_OUT) {
    if (
      resolvedDismissedId !== innings.strikerId &&
      resolvedDismissedId !== innings.nonStrikerId
    ) {
      throw new Error("RUN_OUT dismissedPlayerId must be either the striker or non-striker.");
    }
  } else if (resolvedDismissedId !== innings.strikerId) {
    throw new Error(`Only the striker can be dismissed via "${dismissalType}".`);
  }

  const targetStats = innings.battingStats[resolvedDismissedId];
  if (!targetStats) {
    throw new Error(`Dismissed player "${resolvedDismissedId}" is not in innings battingStats.`);
  }

  if (targetStats.isOut) {
    throw new Error(`Player "${resolvedDismissedId}" is already dismissed.`);
  }

  return resolvedDismissedId;
}

export function validateDelivery(match, deliveryInput = {}) {
  if (
    deliveryInput === null ||
    typeof deliveryInput !== "object" ||
    Array.isArray(deliveryInput)
  ) {
    throw new Error("deliveryInput must be an object.");
  }

  const innings = validateMatchAndInnings(match);
  const { config, state } = match;

  const {
    batterRuns = 0,
    extras = 0,
    extrasType = null,
    isWicket = false,
    dismissalType = null,
    dismissedPlayerId = null,
    incomingBatterId = null,
    battersCrossed = false,
    completedRuns = undefined,
    seq = 1,
    timestamp = new Date().toISOString(),
  } = deliveryInput;

  if (typeof battersCrossed !== "boolean") {
    throw new Error("battersCrossed must be a boolean.");
  }

  const isLegal = validateExtrasAndRuns(batterRuns, extras, extrasType);

  if (deliveryInput.isLegal !== undefined && deliveryInput.isLegal !== isLegal) {
    throw new Error(
      `isLegal (${deliveryInput.isLegal}) conflicts with extrasType "${extrasType}" (expected ${isLegal}).`
    );
  }

  const resolvedDismissedId = validateWicket({
    innings,
    extrasType,
    batterRuns,
    isWicket,
    dismissalType,
    dismissedPlayerId,
  });

  if (battersCrossed && (!isWicket || dismissalType !== DISMISSAL_TYPES.RUN_OUT)) {
    throw new Error('battersCrossed can only be true when dismissalType is "RUN_OUT".');
  }

  if (!isWicket && incomingBatterId !== null) {
    throw new Error("incomingBatterId can only be provided when isWicket is true.");
  }

  const resolvedIncomingBatterId =
    isWicket && incomingBatterId !== null
      ? (() => {
          if (innings.wickets + 1 >= config.maxWickets) {
            throw new Error("incomingBatterId cannot be provided on the final wicket.");
          }
          return validateIncomingBatter(innings, incomingBatterId, resolvedDismissedId);
        })()
      : null;

  const resolvedCompletedRuns = calculateCompletedRuns({
    batterRuns,
    extras,
    extrasType,
    completedRuns,
  });

  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error("seq must be a positive integer.");
  }

  const overNumber = Math.floor(innings.legalBalls / config.ballsPerOver);
  const ballNumber = (innings.legalBalls % config.ballsPerOver) + 1;

  return {
    matchId: state.matchId,
    inningsNumber: innings.inningsNumber,
    seq,
    overNumber,
    ballNumber,
    batterId: innings.strikerId,
    bowlerId: innings.currentBowlerId,
    batterRuns,
    extras,
    completedRuns: resolvedCompletedRuns,
    battersCrossed,
    isLegal,
    extrasType,
    isWicket,
    dismissalType,
    dismissedPlayerId: resolvedDismissedId,
    incomingBatterId: resolvedIncomingBatterId,
    timestamp,
  };
}
