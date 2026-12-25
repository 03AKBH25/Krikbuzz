import { EXTRAS_TYPES, createDeliveryEvent } from "./deliveryEvent.js";
import { BOWLER_CREDITED_DISMISSALS, validateDelivery } from "./deliveryRules.js";
import { INNINGS_STATUS } from "./inningsState.js";
import {
  determineMatchResult,
  getInningsCompletionReason,
} from "./matchLifecycle.js";
import { MATCH_STATUS } from "./matchState.js";
import {
  applyOverProgression,
  replaceDismissedBatter,
  rotateStrike,
} from "./overManager.js";

const BOWLER_CREDITED_SET = new Set(BOWLER_CREDITED_DISMISSALS);

function applyExtras(innings, extrasType, extras) {
  if (extrasType === null) {
    return;
  }

  innings.extras.total += extras;

  if (extrasType === EXTRAS_TYPES.WIDE) {
    innings.extras.wides += extras;
  } else if (extrasType === EXTRAS_TYPES.NO_BALL) {
    innings.extras.noBalls += extras;
  } else if (extrasType === EXTRAS_TYPES.BYE) {
    innings.extras.byes += extras;
  } else if (extrasType === EXTRAS_TYPES.LEG_BYE) {
    innings.extras.legByes += extras;
  }
}

function applyBattingStats(innings, delivery) {
  const batterStats = innings.battingStats[delivery.batterId];

  // Batters face legal deliveries and no-balls, but not wides.
  if (delivery.extrasType !== EXTRAS_TYPES.WIDE) {
    batterStats.ballsFaced += 1;
  }

  batterStats.runs += delivery.batterRuns;

  if (delivery.batterRuns === 4) {
    batterStats.fours += 1;
  } else if (delivery.batterRuns === 6) {
    batterStats.sixes += 1;
  }
}

function applyBowlingStats(innings, delivery) {
  const bowlerStats = innings.bowlingStats[delivery.bowlerId];

  if (delivery.isLegal) {
    bowlerStats.legalBalls += 1;
  }

  if (delivery.extrasType === EXTRAS_TYPES.WIDE) {
    bowlerStats.wides += delivery.extras;
    bowlerStats.runsConceded += delivery.extras;
  } else if (delivery.extrasType === EXTRAS_TYPES.NO_BALL) {
    bowlerStats.noBalls += delivery.extras;
    bowlerStats.runsConceded += delivery.batterRuns + delivery.extras;
  } else if (
    delivery.extrasType === EXTRAS_TYPES.BYE ||
    delivery.extrasType === EXTRAS_TYPES.LEG_BYE
  ) {
    // Byes and leg-byes are team extras and are not charged to the bowler.
    return;
  } else {
    bowlerStats.runsConceded += delivery.batterRuns;
  }
}

function applyWicket(innings, delivery) {
  if (!delivery.isWicket) {
    return;
  }

  innings.wickets += 1;

  const dismissedStats = innings.battingStats[delivery.dismissedPlayerId];
  dismissedStats.isOut = true;
  dismissedStats.dismissalType = delivery.dismissalType;

  if (BOWLER_CREDITED_SET.has(delivery.dismissalType)) {
    const bowlerStats = innings.bowlingStats[delivery.bowlerId];
    bowlerStats.wickets += 1;
  }
}

export function processDelivery(match, deliveryInput = {}) {
  // Validate strictly before cloning or mutating so invalid inputs cannot corrupt state.
  const validated = validateDelivery(match, deliveryInput);

  const event = createDeliveryEvent({
    matchId: validated.matchId,
    inningsNumber: validated.inningsNumber,
    seq: validated.seq,
    overNumber: validated.overNumber,
    ballNumber: validated.ballNumber,
    batterId: validated.batterId,
    bowlerId: validated.bowlerId,
    batterRuns: validated.batterRuns,
    extras: validated.extras,
    isLegal: validated.isLegal,
    isWicket: validated.isWicket,
    extrasType: validated.extrasType,
    dismissalType: validated.dismissalType,
    timestamp: validated.timestamp,
  });

  // Reuse immutable frozen config and clone only runtime state so caller state stays untouched.
  const nextMatch = {
    config: match.config,
    state: structuredClone(match.state),
  };
  const innings = nextMatch.state.innings.find(
    (entry) => entry.inningsNumber === validated.inningsNumber
  );

  if (nextMatch.state.status === MATCH_STATUS.UPCOMING) {
    nextMatch.state.status = MATCH_STATUS.LIVE;
  }

  if (innings.status === INNINGS_STATUS.PENDING) {
    innings.status = INNINGS_STATUS.LIVE;
  }

  innings.score += event.totalRuns;

  if (validated.isLegal) {
    innings.legalBalls += 1;
  }

  applyExtras(innings, validated.extrasType, validated.extras);
  applyBattingStats(innings, validated);
  applyBowlingStats(innings, validated);
  applyWicket(innings, validated);

  // Apply completed-run and run-out crossing rotation before placing an incoming
  // batter so the replacement enters at the exact end vacated by the dismissed batter.
  const rotationCount = validated.completedRuns + (validated.battersCrossed ? 1 : 0);
  if (rotationCount % 2 === 1) {
    rotateStrike(innings);
  }

  if (validated.isWicket && validated.incomingBatterId !== null) {
    replaceDismissedBatter(
      innings,
      validated.dismissedPlayerId,
      validated.incomingBatterId
    );
  }

  const overCompleted = applyOverProgression(innings, nextMatch.config, validated.isLegal);

  const inningsEndReason = getInningsCompletionReason(innings, nextMatch.config);
  const inningsCompleted = inningsEndReason !== null;
  let matchCompleted = false;

  if (inningsCompleted) {
    innings.status = INNINGS_STATUS.COMPLETED;
    innings.needsNextBowler = false;

    if (innings.inningsNumber === 2) {
      const firstInnings = nextMatch.state.innings.find(
        (entry) => entry.inningsNumber === 1
      );
      nextMatch.state.status = MATCH_STATUS.COMPLETED;
      nextMatch.state.result = determineMatchResult(firstInnings, innings);
      matchCompleted = true;
    }
  }

  return {
    match: nextMatch,
    event,
    overCompleted,
    dismissedPlayerId: validated.dismissedPlayerId,
    inningsCompleted,
    matchCompleted,
    inningsEndReason,
  };
}
