export const EXTRAS_TYPES = Object.freeze({
  WIDE: "WIDE",
  NO_BALL: "NO_BALL",
  BYE: "BYE",
  LEG_BYE: "LEG_BYE",
});

const VALID_EXTRAS_TYPES = new Set(Object.values(EXTRAS_TYPES));

function assertNonEmptyString(value, fieldName) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }
}

function assertNonNegativeInteger(value, fieldName) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${fieldName} must be a non-negative integer.`);
  }
}

function assertPositiveInteger(value, fieldName) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${fieldName} must be a positive integer.`);
  }
}

export function createDeliveryEvent({
  matchId,
  inningsNumber,
  seq,
  overNumber,
  ballNumber,
  batterId,
  bowlerId,
  batterRuns = 0,
  extras = 0,
  isLegal = true,
  isWicket = false,
  extrasType = null,
  dismissalType = null,
  timestamp = new Date().toISOString(),
} = {}) {
  assertNonEmptyString(matchId, "delivery.matchId");
  assertPositiveInteger(inningsNumber, "delivery.inningsNumber");
  assertPositiveInteger(seq, "delivery.seq");
  assertNonNegativeInteger(overNumber, "delivery.overNumber");
  assertPositiveInteger(ballNumber, "delivery.ballNumber");
  assertNonEmptyString(batterId, "delivery.batterId");
  assertNonEmptyString(bowlerId, "delivery.bowlerId");
  assertNonNegativeInteger(batterRuns, "delivery.batterRuns");
  assertNonNegativeInteger(extras, "delivery.extras");

  if (typeof isLegal !== "boolean") {
    throw new Error("delivery.isLegal must be a boolean.");
  }

  if (typeof isWicket !== "boolean") {
    throw new Error("delivery.isWicket must be a boolean.");
  }

  if (extrasType !== null && !VALID_EXTRAS_TYPES.has(extrasType)) {
    throw new Error(`Invalid extrasType "${extrasType}".`);
  }

  if (dismissalType !== null && (typeof dismissalType !== "string" || dismissalType.trim() === "")) {
    throw new Error("delivery.dismissalType must be null or a non-empty string.");
  }

  assertNonEmptyString(timestamp, "delivery.timestamp");

  return {
    matchId: matchId.trim(),
    inningsNumber,
    seq,
    overNumber,
    ballNumber,
    batterId: batterId.trim(),
    bowlerId: bowlerId.trim(),
    batterRuns,
    extras,
    totalRuns: batterRuns + extras,
    isLegal,
    isWicket,
    extrasType,
    dismissalType: dismissalType === null ? null : dismissalType.trim(),
    timestamp: timestamp.trim(),
  };
}
