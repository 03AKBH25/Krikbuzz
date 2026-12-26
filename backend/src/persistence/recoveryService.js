import {
  INNINGS_STATUS,
  MATCH_STATUS,
  assertMatchInvariants,
} from "../engine/index.js";
import { RecoveryError } from "./errors.js";
import {
  extractInningsPersistenceFields,
  extractMatchPersistenceFields,
  migrateSnapshot,
} from "./snapshotCodec.js";

export const RECOVERY_OUTCOME = Object.freeze({
  NO_MATCH: "NO_MATCH",
  RECOVERED_ACTIVE: "RECOVERED_ACTIVE",
  RECOVERED_INNINGS_BREAK: "RECOVERED_INNINGS_BREAK",
  RECOVERED_COMPLETED: "RECOVERED_COMPLETED",
  UNRECOVERABLE_ABANDONED: "UNRECOVERABLE_ABANDONED",
});

export const RESUME_ACTION = Object.freeze({
  RESUME_FIRST_INNINGS: "RESUME_FIRST_INNINGS",
  RESUME_INNINGS_BREAK: "RESUME_INNINGS_BREAK",
  RESUME_SECOND_INNINGS: "RESUME_SECOND_INNINGS",
  NONE: "NONE",
});

function validateMatchRecordConsistency(record, match, sequenceSummary) {
  const snapshotRecord = record.snapshot;

  if (!snapshotRecord) {
    throw new RecoveryError(
      `Match "${record.id}" is missing its persisted runtime snapshot.`,
      { code: "MISSING_SNAPSHOT", context: { matchId: record.id } }
    );
  }

  if (snapshotRecord.matchId !== record.id) {
    throw new RecoveryError(
      `Snapshot matchId mismatch for "${record.id}" (snapshot has "${snapshotRecord.matchId}").`,
      {
        code: "MATCH_ID_MISMATCH",
        context: { matchId: record.id, snapshotMatchId: snapshotRecord.matchId },
      }
    );
  }

  if (!Number.isInteger(snapshotRecord.version) || snapshotRecord.version < 0) {
    throw new RecoveryError(
      `Invalid snapshot version (${String(snapshotRecord.version)}) for match "${record.id}".`,
      {
        code: "INVALID_SNAPSHOT_VERSION",
        context: { matchId: record.id, version: snapshotRecord.version },
      }
    );
  }

  if (!Number.isInteger(snapshotRecord.lastSeq) || snapshotRecord.lastSeq < 0) {
    throw new RecoveryError(
      `Invalid snapshot lastSeq (${String(snapshotRecord.lastSeq)}) for match "${record.id}".`,
      {
        code: "INVALID_SNAPSHOT_SEQUENCE",
        context: { matchId: record.id, lastSeq: snapshotRecord.lastSeq },
      }
    );
  }

  // Validate runtime invariants from the match engine.
  try {
    assertMatchInvariants(match);
  } catch (error) {
    throw new RecoveryError(
      `Recovered match "${record.id}" failed engine invariants: ${error.message}`,
      {
        code: "INVARIANT_VIOLATION",
        context: { matchId: record.id },
        cause: error,
      }
    );
  }

  // Verify Match row fields agree with the snapshot.
  const matchFields = extractMatchPersistenceFields(match);
  if (record.status !== matchFields.status) {
    throw new RecoveryError(
      `Match status mismatch for "${record.id}": DB="${record.status}", snapshot="${matchFields.status}".`,
      {
        code: "STATUS_MISMATCH",
        context: {
          matchId: record.id,
          dbStatus: record.status,
          snapshotStatus: matchFields.status,
        },
      }
    );
  }

  if (record.format !== matchFields.format) {
    throw new RecoveryError(
      `Match format mismatch for "${record.id}": DB="${record.format}", snapshot="${matchFields.format}".`,
      {
        code: "FORMAT_MISMATCH",
        context: {
          matchId: record.id,
          dbFormat: record.format,
          snapshotFormat: matchFields.format,
        },
      }
    );
  }

  if (
    (record.resultOutcome ?? null) !== matchFields.resultOutcome ||
    (record.winnerTeamId ?? null) !== matchFields.winnerTeamId
  ) {
    throw new RecoveryError(
      `Match result mismatch for "${record.id}" between DB record and snapshot.`,
      {
        code: "RESULT_MISMATCH",
        context: {
          matchId: record.id,
          dbResultOutcome: record.resultOutcome ?? null,
          snapshotResultOutcome: matchFields.resultOutcome,
          dbWinnerTeamId: record.winnerTeamId ?? null,
          snapshotWinnerTeamId: matchFields.winnerTeamId,
        },
      }
    );
  }

  // Verify persisted Innings rows agree with the snapshot.
  const dbInnings = Array.isArray(record.innings) ? record.innings : [];
  if (dbInnings.length !== match.state.innings.length) {
    throw new RecoveryError(
      `Innings count mismatch for "${record.id}": DB=${dbInnings.length}, snapshot=${match.state.innings.length}.`,
      {
        code: "INNINGS_MISMATCH",
        context: {
          matchId: record.id,
          dbCount: dbInnings.length,
          snapshotCount: match.state.innings.length,
        },
      }
    );
  }

  for (const snapInnings of match.state.innings) {
    const dbRow = dbInnings.find(
      (entry) => entry.inningsNumber === snapInnings.inningsNumber
    );
    if (!dbRow) {
      throw new RecoveryError(
        `Missing persisted innings #${snapInnings.inningsNumber} for match "${record.id}".`,
        {
          code: "INNINGS_MISMATCH",
          context: { matchId: record.id, inningsNumber: snapInnings.inningsNumber },
        }
      );
    }

    const expected = extractInningsPersistenceFields(match, snapInnings);
    if (
      dbRow.status !== expected.status ||
      dbRow.score !== expected.score ||
      dbRow.wickets !== expected.wickets ||
      dbRow.legalBalls !== expected.legalBalls ||
      (dbRow.target ?? null) !== expected.target
    ) {
      throw new RecoveryError(
        `Innings #${snapInnings.inningsNumber} state mismatch for match "${record.id}" between DB and snapshot.`,
        {
          code: "INNINGS_MISMATCH",
          context: {
            matchId: record.id,
            inningsNumber: snapInnings.inningsNumber,
            db: {
              status: dbRow.status,
              score: dbRow.score,
              wickets: dbRow.wickets,
              legalBalls: dbRow.legalBalls,
              target: dbRow.target ?? null,
            },
            snapshot: expected,
          },
        }
      );
    }
  }

  // Verify Delivery sequence aggregate agrees with snapshot.lastSeq.
  // Note: seq counts ALL deliveries (including wides/no-balls), not just legalBalls.
  const deliveryCount = sequenceSummary?.count ?? 0;
  const minSeq = sequenceSummary?.minSeq ?? null;
  const maxSeq = sequenceSummary?.maxSeq ?? 0;

  if (snapshotRecord.lastSeq !== maxSeq) {
    throw new RecoveryError(
      `Sequence mismatch for "${record.id}": snapshot.lastSeq=${snapshotRecord.lastSeq}, persisted maxSeq=${maxSeq}.`,
      {
        code: "SEQUENCE_MISMATCH",
        context: {
          matchId: record.id,
          snapshotLastSeq: snapshotRecord.lastSeq,
          persistedMaxSeq: maxSeq,
          deliveryCount,
        },
      }
    );
  }

  if (deliveryCount > 0 && (minSeq !== 1 || deliveryCount !== maxSeq)) {
    throw new RecoveryError(
      `Non-contiguous delivery sequence for "${record.id}": count=${deliveryCount}, minSeq=${minSeq}, maxSeq=${maxSeq}.`,
      {
        code: "SEQUENCE_ORDER_INVALID",
        context: { matchId: record.id, deliveryCount, minSeq, maxSeq },
      }
    );
  }
}

