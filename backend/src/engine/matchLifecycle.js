import { createInningsState, INNINGS_STATUS } from "./inningsState.js";
import { MATCH_STATUS } from "./matchState.js";
import { replaceDismissedBatter, validateIncomingBatter } from "./overManager.js";

export const INNINGS_END_REASON = Object.freeze({
  OVERS_EXHAUSTED: "OVERS_EXHAUSTED",
  ALL_OUT: "ALL_OUT",
  TARGET_REACHED: "TARGET_REACHED",
});

export const MATCH_OUTCOME = Object.freeze({
  WIN: "WIN",
  TIE: "TIE",
});

function assertValidMatch(match) {
  if (!match || !match.config || !match.state || !Array.isArray(match.state.innings)) {
    throw new Error("match must be a valid match object created by createMatchState.");
  }
}

function getTeamById(state, teamId) {
  if (state.teams?.teamA?.id === teamId) {
    return state.teams.teamA;
  }
  if (state.teams?.teamB?.id === teamId) {
    return state.teams.teamB;
  }
  throw new Error(`Team "${teamId}" was not found in match state.`);
}

export function getInningsCompletionReason(innings, config) {
  const maxLegalBalls = config.oversPerInnings * config.ballsPerOver;

  if (
    innings.inningsNumber === 2 &&
    innings.target !== null &&
    innings.score >= innings.target
  ) {
    return INNINGS_END_REASON.TARGET_REACHED;
  }

  if (innings.wickets >= config.maxWickets) {
    return INNINGS_END_REASON.ALL_OUT;
  }

  if (innings.legalBalls >= maxLegalBalls) {
    return INNINGS_END_REASON.OVERS_EXHAUSTED;
  }

  return null;
}

export function determineMatchResult(firstInnings, secondInnings) {
  if (!firstInnings || !secondInnings) {
    throw new Error("Both innings are required to determine the match result.");
  }

  const firstInningsScore = firstInnings.score;
  const secondInningsScore = secondInnings.score;
  const target = secondInnings.target;

  if (
    (target !== null && secondInningsScore >= target) ||
    secondInningsScore > firstInningsScore
  ) {
    return Object.freeze({
      outcome: MATCH_OUTCOME.WIN,
      winnerTeamId: secondInnings.battingTeamId,
      firstInningsScore,
      secondInningsScore,
      target,
    });
  }

  if (firstInningsScore > secondInningsScore) {
    return Object.freeze({
      outcome: MATCH_OUTCOME.WIN,
      winnerTeamId: firstInnings.battingTeamId,
      firstInningsScore,
      secondInningsScore,
      target,
    });
  }

  return Object.freeze({
    outcome: MATCH_OUTCOME.TIE,
    winnerTeamId: null,
    firstInningsScore,
    secondInningsScore,
    target,
  });
}

export function startSecondInnings(match) {
  assertValidMatch(match);

  const { state } = match;

  if (state.status === MATCH_STATUS.COMPLETED || state.status === MATCH_STATUS.ABANDONED) {
    throw new Error(`Cannot start second innings when match status is "${state.status}".`);
  }

  if (state.currentInningsNumber !== 1) {
    throw new Error("Second innings has already been started.");
  }

  const firstInnings = state.innings.find((entry) => entry.inningsNumber === 1);
  if (!firstInnings) {
    throw new Error("First innings was not found.");
  }

  if (firstInnings.status !== INNINGS_STATUS.COMPLETED) {
    throw new Error("Cannot start second innings before the first innings is completed.");
  }

  const existingSecond = state.innings.find((entry) => entry.inningsNumber === 2);
  if (existingSecond && existingSecond.status !== INNINGS_STATUS.PENDING) {
    throw new Error("Second innings has already been started.");
  }

  const nextMatch = {
    config: match.config,
    state: structuredClone(match.state),
  };

  const nextFirstInnings = nextMatch.state.innings.find(
    (entry) => entry.inningsNumber === 1
  );

  // Reverse teams from the completed first innings using pure team identity records.
  const battingTeam = getTeamById(nextMatch.state, nextFirstInnings.bowlingTeamId);
  const bowlingTeam = getTeamById(nextMatch.state, nextFirstInnings.battingTeamId);

  const secondInnings = createInningsState({
    inningsNumber: 2,
    battingTeam,
    bowlingTeam,
    status: INNINGS_STATUS.LIVE,
    target: nextFirstInnings.score + 1,
  });

  const secondIndex = nextMatch.state.innings.findIndex(
    (entry) => entry.inningsNumber === 2
  );

  if (secondIndex === -1) {
    nextMatch.state.innings.push(secondInnings);
  } else {
    nextMatch.state.innings[secondIndex] = secondInnings;
  }

  nextMatch.state.currentInningsNumber = 2;
  nextMatch.state.status = MATCH_STATUS.LIVE;

  return nextMatch;
}

