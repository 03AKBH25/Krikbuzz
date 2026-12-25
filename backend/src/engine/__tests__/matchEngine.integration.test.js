import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DISMISSAL_TYPES,
  EXTRAS_TYPES,
  INNINGS_END_REASON,
  INNINGS_STATUS,
  MATCH_OUTCOME,
  MATCH_STATUS,
  assertMatchInvariants,
  beginSecondInnings,
  chooseNextBowler,
  completeMatch,
  createMatch,
  getMatchSummary,
  recordDelivery,
  replaceDismissedPlayer,
} from "../index.js";

const BASE_TIMESTAMP = "2026-12-25T09:00:00.000Z";

function timestampFor(seq) {
  const seconds = String(seq).padStart(2, "0");
  return `2026-12-25T09:00:${seconds}.000Z`;
}

function buildMatch(configOverrides = {}) {
  return createMatch({
    matchId: "demo",
    config: {
      oversPerInnings: 2,
      ballsPerOver: 6,
      maxWickets: 3,
      ...configOverrides,
    },
    teamA: {
      id: "ind",
      name: "India",
      shortName: "IND",
      players: [
        { id: "ind-1", name: "Batter One", role: "BATTER" },
        { id: "ind-2", name: "Batter Two", role: "BATTER" },
        { id: "ind-3", name: "Batter Three", role: "BATTER" },
        { id: "ind-4", name: "Batter Four", role: "BATTER" },
      ],
    },
    teamB: {
      id: "aus",
      name: "Australia",
      shortName: "AUS",
      players: [
        { id: "aus-1", name: "Opener One", role: "BATTER" },
        { id: "aus-2", name: "Opener Two", role: "BATTER" },
        { id: "aus-3", name: "Batter Three", role: "BATTER" },
        { id: "aus-4", name: "Bowler Two", role: "BOWLER" },
      ],
    },
  });
}

function replaySequence(initialMatch, steps) {
  let match = initialMatch;
  const events = [];

  for (const step of steps) {
    if (step.type === "delivery") {
      const result = recordDelivery(match, step.input);
      match = result.match;
      events.push(result.event);
    } else if (step.type === "bowler") {
      match = chooseNextBowler(match, step.bowlerId);
    } else if (step.type === "replace") {
      match = replaceDismissedPlayer(match, step.batterId);
    } else if (step.type === "secondInnings") {
      match = beginSecondInnings(match);
    }
  }

  return { match, events };
}

