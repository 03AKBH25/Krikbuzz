import { DISMISSAL_TYPES, EXTRAS_TYPES } from "../engine/index.js";

export const OUTCOME_CATEGORIES = Object.freeze({
  DOT: "DOT",
  ONE: "ONE",
  TWO: "TWO",
  THREE: "THREE",
  FOUR: "FOUR",
  SIX: "SIX",
  WICKET: "WICKET",
  EXTRAS: "EXTRAS",
});

// Initial demonstration probabilities (must sum to 100).
export const DEFAULT_OUTCOME_PROBABILITIES = Object.freeze({
  DOT: 30,
  ONE: 25,
  TWO: 10,
  THREE: 2,
  FOUR: 15,
  SIX: 8,
  WICKET: 7,
  EXTRAS: 3,
});

export const DEFAULT_EXTRAS_PROBABILITIES = Object.freeze({
  [EXTRAS_TYPES.WIDE]: 40,
  [EXTRAS_TYPES.NO_BALL]: 25,
  [EXTRAS_TYPES.BYE]: 15,
  [EXTRAS_TYPES.LEG_BYE]: 20,
});

export const DEFAULT_DISMISSAL_PROBABILITIES = Object.freeze({
  [DISMISSAL_TYPES.BOWLED]: 25,
  [DISMISSAL_TYPES.CAUGHT]: 40,
  [DISMISSAL_TYPES.LBW]: 15,
  [DISMISSAL_TYPES.RUN_OUT]: 12,
  [DISMISSAL_TYPES.STUMPED]: 8,
});

const PROBABILITY_SUM_TOLERANCE = 1e-9;

export function validateProbabilityMap(probabilities, allowedKeys, label = "probabilities") {
  if (
    probabilities === null ||
    typeof probabilities !== "object" ||
    Array.isArray(probabilities)
  ) {
    throw new Error(`${label} must be a plain object.`);
  }

  const allowedSet = new Set(allowedKeys);
  for (const key of Object.keys(probabilities)) {
    if (!allowedSet.has(key)) {
      throw new Error(`Unknown key "${key}" in ${label}.`);
    }
  }

  const normalized = {};
  let total = 0;

  for (const key of allowedKeys) {
    const value = probabilities[key] ?? 0;

    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`${label}.${key} must be a finite non-negative number.`);
    }

    normalized[key] = value;
    total += value;
  }

  if (Math.abs(total - 100) > PROBABILITY_SUM_TOLERANCE) {
    throw new Error(`${label} must sum to 100 (received ${total}).`);
  }

  return Object.freeze(normalized);
}
