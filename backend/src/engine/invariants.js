import { INNINGS_STATUS } from "./inningsState.js";
import { MATCH_OUTCOME } from "./matchLifecycle.js";
import { MATCH_STATUS } from "./matchState.js";

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Match invariant violation: ${message}`);
  }
}

function assertInningsInvariants(innings, config, { requireReadyForDelivery }) {
  const maxLegalBalls = config.oversPerInnings * config.ballsPerOver;

  assert(
    Number.isInteger(innings.inningsNumber) && innings.inningsNumber >= 1,
    "inningsNumber must be a positive integer."
  );
  assert(
    Number.isInteger(innings.legalBalls) &&
      innings.legalBalls >= 0 &&
      innings.legalBalls <= maxLegalBalls,
    `Innings #${innings.inningsNumber} legalBalls (${innings.legalBalls}) exceeds limit (${maxLegalBalls}).`
  );
  assert(
    Number.isInteger(innings.currentOverLegalBalls) &&
      innings.currentOverLegalBalls >= 0 &&
      innings.currentOverLegalBalls <= config.ballsPerOver,
    `Innings #${innings.inningsNumber} currentOverLegalBalls (${innings.currentOverLegalBalls}) exceeds ballsPerOver (${config.ballsPerOver}).`
  );
  assert(
    Number.isInteger(innings.wickets) &&
      innings.wickets >= 0 &&
      innings.wickets <= config.maxWickets,
    `Innings #${innings.inningsNumber} wickets (${innings.wickets}) exceeds maxWickets (${config.maxWickets}).`
  );

  if (innings.status === INNINGS_STATUS.COMPLETED) {
    assert(
      innings.needsNextBowler === false,
      `Completed innings #${innings.inningsNumber} must not require a next bowler.`
    );
  }

  if (innings.strikerId !== null) {
    assert(
      Boolean(innings.battingStats?.[innings.strikerId]),
      `Innings #${innings.inningsNumber} striker "${innings.strikerId}" is missing from battingStats.`
    );
  }

  if (innings.nonStrikerId !== null) {
    assert(
      Boolean(innings.battingStats?.[innings.nonStrikerId]),
      `Innings #${innings.inningsNumber} non-striker "${innings.nonStrikerId}" is missing from battingStats.`
    );
  }

  if (innings.strikerId !== null && innings.nonStrikerId !== null) {
    assert(
      innings.strikerId !== innings.nonStrikerId,
      `Innings #${innings.inningsNumber} striker and non-striker must be distinct.`
    );
  }

  if (requireReadyForDelivery) {
    assert(
      innings.status !== INNINGS_STATUS.COMPLETED,
      `Innings #${innings.inningsNumber} is completed and cannot accept deliveries.`
    );
    assert(
      innings.needsNextBowler === false,
      `Innings #${innings.inningsNumber} is awaiting next bowler selection.`
    );
    assert(
      innings.currentBowlerId !== null &&
        Boolean(innings.bowlingStats?.[innings.currentBowlerId]),
      `Innings #${innings.inningsNumber} requires a valid current bowler.`
    );
    assert(
      innings.strikerId !== null &&
        !innings.battingStats[innings.strikerId].isOut,
      `Innings #${innings.inningsNumber} striker must be eligible and not dismissed.`
    );
    if (innings.nonStrikerId !== null) {
      assert(
        !innings.battingStats[innings.nonStrikerId].isOut,
        `Innings #${innings.inningsNumber} non-striker must be eligible and not dismissed.`
      );
    }
  }
}

export function assertMatchInvariants(match, { requireReadyForDelivery = false } = {}) {
  assert(
    Boolean(match && match.config && match.state && Array.isArray(match.state.innings)),
    "match must contain config and state with an innings array."
  );

  const { config, state } = match;
  const teamIds = new Set([state.teams?.teamA?.id, state.teams?.teamB?.id]);

  assert(
    state.innings.length >= 1 && state.innings.length <= 2,
    `Match must have between 1 and 2 innings (found ${state.innings.length}).`
  );

  const seenInningsNumbers = new Set();
  for (const innings of state.innings) {
    assert(
      !seenInningsNumbers.has(innings.inningsNumber),
      `Duplicate inningsNumber ${innings.inningsNumber}.`
    );
    seenInningsNumbers.add(innings.inningsNumber);
    assertInningsInvariants(innings, config, {
      requireReadyForDelivery:
        requireReadyForDelivery && innings.inningsNumber === state.currentInningsNumber,
    });
  }

  const firstInnings = state.innings.find((entry) => entry.inningsNumber === 1);
  const secondInnings = state.innings.find((entry) => entry.inningsNumber === 2);

  if (secondInnings) {
    if (firstInnings) {
      assert(
        secondInnings.battingTeamId === firstInnings.bowlingTeamId &&
          secondInnings.bowlingTeamId === firstInnings.battingTeamId,
        "Second innings teams must be reversed from first innings."
      );
    }

    const secondStarted = secondInnings.status !== INNINGS_STATUS.PENDING;
    if (secondStarted || state.currentInningsNumber === 2) {
      assert(
        firstInnings && firstInnings.status === INNINGS_STATUS.COMPLETED,
        "Second innings cannot be active before the first innings is completed."
      );
      assert(
        secondInnings.target === firstInnings.score + 1,
        `Second innings target (${secondInnings.target}) must equal first innings score + 1 (${firstInnings.score + 1}).`
      );
    } else if (secondInnings.target !== null && firstInnings) {
      assert(
        secondInnings.target === firstInnings.score + 1,
        `Second innings target (${secondInnings.target}) must equal first innings score + 1 (${firstInnings.score + 1}).`
      );
    }
  }

  if (state.status === MATCH_STATUS.COMPLETED) {
    const hasLiveInnings = state.innings.some(
      (entry) => entry.status === INNINGS_STATUS.LIVE
    );
    assert(!hasLiveInnings, "Completed match cannot have a LIVE innings.");

    assert(
      state.result !== null && typeof state.result === "object",
      "Completed match must have a finalized result."
    );
    assert(
      state.result.outcome === MATCH_OUTCOME.WIN ||
        state.result.outcome === MATCH_OUTCOME.TIE,
      `Invalid match result outcome "${state.result.outcome}".`
    );

    if (state.result.outcome === MATCH_OUTCOME.WIN) {
      assert(
        teamIds.has(state.result.winnerTeamId),
        `Winner team id "${state.result.winnerTeamId}" must belong to the match.`
      );
    } else {
      assert(
        state.result.winnerTeamId === null,
        "Tied match must have winnerTeamId set to null."
      );
    }

    if (firstInnings && secondInnings) {
      assert(
        state.result.firstInningsScore === firstInnings.score &&
          state.result.secondInningsScore === secondInnings.score &&
          state.result.target === secondInnings.target,
        "Completed match result scores/target must match innings state."
      );
    }
  } else {
    assert(
      state.result === null,
      `Match with status "${state.status}" must not have a finalized result.`
    );
  }

  return true;
}