describe("Stage 3E: Unified match engine integration, invariants, and determinism", () => {
  it("Scenario A: plays a complete normal match through both innings to a winner", () => {
    let match = buildMatch({ oversPerInnings: 1, maxWickets: 3 });

    const firstInningsRuns = [4, 1, 2, 0, 1, 2]; // total 10, target 11
    for (let i = 0; i < firstInningsRuns.length; i += 1) {
      const res = recordDelivery(match, {
        batterRuns: firstInningsRuns[i],
        seq: i + 1,
        timestamp: timestampFor(i + 1),
      });
      match = res.match;
      if (i === 5) {
        assert.equal(res.inningsCompleted, true);
        assert.equal(res.matchCompleted, false);
        assert.equal(res.inningsEndReason, INNINGS_END_REASON.OVERS_EXHAUSTED);
      }
    }

    let summary = getMatchSummary(match);
    assert.equal(summary.status, MATCH_STATUS.LIVE);
    assert.equal(summary.currentInnings.status, INNINGS_STATUS.COMPLETED);
    assert.equal(summary.currentInnings.score, 10);
    assert.equal(summary.result, null);

    match = beginSecondInnings(match);
    summary = getMatchSummary(match);
    assert.equal(summary.currentInningsNumber, 2);
    assert.equal(summary.currentInnings.target, 11);
    assert.equal(summary.currentInnings.battingTeamId, "aus");
    assert.equal(summary.currentInnings.bowlingTeamId, "ind");

    const chaseRuns = [1, 1, 2, 1, 1, 1]; // total 7 < 11 -> IND wins
    for (let i = 0; i < chaseRuns.length; i += 1) {
      const res = recordDelivery(match, {
        batterRuns: chaseRuns[i],
        seq: 7 + i,
        timestamp: timestampFor(7 + i),
      });
      match = res.match;
      if (i === 5) {
        assert.equal(res.inningsCompleted, true);
        assert.equal(res.matchCompleted, true);
      }
    }

    summary = getMatchSummary(match);
    assert.equal(summary.status, MATCH_STATUS.COMPLETED);
    assert.equal(summary.innings[0].score, 10);
    assert.equal(summary.innings[1].score, 7);
    assert.deepEqual(summary.result, {
      outcome: MATCH_OUTCOME.WIN,
      winnerTeamId: "ind",
      firstInningsScore: 10,
      secondInningsScore: 7,
      target: 11,
    });
    assert.ok(assertMatchInvariants(match));
  });

  it("Scenario B: ends an innings all-out, blocks further deliveries, and starts second innings", () => {
    let match = buildMatch({ oversPerInnings: 2, maxWickets: 2 });

    let res = recordDelivery(match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      incomingBatterId: "ind-3",
      seq: 1,
      timestamp: timestampFor(1),
    });
    match = res.match;
    assert.equal(res.inningsCompleted, false);

    res = recordDelivery(match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.LBW,
      seq: 2,
      timestamp: timestampFor(2),
    });
    match = res.match;
    assert.equal(res.inningsCompleted, true);
    assert.equal(res.inningsEndReason, INNINGS_END_REASON.ALL_OUT);

    assert.throws(
      () => recordDelivery(match, { batterRuns: 0, seq: 3, timestamp: timestampFor(3) }),
      /innings #1 is completed/
    );

    const secondInningsMatch = beginSecondInnings(match);
    const summary = getMatchSummary(secondInningsMatch);
    assert.equal(summary.currentInningsNumber, 2);
    assert.equal(summary.currentInnings.status, INNINGS_STATUS.LIVE);
    assert.equal(summary.currentInnings.target, 1);
    assert.equal(summary.innings[0].status, INNINGS_STATUS.COMPLETED);
  });

  it("Scenario C: manages over progression with wides, no-balls, and bowler restrictions", () => {
    let match = buildMatch({ oversPerInnings: 2, maxWickets: 3 });

    match = recordDelivery(match, {
      extrasType: EXTRAS_TYPES.WIDE,
      extras: 1,
      seq: 1,
      timestamp: timestampFor(1),
    }).match;
    match = recordDelivery(match, {
      extrasType: EXTRAS_TYPES.NO_BALL,
      extras: 1,
      batterRuns: 1,
      seq: 2,
      timestamp: timestampFor(2),
    }).match;

    assert.equal(getMatchSummary(match).currentInnings.legalBalls, 0);

    for (let i = 0; i < 6; i += 1) {
      match = recordDelivery(match, {
        batterRuns: 0,
        seq: 3 + i,
        timestamp: timestampFor(3 + i),
      }).match;
    }

    const afterOver1 = getMatchSummary(match);
    assert.equal(afterOver1.currentInnings.legalBalls, 6);
    assert.equal(afterOver1.currentInnings.currentOver, 1);
    assert.equal(afterOver1.currentInnings.currentOverLegalBalls, 0);
    assert.equal(afterOver1.currentInnings.needsNextBowler, true);

    assert.throws(
      () => recordDelivery(match, { batterRuns: 0, seq: 9, timestamp: timestampFor(9) }),
      /Select the next bowler/
    );
    assert.throws(
      () => chooseNextBowler(match, "aus-1"),
      /cannot bowl consecutive overs/
    );

    match = chooseNextBowler(match, "aus-2");
    assert.equal(getMatchSummary(match).currentInnings.currentBowlerId, "aus-2");
    assert.equal(getMatchSummary(match).currentInnings.needsNextBowler, false);
  });

  it("Scenario D: handles striker dismissal, deferred replacement, non-striker run-out, and replacement", () => {
    let match = buildMatch({ oversPerInnings: 2, maxWickets: 3 });

    // Dismiss striker without inline replacement.
    const w1 = recordDelivery(match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.CAUGHT,
      seq: 1,
      timestamp: timestampFor(1),
    });
    assert.equal(w1.dismissedPlayerId, "ind-1");
    match = w1.match;

    assert.throws(
      () => recordDelivery(match, { batterRuns: 0, seq: 2, timestamp: timestampFor(2) }),
      /must be replaced/
    );

    match = replaceDismissedPlayer(match, "ind-3");
    assert.equal(getMatchSummary(match).currentInnings.strikerId, "ind-3");
    assert.equal(getMatchSummary(match).currentInnings.nonStrikerId, "ind-2");

    // Dismiss non-striker via run-out (no crossing).
    const w2 = recordDelivery(match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-2",
      seq: 2,
      timestamp: timestampFor(2),
    });
    assert.equal(w2.dismissedPlayerId, "ind-2");
    match = w2.match;

    match = replaceDismissedPlayer(match, "ind-4");
    assert.equal(getMatchSummary(match).currentInnings.strikerId, "ind-3");
    assert.equal(getMatchSummary(match).currentInnings.nonStrikerId, "ind-4");
  });

  it("Scenario E: handles run-out with crossing mid-over and on the final legal delivery of an over", () => {
    let match = buildMatch({ oversPerInnings: 2, maxWickets: 3 });

    // Mid-over run-out: 0 completed runs, crossed, striker ind-1 out -> ind-2 striker, ind-3 non-striker.
    const midOver = recordDelivery(match, {
      batterRuns: 0,
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-1",
      incomingBatterId: "ind-3",
      battersCrossed: true,
      seq: 1,
      timestamp: timestampFor(1),
    });
    match = midOver.match;
    assert.equal(midOver.dismissedPlayerId, "ind-1");
    assert.equal(getMatchSummary(match).currentInnings.strikerId, "ind-2");
    assert.equal(getMatchSummary(match).currentInnings.nonStrikerId, "ind-3");

    // Bowl balls 2..5 as dots.
    for (let i = 0; i < 4; i += 1) {
      match = recordDelivery(match, {
        batterRuns: 0,
        seq: 2 + i,
        timestamp: timestampFor(2 + i),
      }).match;
    }

    // Ball 6: ind-2 (striker) run out with 0 completed runs & crossed, ind-4 replaces at old non-striker end.
    // End-of-over swap places ind-4 on strike for Over 2, ind-3 at non-striker end.
    const ball6 = recordDelivery(match, {
      batterRuns: 0,
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-2",
      incomingBatterId: "ind-4",
      battersCrossed: true,
      seq: 6,
      timestamp: timestampFor(6),
    });
    assert.equal(ball6.overCompleted, true);
    assert.equal(ball6.dismissedPlayerId, "ind-2");
    assert.equal(getMatchSummary(ball6.match).currentInnings.strikerId, "ind-4");
    assert.equal(getMatchSummary(ball6.match).currentInnings.nonStrikerId, "ind-3");
  });

  it("Scenario F: ends match immediately when chasing team reaches target before final over", () => {
    let match = buildMatch({ oversPerInnings: 2, maxWickets: 3 });

    // First innings: 12 balls of 0/1 -> score 6, target 7.
    for (let i = 0; i < 6; i += 1) {
      match = recordDelivery(match, { batterRuns: 1, seq: i + 1, timestamp: timestampFor(i + 1) }).match;
    }
    match = chooseNextBowler(match, "aus-2");
    for (let i = 0; i < 6; i += 1) {
      match = recordDelivery(match, { batterRuns: 0, seq: 7 + i, timestamp: timestampFor(7 + i) }).match;
    }

    match = beginSecondInnings(match);
    match = recordDelivery(match, { batterRuns: 6, seq: 13, timestamp: timestampFor(13) }).match;
    const winning = recordDelivery(match, { batterRuns: 1, seq: 14, timestamp: timestampFor(14) });

    assert.equal(winning.matchCompleted, true);
    assert.equal(winning.inningsEndReason, INNINGS_END_REASON.TARGET_REACHED);
    assert.equal(getMatchSummary(winning.match).currentInnings.legalBalls, 2);
    assert.equal(getMatchSummary(winning.match).result.winnerTeamId, "aus");

    assert.throws(
      () => recordDelivery(winning.match, { batterRuns: 0, seq: 15, timestamp: timestampFor(15) }),
      /COMPLETED/
    );
  });

  it("Scenario G: completes match as a TIE with null winner when scores are equal", () => {
    let match = buildMatch({ oversPerInnings: 1, maxWickets: 3 });

    for (let i = 0; i < 6; i += 1) {
      match = recordDelivery(match, { batterRuns: 1, seq: i + 1, timestamp: timestampFor(i + 1) }).match;
    }
    match = beginSecondInnings(match);
    for (let i = 0; i < 6; i += 1) {
      match = recordDelivery(match, { batterRuns: 1, seq: 7 + i, timestamp: timestampFor(7 + i) }).match;
    }

    const summary = getMatchSummary(match);
    assert.equal(summary.status, MATCH_STATUS.COMPLETED);
    assert.deepEqual(summary.result, {
      outcome: MATCH_OUTCOME.TIE,
      winnerTeamId: null,
      firstInningsScore: 6,
      secondInningsScore: 6,
      target: 7,
    });
  });

  it("Scenario H: rejects invalid operations and leaves original state unchanged", () => {
    let match = buildMatch({ oversPerInnings: 1, maxWickets: 2 });

    // Complete match cleanly.
    for (let i = 0; i < 6; i += 1) {
      match = recordDelivery(match, { batterRuns: 1, seq: i + 1, timestamp: timestampFor(i + 1) }).match;
    }
    match = beginSecondInnings(match);
    const secondSnapshot = structuredClone(match.state);

    // Duplicate second innings rejected without mutating state.
    assert.throws(() => beginSecondInnings(match), /already been started/);
    assert.deepEqual(match.state, secondSnapshot);

    // Invalid bowler change mid-over rejected without mutating state.
    assert.throws(() => chooseNextBowler(match, "ind-2"), /before the current over is complete/);
    assert.deepEqual(match.state, secondSnapshot);

    // Invalid batter replacement when no one is out rejected without mutating state.
    assert.throws(() => replaceDismissedPlayer(match, "aus-3"), /No dismissed batter/);
    assert.deepEqual(match.state, secondSnapshot);

    // Finish match.
    match = recordDelivery(match, { batterRuns: 6, seq: 7, timestamp: timestampFor(7) }).match;
    match = recordDelivery(match, { batterRuns: 1, seq: 8, timestamp: timestampFor(8) }).match;
    const finishedSnapshot = structuredClone(match.state);

    assert.throws(
      () => recordDelivery(match, { batterRuns: 0, seq: 9, timestamp: timestampFor(9) }),
      /COMPLETED/
    );
    assert.throws(() => beginSecondInnings(match), /COMPLETED/);
    assert.throws(() => completeMatch(match), /already completed/);
    assert.throws(() => chooseNextBowler(match, "ind-2"), /COMPLETED/);
    assert.throws(() => replaceDismissedPlayer(match, "aus-3"), /COMPLETED/);
    assert.deepEqual(match.state, finishedSnapshot);
  });

  it("enforces match-level and innings-level invariants on corrupted states", () => {
    const valid = buildMatch({ oversPerInnings: 1, maxWickets: 2 });

    // More than 2 innings
    const extraInnings = {
      config: valid.config,
      state: structuredClone(valid.state),
    };
    extraInnings.state.innings.push({ ...extraInnings.state.innings[0], inningsNumber: 3 });
    assert.throws(() => assertMatchInvariants(extraInnings), /between 1 and 2 innings/);

    // Legal balls exceeding innings limit
    const tooManyBalls = {
      config: valid.config,
      state: structuredClone(valid.state),
    };
    tooManyBalls.state.innings[0].legalBalls = 7;
    assert.throws(() => assertMatchInvariants(tooManyBalls), /legalBalls/);

    // Current-over legal balls exceeding ballsPerOver
    const tooManyOverBalls = {
      config: valid.config,
      state: structuredClone(valid.state),
    };
    tooManyOverBalls.state.innings[0].currentOverLegalBalls = 7;
    assert.throws(() => assertMatchInvariants(tooManyOverBalls), /currentOverLegalBalls/);

    // Wickets exceeding maxWickets
    const tooManyWickets = {
      config: valid.config,
      state: structuredClone(valid.state),
    };
    tooManyWickets.state.innings[0].wickets = 3;
    assert.throws(() => assertMatchInvariants(tooManyWickets), /wickets/);

    // Completed innings requiring next bowler
    const completedNeedsBowler = {
      config: valid.config,
      state: structuredClone(valid.state),
    };
    completedNeedsBowler.state.innings[0].status = INNINGS_STATUS.COMPLETED;
    completedNeedsBowler.state.innings[0].needsNextBowler = true;
    assert.throws(
      () => assertMatchInvariants(completedNeedsBowler),
      /must not require a next bowler/
    );

    // Same striker and non-striker
    const sameBatters = {
      config: valid.config,
      state: structuredClone(valid.state),
    };
    sameBatters.state.innings[0].nonStrikerId = sameBatters.state.innings[0].strikerId;
    assert.throws(() => assertMatchInvariants(sameBatters), /must be distinct/);

    // Second innings active before first innings completes
    const prematureSecond = {
      config: valid.config,
      state: structuredClone(valid.state),
    };
    prematureSecond.state.innings[1].status = INNINGS_STATUS.LIVE;
    prematureSecond.state.innings[1].target = 1;
    assert.throws(
      () => assertMatchInvariants(prematureSecond),
      /before the first innings is completed/
    );

    // Completed match flipped back to LIVE while retaining result
    const completed = replaySequence(buildMatch({ oversPerInnings: 1, maxWickets: 2 }), [
      ...Array.from({ length: 6 }, (_, i) => ({
        type: "delivery",
        input: { batterRuns: 1, seq: i + 1, timestamp: timestampFor(i + 1) },
      })),
      { type: "secondInnings" },
      { type: "delivery", input: { batterRuns: 6, seq: 7, timestamp: timestampFor(7) } },
      { type: "delivery", input: { batterRuns: 1, seq: 8, timestamp: timestampFor(8) } },
    ]).match;

    const revertedToLive = {
      config: completed.config,
      state: structuredClone(completed.state),
    };
    revertedToLive.state.status = MATCH_STATUS.LIVE;
    assert.throws(
      () => assertMatchInvariants(revertedToLive),
      /must not have a finalized result/
    );

    // Completed match with LIVE innings
    const completedWithLiveInnings = {
      config: completed.config,
      state: structuredClone(completed.state),
    };
    completedWithLiveInnings.state.innings[1].status = INNINGS_STATUS.LIVE;
    assert.throws(
      () => assertMatchInvariants(completedWithLiveInnings),
      /cannot have a LIVE innings/
    );

    // Delivery-readiness check catches dismissed batter left at crease
    const afterWicket = recordDelivery(valid, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      seq: 1,
      timestamp: BASE_TIMESTAMP,
    }).match;
    assert.throws(
      () => assertMatchInvariants(afterWicket, { requireReadyForDelivery: true }),
      /must be eligible and not dismissed/
    );
  });

  it("is deterministic and strictly immutable across identical replays", () => {
    const steps = [
      { type: "delivery", input: { batterRuns: 4, seq: 1, timestamp: timestampFor(1) } },
      {
        type: "delivery",
        input: { extrasType: EXTRAS_TYPES.WIDE, extras: 2, seq: 2, timestamp: timestampFor(2) },
      },
      {
        type: "delivery",
        input: {
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.BOWLED,
          seq: 3,
          timestamp: timestampFor(3),
        },
      },
      { type: "replace", batterId: "ind-3" },
      { type: "delivery", input: { batterRuns: 1, seq: 4, timestamp: timestampFor(4) } },
      { type: "delivery", input: { batterRuns: 2, seq: 5, timestamp: timestampFor(5) } },
      { type: "delivery", input: { batterRuns: 0, seq: 6, timestamp: timestampFor(6) } },
      { type: "delivery", input: { batterRuns: 6, seq: 7, timestamp: timestampFor(7) } },
      { type: "secondInnings" },
      { type: "delivery", input: { batterRuns: 4, seq: 8, timestamp: timestampFor(8) } },
    ];

    const initialA = buildMatch({ oversPerInnings: 1, maxWickets: 2 });
    const initialB = buildMatch({ oversPerInnings: 1, maxWickets: 2 });
    const initialSnapshot = structuredClone(initialA.state);

    const runA = replaySequence(initialA, steps);
    const runB = replaySequence(initialB, steps);

    assert.deepEqual(runA.match, runB.match);
    assert.deepEqual(runA.events, runB.events);
    assert.deepEqual(initialA.state, initialSnapshot);
  });
});