export function completeMatch(match) {
  assertValidMatch(match);

  const { state } = match;

  if (state.status === MATCH_STATUS.COMPLETED || state.result !== null) {
    throw new Error("Match is already completed; its result cannot be changed.");
  }

  if (state.status === MATCH_STATUS.ABANDONED) {
    throw new Error('Cannot complete a match with status "ABANDONED".');
  }

  const firstInnings = state.innings.find((entry) => entry.inningsNumber === 1);
  const secondInnings = state.innings.find((entry) => entry.inningsNumber === 2);

  if (!firstInnings || firstInnings.status !== INNINGS_STATUS.COMPLETED) {
    throw new Error("Cannot complete match before the first innings is completed.");
  }

  if (!secondInnings || secondInnings.status !== INNINGS_STATUS.COMPLETED) {
    throw new Error("Cannot complete match before the second innings is completed.");
  }

  const nextMatch = {
    config: match.config,
    state: structuredClone(match.state),
  };

  nextMatch.state.status = MATCH_STATUS.COMPLETED;
  nextMatch.state.result = determineMatchResult(firstInnings, secondInnings);

  return nextMatch;
}

export function replaceBatter(match, incomingBatterId) {
  assertValidMatch(match);

  const { config, state } = match;

  if (state.status === MATCH_STATUS.COMPLETED || state.status === MATCH_STATUS.ABANDONED) {
    throw new Error(`Cannot replace batter when match status is "${state.status}".`);
  }

  const innings = state.innings.find(
    (entry) => entry.inningsNumber === state.currentInningsNumber
  );

  if (!innings) {
    throw new Error(`Current innings #${state.currentInningsNumber} was not found.`);
  }

  if (innings.status === INNINGS_STATUS.COMPLETED) {
    throw new Error(`Cannot replace batter when innings #${innings.inningsNumber} is completed.`);
  }

  if (innings.wickets >= config.maxWickets) {
    throw new Error("Cannot replace batter when the innings is all out.");
  }

  let dismissedPlayerId = null;

  if (innings.strikerId && innings.battingStats[innings.strikerId]?.isOut) {
    dismissedPlayerId = innings.strikerId;
  } else if (
    innings.nonStrikerId &&
    innings.battingStats[innings.nonStrikerId]?.isOut
  ) {
    dismissedPlayerId = innings.nonStrikerId;
  }

  if (!dismissedPlayerId) {
    throw new Error("No dismissed batter requires replacement.");
  }

  const normalizedIncomingId = validateIncomingBatter(
    innings,
    incomingBatterId,
    dismissedPlayerId
  );

  const nextMatch = {
    config: match.config,
    state: structuredClone(match.state),
  };

  const nextInnings = nextMatch.state.innings.find(
    (entry) => entry.inningsNumber === state.currentInningsNumber
  );

  replaceDismissedBatter(nextInnings, dismissedPlayerId, normalizedIncomingId);

  return nextMatch;
}
