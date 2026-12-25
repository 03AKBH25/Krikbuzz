import {
  DISMISSAL_TYPES,
  EXTRAS_TYPES,
  INNINGS_STATUS,
  MATCH_STATUS,
  assertMatchInvariants,
} from "../engine/index.js";
import {
  DEFAULT_DISMISSAL_PROBABILITIES,
  DEFAULT_EXTRAS_PROBABILITIES,
  DEFAULT_OUTCOME_PROBABILITIES,
  OUTCOME_CATEGORIES,
  validateProbabilityMap,
} from "./outcomeConfig.js";

const OUTCOME_KEYS = Object.freeze(Object.values(OUTCOME_CATEGORIES));
const EXTRAS_KEYS = Object.freeze(Object.values(EXTRAS_TYPES));
const DISMISSAL_KEYS = Object.freeze(Object.values(DISMISSAL_TYPES));

const SCORING_RUNS_BY_CATEGORY = Object.freeze({
  [OUTCOME_CATEGORIES.DOT]: 0,
  [OUTCOME_CATEGORIES.ONE]: 1,
  [OUTCOME_CATEGORIES.TWO]: 2,
  [OUTCOME_CATEGORIES.THREE]: 3,
  [OUTCOME_CATEGORIES.FOUR]: 4,
  [OUTCOME_CATEGORIES.SIX]: 6,
});

function nextRandom(randomFn) {
  if (typeof randomFn !== "function") {
    throw new Error("random must be a function returning a number in [0, 1).");
  }

  const value = randomFn();

  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value >= 1) {
    throw new Error(
      `random() must return a finite number in [0, 1) (received ${value}).`
    );
  }

  return value;
}

function pickWeightedKey(probabilityMap, randomValue) {
  const target = randomValue * 100;
  let cumulative = 0;
  let lastPositiveKey = null;

  for (const [key, weight] of Object.entries(probabilityMap)) {
    if (weight <= 0) {
      continue;
    }

    lastPositiveKey = key;
    cumulative += weight;

    if (target < cumulative) {
      return key;
    }
  }

  if (lastPositiveKey === null) {
    throw new Error("Probability map has no positive weights.");
  }

  return lastPositiveKey;
}

function assertReadyForGeneration(match) {
  assertMatchInvariants(match);

  const { config, state } = match;

  if (state.status === MATCH_STATUS.COMPLETED || state.status === MATCH_STATUS.ABANDONED) {
    throw new Error(`Cannot generate delivery when match status is "${state.status}".`);
  }

  const innings = state.innings.find(
    (entry) => entry.inningsNumber === state.currentInningsNumber
  );

  if (!innings) {
    throw new Error(`Active innings #${state.currentInningsNumber} was not found.`);
  }

  if (innings.status === INNINGS_STATUS.COMPLETED) {
    throw new Error(
      `Cannot generate delivery when innings #${innings.inningsNumber} is completed.`
    );
  }

  if (innings.wickets >= config.maxWickets) {
    throw new Error("Cannot generate delivery when innings is all out.");
  }

  if (innings.needsNextBowler) {
    throw new Error("Cannot generate delivery while awaiting next bowler selection.");
  }

  if (!innings.strikerId || !innings.battingStats[innings.strikerId]) {
    throw new Error("Cannot generate delivery without a valid striker.");
  }

  if (!innings.nonStrikerId || !innings.battingStats[innings.nonStrikerId]) {
    throw new Error("Cannot generate delivery without a valid non-striker.");
  }

  if (
    innings.battingStats[innings.strikerId].isOut ||
    innings.battingStats[innings.nonStrikerId].isOut
  ) {
    throw new Error("Cannot generate delivery while a batter replacement is pending.");
  }

  if (!innings.currentBowlerId || !innings.bowlingStats[innings.currentBowlerId]) {
    throw new Error("Cannot generate delivery without a valid current bowler.");
  }

  return innings;
}

function getNextEligibleIncomingBatter(innings, config) {
  const isFinalWicket = innings.wickets + 1 >= config.maxWickets;

  if (isFinalWicket) {
    return null;
  }

  const eligibleBatterId = innings.battingOrder.find((playerId) => {
    if (playerId === innings.strikerId || playerId === innings.nonStrikerId) {
      return false;
    }

    const stats = innings.battingStats[playerId];
    return Boolean(stats) && !stats.isOut;
  });

  if (!eligibleBatterId) {
    throw new Error(
      "Not enough eligible batters remaining in roster to replace the dismissed batter."
    );
  }

  return eligibleBatterId;
}

