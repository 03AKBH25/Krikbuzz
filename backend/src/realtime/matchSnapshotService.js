import { migrateSnapshot } from "../persistence/index.js";
import { SOCKET_ERROR_CODES } from "./socketEvents.js";

const MATCH_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export class SocketContractError extends Error {
  constructor(code, message, { cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "SocketContractError";
    this.code = code;
  }
}

export function validateMatchIdInput(payload) {
  const rawMatchId =
    typeof payload === "string"
      ? payload
      : payload && typeof payload === "object" && !Array.isArray(payload)
        ? payload.matchId
        : undefined;

  if (rawMatchId === undefined || rawMatchId === null) {
    return {
      ok: false,
      error: {
        code: SOCKET_ERROR_CODES.MISSING_MATCH_ID,
        message: "matchId is required.",
      },
    };
  }

  if (typeof rawMatchId !== "string") {
    return {
      ok: false,
      error: {
        code: SOCKET_ERROR_CODES.INVALID_MATCH_ID,
        message: "matchId must be a string.",
      },
    };
  }

  const trimmed = rawMatchId.trim();
  if (trimmed === "") {
    return {
      ok: false,
      error: {
        code: SOCKET_ERROR_CODES.MISSING_MATCH_ID,
        message: "matchId is required.",
      },
    };
  }

  if (!MATCH_ID_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: {
        code: SOCKET_ERROR_CODES.INVALID_MATCH_ID,
        message: "matchId contains invalid characters or exceeds 64 characters.",
      },
    };
  }

  return { ok: true, matchId: trimmed };
}

function findPlayer(team, playerId) {
  if (!team || !Array.isArray(team.players) || !playerId) {
    return null;
  }
  const player = team.players.find((p) => p.id === playerId);
  return player ? { id: player.id, name: player.name, role: player.role ?? null } : { id: playerId, name: playerId, role: null };
}

function findTeam(state, teamId) {
  if (state?.teams?.teamA?.id === teamId) {
    return state.teams.teamA;
  }
  if (state?.teams?.teamB?.id === teamId) {
    return state.teams.teamB;
  }
  return null;
}

function formatOvers(legalBalls, ballsPerOver = 6) {
  const completedOvers = Math.floor(legalBalls / ballsPerOver);
  const ballsInCurrentOver = legalBalls % ballsPerOver;
  return `${completedOvers}.${ballsInCurrentOver}`;
}