function classifyRecoveryOutcome(match) {
  const { state } = match;

  if (state.status === MATCH_STATUS.COMPLETED) {
    return {
      outcome: RECOVERY_OUTCOME.RECOVERED_COMPLETED,
      resumeAction: RESUME_ACTION.NONE,
    };
  }

  if (state.status === MATCH_STATUS.ABANDONED) {
    return {
      outcome: RECOVERY_OUTCOME.UNRECOVERABLE_ABANDONED,
      resumeAction: RESUME_ACTION.NONE,
    };
  }

  const currentInnings = state.innings.find(
    (entry) => entry.inningsNumber === state.currentInningsNumber
  );

  if (!currentInnings) {
    throw new RecoveryError(
      `Current innings #${state.currentInningsNumber} missing from snapshot.`,
      {
        code: "INNINGS_MISMATCH",
        context: { currentInningsNumber: state.currentInningsNumber },
      }
    );
  }

  if (
    currentInnings.inningsNumber === 1 &&
    currentInnings.status === INNINGS_STATUS.COMPLETED
  ) {
    return {
      outcome: RECOVERY_OUTCOME.RECOVERED_INNINGS_BREAK,
      resumeAction: RESUME_ACTION.RESUME_INNINGS_BREAK,
    };
  }

  if (currentInnings.inningsNumber === 2) {
    return {
      outcome: RECOVERY_OUTCOME.RECOVERED_ACTIVE,
      resumeAction: RESUME_ACTION.RESUME_SECOND_INNINGS,
    };
  }

  return {
    outcome: RECOVERY_OUTCOME.RECOVERED_ACTIVE,
    resumeAction: RESUME_ACTION.RESUME_FIRST_INNINGS,
  };
}

