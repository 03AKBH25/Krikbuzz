export const FORMAT_PRESETS = Object.freeze({
  T20: Object.freeze({
    format: "T20",
    oversPerInnings: 20,
    maxWickets: 10,
    ballsPerOver: 6,
    inningsPerMatch: 2,
  }),
});

function assertPositiveInteger(value, fieldName) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${fieldName} must be a positive integer.`);
  }
}

export function createMatchConfig(overrides = {}) {
  if (overrides === null || typeof overrides !== "object" || Array.isArray(overrides)) {
    throw new Error("Match configuration overrides must be an object.");
  }

  const format = overrides.format ?? "T20";

  if (typeof format !== "string" || format.trim() === "") {
    throw new Error("format must be a non-empty string.");
  }

  const normalizedFormat = format.trim().toUpperCase();
  const preset = FORMAT_PRESETS[normalizedFormat] ?? {};

  const oversPerInnings = overrides.oversPerInnings ?? preset.oversPerInnings;
  const maxWickets = overrides.maxWickets ?? preset.maxWickets;
  const ballsPerOver = overrides.ballsPerOver ?? preset.ballsPerOver ?? 6;
  const inningsPerMatch = overrides.inningsPerMatch ?? preset.inningsPerMatch ?? 2;

  assertPositiveInteger(oversPerInnings, "oversPerInnings");
  assertPositiveInteger(maxWickets, "maxWickets");
  assertPositiveInteger(ballsPerOver, "ballsPerOver");
  assertPositiveInteger(inningsPerMatch, "inningsPerMatch");

  const config = {
    format: normalizedFormat,
    oversPerInnings,
    maxWickets,
    ballsPerOver,
    inningsPerMatch,
  };

  if (overrides.maxOversPerBowler !== undefined) {
    assertPositiveInteger(overrides.maxOversPerBowler, "maxOversPerBowler");
    config.maxOversPerBowler = overrides.maxOversPerBowler;
  }

  return Object.freeze(config);
}
