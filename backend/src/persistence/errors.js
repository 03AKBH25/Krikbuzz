export class PersistenceError extends Error {
  constructor(message, { code = "PERSISTENCE_ERROR", cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "PersistenceError";
    this.code = code;
  }
}

export class OptimisticConcurrencyError extends PersistenceError {
  constructor(matchId, expectedVersion) {
    super(
      `Optimistic concurrency conflict for match "${matchId}" at expected snapshot version ${expectedVersion}.`,
      { code: "OPTIMISTIC_CONCURRENCY_CONFLICT" }
    );
    this.name = "OptimisticConcurrencyError";
    this.matchId = matchId;
    this.expectedVersion = expectedVersion;
  }
}

export class RecoveryError extends PersistenceError {
  constructor(message, { code = "RECOVERY_ERROR", context = undefined, cause = undefined } = {}) {
    super(message, { code, cause });
    this.name = "RecoveryError";
    this.context = context ?? null;
  }
}

export function isUniqueConstraintError(error) {
  return error?.code === "P2002";
}