export function createRecoveryService(repository, options = {}) {
  if (
    !repository ||
    typeof repository.findLatestMatchByLogicalId !== "function" ||
    typeof repository.getDeliverySequenceSummary !== "function"
  ) {
    throw new Error(
      "repository must expose findLatestMatchByLogicalId() and getDeliverySequenceSummary()."
    );
  }

  const snapshotMigrators = options.snapshotMigrators ?? {};

  async function recoverMatch({ logicalId = "demo" } = {}) {
    if (typeof logicalId !== "string" || logicalId.trim() === "") {
      throw new RecoveryError("logicalId must be a non-empty string.", {
        code: "INVALID_LOGICAL_ID",
      });
    }

    const record = await repository.findLatestMatchByLogicalId(logicalId.trim());

    if (!record) {
      return {
        outcome: RECOVERY_OUTCOME.NO_MATCH,
        resumeAction: RESUME_ACTION.NONE,
        logicalId: logicalId.trim(),
        matchId: null,
        generation: 0,
        schemaVersion: null,
        version: 0,
        lastSeq: 0,
        nextSeq: 1,
        match: null,
      };
    }

    if (!record.snapshot) {
      throw new RecoveryError(
        `Match "${record.id}" is missing its persisted runtime snapshot.`,
        { code: "MISSING_SNAPSHOT", context: { matchId: record.id } }
      );
    }

    const { schemaVersion, match } = migrateSnapshot(
      record.snapshot.snapshot,
      record.snapshot.schemaVersion,
      { migrators: snapshotMigrators }
    );

    const sequenceSummary = await repository.getDeliverySequenceSummary(record.id);

    validateMatchRecordConsistency(record, match, sequenceSummary);

    const { outcome, resumeAction } = classifyRecoveryOutcome(match);
    const lastSeq = record.snapshot.lastSeq;

    return {
      outcome,
      resumeAction,
      logicalId: record.logicalId ?? logicalId.trim(),
      matchId: record.id,
      generation: record.generation,
      schemaVersion,
      version: record.snapshot.version,
      lastSeq,
      nextSeq: lastSeq + 1,
      match,
    };
  }

  return {
    recoverMatch,
  };
}