export function selectOutcomeCategory({
  outcomeProbabilities = DEFAULT_OUTCOME_PROBABILITIES,
  random = Math.random,
} = {}) {
  const validated = validateProbabilityMap(
    outcomeProbabilities,
    OUTCOME_KEYS,
    "outcomeProbabilities"
  );
  return pickWeightedKey(validated, nextRandom(random));
}

export function buildScoringDeliveryInput(category) {
  if (!(category in SCORING_RUNS_BY_CATEGORY)) {
    throw new Error(`Unsupported scoring category "${category}".`);
  }

  return {
    batterRuns: SCORING_RUNS_BY_CATEGORY[category],
    extras: 0,
    extrasType: null,
    isWicket: false,
    dismissalType: null,
    dismissedPlayerId: null,
    incomingBatterId: null,
    battersCrossed: false,
  };
}

export function buildExtrasDeliveryInput({
  extrasProbabilities = DEFAULT_EXTRAS_PROBABILITIES,
  random = Math.random,
} = {}) {
  const validated = validateProbabilityMap(
    extrasProbabilities,
    EXTRAS_KEYS,
    "extrasProbabilities"
  );
  const extrasType = pickWeightedKey(validated, nextRandom(random));

  // Keep extras at 1 so generated NO_BALL inputs strictly respect the Stage 3C restriction.
  return {
    batterRuns: 0,
    extras: 1,
    extrasType,
    isWicket: false,
    dismissalType: null,
    dismissedPlayerId: null,
    incomingBatterId: null,
    battersCrossed: false,
  };
}

export function buildWicketDeliveryInput({
  match,
  innings,
  dismissalProbabilities = DEFAULT_DISMISSAL_PROBABILITIES,
  random = Math.random,
} = {}) {
  const validated = validateProbabilityMap(
    dismissalProbabilities,
    DISMISSAL_KEYS,
    "dismissalProbabilities"
  );
  const dismissalType = pickWeightedKey(validated, nextRandom(random));
  const incomingBatterId = getNextEligibleIncomingBatter(innings, match.config);

  let dismissedPlayerId = innings.strikerId;
  let battersCrossed = false;

  if (dismissalType === DISMISSAL_TYPES.RUN_OUT) {
    dismissedPlayerId =
      nextRandom(random) < 0.5 ? innings.strikerId : innings.nonStrikerId;
    battersCrossed = nextRandom(random) < 0.5;
  }

  return {
    batterRuns: 0,
    extras: 0,
    extrasType: null,
    isWicket: true,
    dismissalType,
    dismissedPlayerId,
    incomingBatterId,
    battersCrossed,
  };
}

export function generateDeliveryInput(match, options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new Error("options must be an object.");
  }

  const {
    random = Math.random,
    outcomeProbabilities = DEFAULT_OUTCOME_PROBABILITIES,
    extrasProbabilities = DEFAULT_EXTRAS_PROBABILITIES,
    dismissalProbabilities = DEFAULT_DISMISSAL_PROBABILITIES,
    seq = 1,
    timestamp = undefined,
  } = options;

  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error("seq must be a positive integer.");
  }

  if (timestamp !== undefined && (typeof timestamp !== "string" || timestamp.trim() === "")) {
    throw new Error("timestamp must be a non-empty string when provided.");
  }

  const innings = assertReadyForGeneration(match);

  const validatedOutcomes = validateProbabilityMap(
    outcomeProbabilities,
    OUTCOME_KEYS,
    "outcomeProbabilities"
  );
  const validatedExtras = validateProbabilityMap(
    extrasProbabilities,
    EXTRAS_KEYS,
    "extrasProbabilities"
  );
  const validatedDismissals = validateProbabilityMap(
    dismissalProbabilities,
    DISMISSAL_KEYS,
    "dismissalProbabilities"
  );

  const category = pickWeightedKey(validatedOutcomes, nextRandom(random));

  let payload;
  if (category === OUTCOME_CATEGORIES.EXTRAS) {
    payload = buildExtrasDeliveryInput({
      extrasProbabilities: validatedExtras,
      random,
    });
  } else if (category === OUTCOME_CATEGORIES.WICKET) {
    payload = buildWicketDeliveryInput({
      match,
      innings,
      dismissalProbabilities: validatedDismissals,
      random,
    });
  } else {
    payload = buildScoringDeliveryInput(category);
  }

  const deliveryInput = {
    ...payload,
    seq,
  };

  if (timestamp !== undefined) {
    deliveryInput.timestamp = timestamp;
  }

  return deliveryInput;
}
