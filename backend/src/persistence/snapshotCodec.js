import { RecoveryError } from "./errors.js";

export const SNAPSHOT_SCHEMA_VERSION = 1;
export const SUPPORTED_SNAPSHOT_VERSIONS = Object.freeze([1]);

/**
 * Validates and (if needed) migrates a persisted snapshot payload to the
 * current SNAPSHOT_SCHEMA_VERSION. Unknown versions are rejected explicitly
 * rather than silently reinterpreted.
 */
export function migrateSnapshot(rawSnapshot, fromVersion, { migrators = {} } = {}) {
  if (!Number.isInteger(fromVersion) || fromVersion < 1) {
    throw new RecoveryError(
      `Invalid snapshot schemaVersion: ${String(fromVersion)}.`,
      { code: "UNSUPPORTED_SNAPSHOT_VERSION", context: { fromVersion } }
    );
  }

  if (
    rawSnapshot === null ||
    typeof rawSnapshot !== "object" ||
    Array.isArray(rawSnapshot)
  ) {
    throw new RecoveryError("Persisted snapshot payload must be a plain object.", {
      code: "CORRUPT_SNAPSHOT",
      context: { fromVersion },
    });
  }

  let version = fromVersion;
  let payload = JSON.parse(JSON.stringify(rawSnapshot));

  while (version !== SNAPSHOT_SCHEMA_VERSION) {
    const migrateFn = migrators[version];
    if (typeof migrateFn !== "function") {
      throw new RecoveryError(
        `Unsupported snapshot schemaVersion ${fromVersion} (current supported: ${SUPPORTED_SNAPSHOT_VERSIONS.join(", ")}).`,
        { code: "UNSUPPORTED_SNAPSHOT_VERSION", context: { fromVersion, stoppedAtVersion: version } }
      );
    }

    const migrated = migrateFn(payload);
    if (
      !migrated ||
      typeof migrated !== "object" ||
      !Number.isInteger(migrated.schemaVersion) ||
      migrated.schemaVersion <= version ||
      !migrated.snapshot ||
      typeof migrated.snapshot !== "object"
    ) {
      throw new RecoveryError(
        `Snapshot migrator for version ${version} returned an invalid result.`,
        { code: "SNAPSHOT_MIGRATION_FAILED", context: { fromVersion, failedAtVersion: version } }
      );
    }

    version = migrated.schemaVersion;
    payload = migrated.snapshot;
  }

  if (
    !payload.config ||
    typeof payload.config !== "object" ||
    !payload.state ||
    typeof payload.state !== "object" ||
    !Array.isArray(payload.state.innings)
  ) {
    throw new RecoveryError(
      "Persisted snapshot payload is missing required config or state.innings.",
      { code: "CORRUPT_SNAPSHOT", context: { schemaVersion: version } }
    );
  }

  return {
    schemaVersion: version,
    match: {
      config: Object.freeze(payload.config),
      state: payload.state,
    },
  };
}

function getTeamName(state, teamId) {
  if (state?.teams?.teamA?.id === teamId) {
    return state.teams.teamA.name;
  }
  if (state?.teams?.teamB?.id === teamId) {
    return state.teams.teamB.name;
  }
  return teamId;
}

export function serializeMatchSnapshot(match) {
  if (!match || !match.config || !match.state) {
    throw new Error("Valid match object with config and state is required for snapshotting.");
  }

  return JSON.parse(
    JSON.stringify({
      config: match.config,
      state: match.state,
    })
  );
}

export function extractMatchPersistenceFields(match) {
  const { config, state } = match;
  const result = state.result ?? null;

  return {
    teamA: state.teams.teamA.name,
    teamB: state.teams.teamB.name,
    status: state.status,
    format: config.format,
    resultOutcome: result?.outcome ?? null,
    winnerTeamId: result?.winnerTeamId ?? null,
  };
}

export function extractInningsPersistenceFields(match, innings) {
  return {
    inningsNumber: innings.inningsNumber,
    battingTeam: getTeamName(match.state, innings.battingTeamId),
    bowlingTeam: getTeamName(match.state, innings.bowlingTeamId),
    status: innings.status,
    score: innings.score,
    wickets: innings.wickets,
    legalBalls: innings.legalBalls,
    target: innings.target ?? null,
  };
}

export function extractDeliveryPersistenceFields({
  matchId,
  inningsId,
  deliveryResult,
  deliveryInput = {},
}) {
  const { event, dismissedPlayerId = null } = deliveryResult;

  const completedRuns =
    Number.isInteger(deliveryInput.completedRuns)
      ? deliveryInput.completedRuns
      : event.extrasType === "WIDE"
        ? Math.max(0, event.extras - 1)
        : event.extrasType === "BYE" || event.extrasType === "LEG_BYE"
          ? event.extras
          : event.batterRuns;

  const occurredAt = event.timestamp ? new Date(event.timestamp) : null;

  return {
    matchId,
    inningsId,
    seq: event.seq,
    overNumber: event.overNumber,
    ballNumber: event.ballNumber,
    batter: event.batterId,
    bowler: event.bowlerId,
    batterRuns: event.batterRuns,
    extras: event.extras,
    totalRuns: event.totalRuns,
    completedRuns,
    isLegal: event.isLegal,
    isWicket: event.isWicket,
    extrasType: event.extrasType ?? null,
    dismissalType: event.dismissalType ?? null,
    dismissedPlayerId: dismissedPlayerId ?? null,
    incomingBatterId: deliveryInput.incomingBatterId ?? null,
    battersCrossed: Boolean(deliveryInput.battersCrossed),
    occurredAt:
      occurredAt && !Number.isNaN(occurredAt.getTime()) ? occurredAt : null,
  };
}