export function createMatchSnapshotService({ matchRepository }) {
  if (!matchRepository || typeof matchRepository.getMatchSnapshot !== "function") {
    throw new Error("matchRepository with getMatchSnapshot() is required.");
  }

  async function resolvePersistedMatch(requestedMatchId) {
    let record = await matchRepository.getMatchSnapshot(requestedMatchId);

    if (!record && typeof matchRepository.findLatestMatchByLogicalId === "function") {
      record = await matchRepository.findLatestMatchByLogicalId(requestedMatchId);
    }

    return record ?? null;
  }

  async function getInitialSnapshot(requestedMatchId) {
    let record;
    try {
      record = await resolvePersistedMatch(requestedMatchId);
    } catch (error) {
      throw new SocketContractError(
        SOCKET_ERROR_CODES.SNAPSHOT_UNAVAILABLE,
        "Unable to retrieve match snapshot.",
        { cause: error }
      );
    }

    if (!record) {
      throw new SocketContractError(
        SOCKET_ERROR_CODES.MATCH_NOT_FOUND,
        "Requested match does not exist."
      );
    }

    if (!record.snapshot || !record.snapshot.snapshot) {
      throw new SocketContractError(
        SOCKET_ERROR_CODES.SNAPSHOT_UNAVAILABLE,
        "Match snapshot is not available yet."
      );
    }

    let migrated;
    try {
      migrated = migrateSnapshot(
        record.snapshot.snapshot,
        record.snapshot.schemaVersion ?? 1
      );
    } catch (error) {
      throw new SocketContractError(
        SOCKET_ERROR_CODES.SNAPSHOT_UNAVAILABLE,
        "Persisted match snapshot is invalid.",
        { cause: error }
      );
    }

    const { config, state } = migrated.match;
    const currentInnings =
      state.innings.find(
        (entry) => entry.inningsNumber === state.currentInningsNumber
      ) ?? null;

    let latestDelivery = null;
    if (
      (record.snapshot.lastSeq ?? 0) > 0 &&
      typeof matchRepository.getLatestDelivery === "function"
    ) {
      try {
        const deliveryRow = await matchRepository.getLatestDelivery(record.id, record.snapshot.lastSeq);
        if (deliveryRow) {
          latestDelivery = {
            seq: deliveryRow.seq,
            overNumber: deliveryRow.overNumber,
            ballNumber: deliveryRow.ballNumber,
            batter: deliveryRow.batter,
            bowler: deliveryRow.bowler,
            batterRuns: deliveryRow.batterRuns,
            extras: deliveryRow.extras,
            totalRuns: deliveryRow.totalRuns,
            isLegal: deliveryRow.isLegal,
            isWicket: deliveryRow.isWicket,
            extrasType: deliveryRow.extrasType ?? null,
            dismissalType: deliveryRow.dismissalType ?? null,
            occurredAt: deliveryRow.occurredAt ?? null,
          };
        }
      } catch (error) {
        throw new SocketContractError(
          SOCKET_ERROR_CODES.SNAPSHOT_UNAVAILABLE,
          "Unable to retrieve latest delivery for match snapshot.",
          { cause: error }
        );
      }
    }

    const battingTeam = currentInnings
      ? findTeam(state, currentInnings.battingTeamId)
      : null;
    const bowlingTeam = currentInnings
      ? findTeam(state, currentInnings.bowlingTeamId)
      : null;

    const ballsPerOver = config.ballsPerOver ?? 6;

    return {
      matchId: requestedMatchId,
      instanceId: record.id,
      logicalId: record.logicalId ?? null,
      generation: record.generation ?? 1,
      status: state.status ?? record.status,
      format: config.format ?? record.format,
      currentInningsNumber: state.currentInningsNumber,
      result: state.result ?? null,
      lastSeq: record.snapshot.lastSeq ?? 0,
      version: record.snapshot.version ?? 0,
      teams: {
        teamA: {
          id: state.teams?.teamA?.id ?? null,
          name: state.teams?.teamA?.name ?? record.teamA,
          shortName: state.teams?.teamA?.shortName ?? null,
        },
        teamB: {
          id: state.teams?.teamB?.id ?? null,
          name: state.teams?.teamB?.name ?? record.teamB,
          shortName: state.teams?.teamB?.shortName ?? null,
        },
      },
      currentInnings: currentInnings
        ? {
            inningsNumber: currentInnings.inningsNumber,
            status: currentInnings.status,
            battingTeam: battingTeam
              ? { id: battingTeam.id, name: battingTeam.name, shortName: battingTeam.shortName ?? null }
              : { id: currentInnings.battingTeamId, name: currentInnings.battingTeamId, shortName: null },
            bowlingTeam: bowlingTeam
              ? { id: bowlingTeam.id, name: bowlingTeam.name, shortName: bowlingTeam.shortName ?? null }
              : { id: currentInnings.bowlingTeamId, name: currentInnings.bowlingTeamId, shortName: null },
            score: currentInnings.score,
            wickets: currentInnings.wickets,
            legalBalls: currentInnings.legalBalls,
            overs: formatOvers(currentInnings.legalBalls, ballsPerOver),
            currentOver: currentInnings.currentOver,
            currentOverLegalBalls: currentInnings.currentOverLegalBalls,
            target: currentInnings.target ?? null,
            striker: findPlayer(battingTeam, currentInnings.strikerId),
            nonStriker: findPlayer(battingTeam, currentInnings.nonStrikerId),
            currentBowler: findPlayer(bowlingTeam, currentInnings.currentBowlerId),
            extras: currentInnings.extras ? { ...currentInnings.extras } : null,
          }
        : null,
      latestDelivery,
      matchState: migrated.match,
    };
  }

  return {
    getInitialSnapshot,
  };
}
