import { createBattingStats, createBowlingStats } from "./stats.js";

export const INNINGS_STATUS = Object.freeze({
  PENDING: "PENDING",
  LIVE: "LIVE",
  COMPLETED: "COMPLETED",
});

const VALID_INNINGS_STATUSES = new Set(Object.values(INNINGS_STATUS));

export function createInningsState({
  inningsNumber,
  battingTeam,
  bowlingTeam,
  status = INNINGS_STATUS.PENDING,
  target = null,
} = {}) {
  if (!Number.isInteger(inningsNumber) || inningsNumber < 1) {
    throw new Error("inningsNumber must be a positive integer.");
  }

  if (target !== null && (!Number.isInteger(target) || target < 1)) {
    throw new Error("target must be null or a positive integer.");
  }

  if (!battingTeam || typeof battingTeam.id !== "string" || !Array.isArray(battingTeam.players)) {
    throw new Error("battingTeam must be a valid team object.");
  }

  if (!bowlingTeam || typeof bowlingTeam.id !== "string" || !Array.isArray(bowlingTeam.players)) {
    throw new Error("bowlingTeam must be a valid team object.");
  }

  if (battingTeam.id === bowlingTeam.id) {
    throw new Error("battingTeam and bowlingTeam must be different teams.");
  }

  if (!VALID_INNINGS_STATUSES.has(status)) {
    throw new Error(`Invalid innings status "${status}".`);
  }

  const battingStats = {};
  for (const player of battingTeam.players) {
    battingStats[player.id] = createBattingStats();
  }

  const bowlingStats = {};
  for (const player of bowlingTeam.players) {
    bowlingStats[player.id] = createBowlingStats();
  }

  return {
    inningsNumber,
    battingTeamId: battingTeam.id,
    bowlingTeamId: bowlingTeam.id,
    status,
    target,
    score: 0,
    wickets: 0,
    legalBalls: 0,
    currentOver: 0,
    currentOverLegalBalls: 0,
    previousBowlerId: null,
    needsNextBowler: false,
    extras: {
      total: 0,
      wides: 0,
      noBalls: 0,
      byes: 0,
      legByes: 0,
    },
    battingOrder: battingTeam.players.map((player) => player.id),
    strikerId: battingTeam.players[0]?.id ?? null,
    nonStrikerId: battingTeam.players[1]?.id ?? null,
    currentBowlerId: bowlingTeam.players[0]?.id ?? null,
    battingStats,
    bowlingStats,
  };
}
