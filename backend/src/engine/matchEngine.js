import { assertMatchInvariants } from "./invariants.js";
import { processDelivery } from "./deliveryProcessor.js";
import { replaceBatter, startSecondInnings } from "./matchLifecycle.js";
import { createMatchState } from "./matchState.js";
import { selectNextBowler } from "./overManager.js";

/**
 * Unified public-facing match engine operations.
 * Each operation delegates to the underlying module, enforces state invariants
 * at the boundary, and preserves immutability.
 */

export function createMatch(options) {
  const match = createMatchState(options);
  assertMatchInvariants(match);
  return match;
}

export function recordDelivery(match, deliveryInput) {
  assertMatchInvariants(match);
  const result = processDelivery(match, deliveryInput);
  assertMatchInvariants(result.match);
  return result;
}

export function chooseNextBowler(match, bowlerId) {
  assertMatchInvariants(match);
  const nextMatch = selectNextBowler(match, bowlerId);
  assertMatchInvariants(nextMatch);
  return nextMatch;
}

export function replaceDismissedPlayer(match, incomingBatterId) {
  assertMatchInvariants(match);
  const nextMatch = replaceBatter(match, incomingBatterId);
  assertMatchInvariants(nextMatch);
  return nextMatch;
}

export function beginSecondInnings(match) {
  assertMatchInvariants(match);
  const nextMatch = startSecondInnings(match);
  assertMatchInvariants(nextMatch);
  return nextMatch;
}

export function getMatchSummary(match) {
  assertMatchInvariants(match);

  const { config, state } = match;
  const currentInnings = state.innings.find(
    (entry) => entry.inningsNumber === state.currentInningsNumber
  );

  return Object.freeze({
    matchId: state.matchId,
    format: config.format,
    status: state.status,
    currentInningsNumber: state.currentInningsNumber,
    result: state.result === null ? null : Object.freeze({ ...state.result }),
    currentInnings: currentInnings
      ? Object.freeze({
          inningsNumber: currentInnings.inningsNumber,
          status: currentInnings.status,
          battingTeamId: currentInnings.battingTeamId,
          bowlingTeamId: currentInnings.bowlingTeamId,
          score: currentInnings.score,
          wickets: currentInnings.wickets,
          legalBalls: currentInnings.legalBalls,
          currentOver: currentInnings.currentOver,
          currentOverLegalBalls: currentInnings.currentOverLegalBalls,
          target: currentInnings.target,
          needsNextBowler: currentInnings.needsNextBowler,
          strikerId: currentInnings.strikerId,
          nonStrikerId: currentInnings.nonStrikerId,
          currentBowlerId: currentInnings.currentBowlerId,
        })
      : null,
    innings: Object.freeze(
      state.innings.map((entry) =>
        Object.freeze({
          inningsNumber: entry.inningsNumber,
          status: entry.status,
          battingTeamId: entry.battingTeamId,
          bowlingTeamId: entry.bowlingTeamId,
          score: entry.score,
          wickets: entry.wickets,
          legalBalls: entry.legalBalls,
          target: entry.target,
        })
      )
    ),
  });
}
