import { SocketContractError, validateMatchIdInput } from "./matchSnapshotService.js";

export const DEFAULT_REPLAY_LIMIT = 100;
export const MAX_REPLAY_LIMIT = 200;

function parseInteger(value, name, { min = 0, max = 2147483647 } = {}) {
  const number = typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)
    ? Number(value)
    : value;
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new SocketContractError("INVALID_CURSOR", `${name} must be an integer between ${min} and ${max}.`);
  }
  return number;
}

export function validateReplayCursor(value) {
  return parseInteger(value, "since");
}

export function deliveryEnvelope(record, row) {
  return {
    matchId: record.logicalId ?? record.id,
    instanceId: record.id,
    generation: record.generation ?? 1,
    seq: row.seq,
    delivery: {
      seq: row.seq,
      inningsNumber: row.innings?.inningsNumber ?? null,
      overNumber: row.overNumber,
      ballNumber: row.ballNumber,
      batterId: row.batter,
      bowlerId: row.bowler,
      batterRuns: row.batterRuns,
      extras: row.extras,
      totalRuns: row.totalRuns,
      isLegal: row.isLegal,
      isWicket: row.isWicket,
      extrasType: row.extrasType ?? null,
      dismissalType: row.dismissalType ?? null,
      dismissedPlayerId: row.dismissedPlayerId ?? null,
      incomingBatterId: row.incomingBatterId ?? null,
      battersCrossed: row.battersCrossed ?? false,
      completedRuns: row.completedRuns,
      timestamp: row.occurredAt instanceof Date ? row.occurredAt.toISOString() : row.occurredAt ?? null,
    },
    // Older deliveries may predate per-delivery state storage.
    matchState: row.matchState ?? null,
    commentary: row.commentary?.status === "GENERATED" && row.commentary.text
      ? { text: row.commentary.text, updatedAt: row.commentary.updatedAt ?? null }
      : null,
  };
}

export function createDeliveryReplayService({ matchRepository }) {
  async function resolveMatch(requestedId) {
    const validation = validateMatchIdInput(requestedId);
    if (!validation.ok) {
      throw new SocketContractError(validation.error.code, validation.error.message);
    }
    const id = validation.matchId;
    let record;
    try {
      record = await matchRepository.getMatchSnapshot(id)
        ?? await matchRepository.findLatestMatchByLogicalId(id);
    } catch (error) {
      throw new SocketContractError("SNAPSHOT_UNAVAILABLE", "Unable to retrieve match snapshot.", { cause: error });
    }
    if (!record?.snapshot) {
      throw new SocketContractError("MATCH_NOT_FOUND", "Requested match is unavailable.");
    }
    return record;
  }

  async function getPage(matchId, { since = 0, limit = DEFAULT_REPLAY_LIMIT, through } = {}) {
    const after = parseInteger(since, "since");
    const size = parseInteger(limit, "limit", { min: 1, max: MAX_REPLAY_LIMIT });
    const requestedThrough = through === undefined ? undefined : parseInteger(through, "through");
    const record = await resolveMatch(matchId);
    const highWater = requestedThrough ?? record.snapshot.lastSeq;
    if (after > highWater || highWater > record.snapshot.lastSeq) {
      throw new SocketContractError("INVALID_CURSOR", "Cursor exceeds the persisted sequence.");
    }
    const rows = await matchRepository.getDeliveryPage(record.id, {
      after, through: highWater, limit: size,
    });
    let next = after;
    for (const row of rows) {
      if (row.seq !== next + 1) {
        throw new SocketContractError("SNAPSHOT_UNAVAILABLE", "Persisted delivery sequence is incomplete.");
      }
      next = row.seq;
    }
    if (next < highWater && rows.length < size) {
      throw new SocketContractError("SNAPSHOT_UNAVAILABLE", "Persisted delivery sequence is incomplete.");
    }
    return {
      matchId: record.logicalId ?? record.id,
      instanceId: record.id,
      generation: record.generation ?? 1,
      through: highWater,
      nextSince: next,
      hasMore: next < highWater,
      events: rows.map((row) => deliveryEnvelope(record, row)),
    };
  }

  return { resolveMatch, getPage };
}
