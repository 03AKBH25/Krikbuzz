import { createMatchConfig } from "./matchConfig.js";
import { createTeam } from "./team.js";
import { createInningsState, INNINGS_STATUS } from "./inningsState.js";

export const MATCH_STATUS = Object.freeze({
  UPCOMING: "UPCOMING",
  LIVE: "LIVE",
  COMPLETED: "COMPLETED",
  ABANDONED: "ABANDONED",
});

const VALID_MATCH_STATUSES = new Set(Object.values(MATCH_STATUS));

export function createMatchState({
  matchId,
  teamA,
  teamB,
  config = {},
  status = MATCH_STATUS.UPCOMING,
  battingFirstTeamId = null,
} = {}) {
  if (typeof matchId !== "string" || matchId.trim() === "") {
    throw new Error("matchId must be a non-empty string.");
  }

  if (!VALID_MATCH_STATUSES.has(status)) {
    throw new Error(`Invalid match status "${status}".`);
  }

  const matchConfig = createMatchConfig(config);
  const normalizedTeamA = createTeam(teamA);
  const normalizedTeamB = createTeam(teamB);

  if (normalizedTeamA.id === normalizedTeamB.id) {
    throw new Error("teamA and teamB must have different ids.");
  }

  const teamAPlayerIds = new Set(normalizedTeamA.players.map((player) => player.id));
  for (const player of normalizedTeamB.players) {
    if (teamAPlayerIds.has(player.id)) {
      throw new Error(`Duplicate player id "${player.id}" across teams.`);
    }
  }

  const firstTeamId = battingFirstTeamId === null ? normalizedTeamA.id : battingFirstTeamId;
  if (firstTeamId !== normalizedTeamA.id && firstTeamId !== normalizedTeamB.id) {
    throw new Error("battingFirstTeamId must match either teamA.id or teamB.id.");
  }

  const firstBattingTeam =
    firstTeamId === normalizedTeamA.id ? normalizedTeamA : normalizedTeamB;
  const firstBowlingTeam =
    firstTeamId === normalizedTeamA.id ? normalizedTeamB : normalizedTeamA;

  const innings = [];
  for (let index = 0; index < matchConfig.inningsPerMatch; index += 1) {
    const battingTeam = index % 2 === 0 ? firstBattingTeam : firstBowlingTeam;
    const bowlingTeam = index % 2 === 0 ? firstBowlingTeam : firstBattingTeam;

    innings.push(
      createInningsState({
        inningsNumber: index + 1,
        battingTeam,
        bowlingTeam,
        status: INNINGS_STATUS.PENDING,
      })
    );
  }

  return {
    config: matchConfig,
    state: {
      matchId: matchId.trim(),
      status,
      teams: {
        teamA: normalizedTeamA,
        teamB: normalizedTeamB,
      },
      currentInningsNumber: 1,
      result: null,
      innings,
    },
  };
}
