import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DISMISSAL_TYPES,
  EXTRAS_TYPES,
  INNINGS_END_REASON,
  INNINGS_STATUS,
  MATCH_OUTCOME,
  MATCH_STATUS,
  completeMatch,
  createMatchState,
  processDelivery,
  replaceBatter,
  selectNextBowler,
  startSecondInnings,
} from "../index.js";

function createTestMatch(configOverrides = {}) {
  return createMatchState({
    matchId: "stage-3d",
    status: MATCH_STATUS.LIVE,
    config: {
      oversPerInnings: 1,
      ballsPerOver: 6,
      maxWickets: 2,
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
      ],
    },
    teamB: {
      id: "aus",
      name: "Australia",
      shortName: "AUS",
      players: [
        { id: "aus-1", name: "Opener One", role: "BATTER" },
        { id: "aus-2", name: "Opener Two", role: "BATTER" },
        { id: "aus-3", name: "Finisher Three", role: "BATTER" },
      ],
    },
  });
}

function bowlFirstInningsOvers(match, runsPerBall) {
  let current = match;
  let lastResult = null;
  for (let i = 0; i < runsPerBall.length; i += 1) {
    lastResult = processDelivery(current, {
      batterRuns: runsPerBall[i],
      seq: i + 1,
    });
    current = lastResult.match;
  }
  return lastResult;
}

describe("Stage 3D: Innings transitions, match completion, and deferred replacement", () => {
  it("ends the first innings when configured overs are exhausted and ignores illegal deliveries for ball limit", () => {
    let match = createTestMatch({ oversPerInnings: 1, ballsPerOver: 6, maxWickets: 2 });

    // 1 wide + 1 no-ball must NOT count toward the 6 legal-ball limit.
    let res = processDelivery(match, { extrasType: EXTRAS_TYPES.WIDE, extras: 1, seq: 1 });
    assert.equal(res.inningsCompleted, false);
    res = processDelivery(res.match, { extrasType: EXTRAS_TYPES.NO_BALL, extras: 1, seq: 2 });
    assert.equal(res.inningsCompleted, false);
    match = res.match;

    // 5 legal balls still leave 1 legal ball remaining.
    for (let i = 0; i < 5; i += 1) {
      res = processDelivery(match, { batterRuns: 1, seq: 3 + i });
      assert.equal(res.inningsCompleted, false);
      match = res.match;
    }

    assert.equal(match.state.innings[0].legalBalls, 5);
    assert.equal(match.state.innings[0].status, INNINGS_STATUS.LIVE);

    // 6th legal ball finishes the configured innings and preserves score/state.
    res = processDelivery(match, { batterRuns: 4, seq: 8 });
    assert.equal(res.inningsCompleted, true);
    assert.equal(res.matchCompleted, false);
    assert.equal(res.inningsEndReason, INNINGS_END_REASON.OVERS_EXHAUSTED);

    const firstInnings = res.match.state.innings[0];
    assert.equal(firstInnings.status, INNINGS_STATUS.COMPLETED);
    assert.equal(firstInnings.score, 11); // 1w + 1nb + 5 + 4
    assert.equal(firstInnings.legalBalls, 6);
    assert.equal(firstInnings.currentOver, 1);
    assert.equal(firstInnings.needsNextBowler, false);
    assert.equal(res.match.state.status, MATCH_STATUS.LIVE);
    assert.equal(res.match.state.result, null);
  });

  it("does not end an innings after an over finishes when more overs remain", () => {
    let match = createTestMatch({ oversPerInnings: 2, ballsPerOver: 6, maxWickets: 2 });

    let res = bowlFirstInningsOvers(match, [0, 1, 0, 2, 0, 1]);
    assert.equal(res.overCompleted, true);
    assert.equal(res.inningsCompleted, false);
    assert.equal(res.inningsEndReason, null);
    assert.equal(res.match.state.innings[0].status, INNINGS_STATUS.LIVE);
    assert.equal(res.match.state.innings[0].needsNextBowler, true);

    const nextOver = selectNextBowler(res.match, "aus-2");
    assert.equal(nextOver.state.innings[0].currentBowlerId, "aus-2");
  });

  it("ends the first innings when maximum wickets are lost", () => {
    const initial = createTestMatch({ oversPerInnings: 2, maxWickets: 2 });

    const firstWicket = processDelivery(initial, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      incomingBatterId: "ind-3",
      seq: 1,
    });
    assert.equal(firstWicket.inningsCompleted, false);

    const secondWicket = processDelivery(firstWicket.match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.LBW,
      seq: 2,
    });

    assert.equal(secondWicket.inningsCompleted, true);
    assert.equal(secondWicket.matchCompleted, false);
    assert.equal(secondWicket.inningsEndReason, INNINGS_END_REASON.ALL_OUT);
    assert.equal(secondWicket.match.state.innings[0].status, INNINGS_STATUS.COMPLETED);
    assert.equal(secondWicket.match.state.innings[0].wickets, 2);
    assert.equal(secondWicket.match.state.innings[0].legalBalls, 2);
  });

  it("transitions immutably to the second innings with reversed teams, target, and clean state", () => {
    const initial = createTestMatch({ oversPerInnings: 1, maxWickets: 2 });
    const firstDone = bowlFirstInningsOvers(initial, [2, 1, 4, 0, 1, 2]);
    const preTransitionSnapshot = structuredClone(firstDone.match.state);

    const secondStarted = startSecondInnings(firstDone.match);

    // Original match object must remain completely untouched.
    assert.deepEqual(firstDone.match.state, preTransitionSnapshot);

    assert.equal(secondStarted.state.status, MATCH_STATUS.LIVE);
    assert.equal(secondStarted.state.currentInningsNumber, 2);
    assert.equal(secondStarted.state.innings.length, 2);

    const [firstInnings, secondInnings] = secondStarted.state.innings;
    assert.equal(firstInnings.status, INNINGS_STATUS.COMPLETED);
    assert.equal(firstInnings.score, 10);
    assert.equal(firstInnings.legalBalls, 6);

    assert.equal(secondInnings.inningsNumber, 2);
    assert.equal(secondInnings.status, INNINGS_STATUS.LIVE);
    assert.equal(secondInnings.battingTeamId, "aus");
    assert.equal(secondInnings.bowlingTeamId, "ind");
    assert.equal(secondInnings.target, 11);
    assert.equal(secondInnings.score, 0);
    assert.equal(secondInnings.wickets, 0);
    assert.equal(secondInnings.legalBalls, 0);
    assert.equal(secondInnings.currentOver, 0);
    assert.equal(secondInnings.currentOverLegalBalls, 0);
    assert.equal(secondInnings.previousBowlerId, null);
    assert.equal(secondInnings.needsNextBowler, false);
    assert.equal(secondInnings.strikerId, "aus-1");
    assert.equal(secondInnings.nonStrikerId, "aus-2");
    assert.equal(secondInnings.currentBowlerId, "ind-1");
    assert.equal(secondInnings.battingStats["aus-1"].runs, 0);
    assert.equal(secondInnings.bowlingStats["ind-1"].runsConceded, 0);
    assert.deepEqual(secondInnings.extras, {
      total: 0,
      wides: 0,
      noBalls: 0,
      byes: 0,
      legByes: 0,
    });
  });

  it("declares the chasing team winner immediately when target is reached before final legal ball", () => {
    const firstDone = bowlFirstInningsOvers(createTestMatch(), [1, 2, 0, 4, 0, 0]); // score 7, target 8
    let match = startSecondInnings(firstDone.match);

    const ball1 = processDelivery(match, { batterRuns: 4, seq: 7 });
    assert.equal(ball1.inningsCompleted, false);
    assert.equal(ball1.matchCompleted, false);

    // Wide pushes score to 5 (still short).
    const wide = processDelivery(ball1.match, {
      extrasType: EXTRAS_TYPES.WIDE,
      extras: 1,
      seq: 8,
    });
    assert.equal(wide.matchCompleted, false);

    // 4 runs reaches 9 >= target 8 on only the 2nd legal ball.
    const winningBall = processDelivery(wide.match, { batterRuns: 4, seq: 9 });
    assert.equal(winningBall.inningsCompleted, true);
    assert.equal(winningBall.matchCompleted, true);
    assert.equal(winningBall.inningsEndReason, INNINGS_END_REASON.TARGET_REACHED);
    assert.equal(winningBall.match.state.status, MATCH_STATUS.COMPLETED);
    assert.equal(winningBall.match.state.innings[1].legalBalls, 2);
    assert.deepEqual(winningBall.match.state.result, {
      outcome: MATCH_OUTCOME.WIN,
      winnerTeamId: "aus",
      firstInningsScore: 7,
      secondInningsScore: 9,
      target: 8,
    });
  });

  it("declares the chasing team winner when target is reached via an illegal delivery", () => {
    const firstDone = bowlFirstInningsOvers(createTestMatch(), [0, 0, 0, 0, 0, 1]); // score 1, target 2
    let match = startSecondInnings(firstDone.match);

    const winningWide = processDelivery(match, {
      extrasType: EXTRAS_TYPES.WIDE,
      extras: 2,
      seq: 7,
    });
    assert.equal(winningWide.matchCompleted, true);
    assert.equal(winningWide.inningsEndReason, INNINGS_END_REASON.TARGET_REACHED);
    assert.equal(winningWide.match.state.result.winnerTeamId, "aus");
    assert.equal(winningWide.match.state.innings[1].legalBalls, 0);
  });

  it("declares the first-innings team winner when the chase ends below target", () => {
    const firstDone = bowlFirstInningsOvers(createTestMatch(), [4, 2, 1, 0, 1, 2]); // score 10, target 11
    let match = startSecondInnings(firstDone.match);

    let last = null;
    for (let i = 0; i < 6; i += 1) {
      last = processDelivery(match, { batterRuns: 1, seq: 7 + i });
      match = last.match;
    }

    assert.equal(last.inningsCompleted, true);
    assert.equal(last.matchCompleted, true);
    assert.equal(last.inningsEndReason, INNINGS_END_REASON.OVERS_EXHAUSTED);
    assert.deepEqual(match.state.result, {
      outcome: MATCH_OUTCOME.WIN,
      winnerTeamId: "ind",
      firstInningsScore: 10,
      secondInningsScore: 6,
      target: 11,
    });
  });

  it("declares a tie when both innings finish with equal scores", () => {
    const firstDone = bowlFirstInningsOvers(createTestMatch(), [1, 1, 1, 1, 1, 1]); // score 6, target 7
    let match = startSecondInnings(firstDone.match);

    let last = null;
    for (let i = 0; i < 6; i += 1) {
      last = processDelivery(match, { batterRuns: 1, seq: 7 + i });
      match = last.match;
    }

    assert.equal(last.matchCompleted, true);
    assert.deepEqual(match.state.result, {
      outcome: MATCH_OUTCOME.TIE,
      winnerTeamId: null,
      firstInningsScore: 6,
      secondInningsScore: 6,
      target: 7,
    });
  });

  it("supports deferred batter replacement immutably and resumes deliveries after replacement", () => {
    const initial = createTestMatch({ oversPerInnings: 2, maxWickets: 2 });

    // Process wicket without incomingBatterId.
    const afterWicket = processDelivery(initial, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      seq: 1,
    });
    assert.equal(afterWicket.dismissedPlayerId, "ind-1");

    // Subsequent deliveries remain blocked until replacement happens.
    assert.throws(
      () => processDelivery(afterWicket.match, { batterRuns: 1, seq: 2 }),
      /Dismissed batter "ind-1" must be replaced/
    );

    // Invalid replacements are rejected without mutating state.
    assert.throws(
      () => replaceBatter(afterWicket.match, "ind-2"),
      /already at the crease/
    );
    assert.throws(
      () => replaceBatter(afterWicket.match, "ind-1"),
      /cannot replace themselves/
    );
    assert.throws(
      () => replaceBatter(afterWicket.match, "aus-1"),
      /not in innings battingStats/
    );

    // Valid deferred replacement creates a new immutable state.
    const replaced = replaceBatter(afterWicket.match, "ind-3");
    assert.equal(afterWicket.match.state.innings[0].strikerId, "ind-1");
    assert.equal(replaced.state.innings[0].strikerId, "ind-3");
    assert.equal(replaced.state.innings[0].nonStrikerId, "ind-2");

    // Deliveries resume cleanly after replacement.
    const resumed = processDelivery(replaced, { batterRuns: 4, seq: 2 });
    assert.equal(resumed.match.state.innings[0].battingStats["ind-3"].runs, 4);
    assert.equal(resumed.match.state.innings[0].score, 4);

    // Cannot replace an already-dismissed batter on a later wicket (3-wicket fixture).
    const threeWicketMatch = createTestMatch({ oversPerInnings: 2, maxWickets: 3 });
    const w1 = processDelivery(threeWicketMatch, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      seq: 1,
    }).match;
    const afterR1 = replaceBatter(w1, "ind-3");
    assert.throws(
      () => replaceBatter(afterR1, "ind-1"),
      /No dismissed batter requires replacement/
    );

    // Reject replacement when innings is all out.
    const allOut = processDelivery(replaced, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.CAUGHT,
      seq: 3,
    }).match;
    assert.throws(() => replaceBatter(allOut, "ind-1"), /completed|all out/);
  });

  it("handles deferred replacement after a non-striker run-out and after an end-of-over swap", () => {
    let match = createTestMatch({ oversPerInnings: 2, ballsPerOver: 6, maxWickets: 2 });
    for (let i = 0; i < 5; i += 1) {
      match = processDelivery(match, { batterRuns: 0, seq: i + 1 }).match;
    }

    // Ball 6: ind-1 dismissed with 0 runs and no crossing -> end-of-over swaps ind-1 to nonStrikerId.
    const endOfOverWicket = processDelivery(match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      seq: 6,
    });
    assert.equal(endOfOverWicket.overCompleted, true);
    assert.equal(endOfOverWicket.match.state.innings[0].nonStrikerId, "ind-1");
    assert.equal(endOfOverWicket.match.state.innings[0].strikerId, "ind-2");

    const replaced = replaceBatter(endOfOverWicket.match, "ind-3");
    assert.equal(replaced.state.innings[0].strikerId, "ind-2");
    assert.equal(replaced.state.innings[0].nonStrikerId, "ind-3");

    const ready = selectNextBowler(replaced, "aus-2");
    const ball7 = processDelivery(ready, { batterRuns: 2, seq: 7 });
    assert.equal(ball7.event.batterId, "ind-2");
    assert.equal(ball7.event.overNumber, 1);
    assert.equal(ball7.event.ballNumber, 1);
  });

  it("blocks invalid lifecycle operations and preserves completed match results", () => {
    const initial = createTestMatch({ oversPerInnings: 1, maxWickets: 2 });

    // Premature second innings before first innings completes.
    assert.throws(
      () => startSecondInnings(initial),
      /before the first innings is completed/
    );

    // Complete first innings.
    const firstDone = bowlFirstInningsOvers(initial, [1, 1, 1, 1, 1, 1]).match;

    // No deliveries after first innings completes.
    assert.throws(
      () => processDelivery(firstDone, { batterRuns: 1, seq: 7 }),
      /innings #1 is completed/
    );

    // Start second innings once.
    const secondLive = startSecondInnings(firstDone);

    // Duplicate second innings is rejected.
    assert.throws(
      () => startSecondInnings(secondLive),
      /already been started/
    );

    // Complete second innings (chasing team wins on ball 2 with two fours).
    const b1 = processDelivery(secondLive, { batterRuns: 4, seq: 7 }).match;
    const finished = processDelivery(b1, { batterRuns: 4, seq: 8 }).match;
    const resultSnapshot = structuredClone(finished.state.result);

    // No deliveries, second innings restart, or result changes after match completion.
    assert.throws(
      () => processDelivery(finished, { batterRuns: 1, seq: 9 }),
      /COMPLETED/
    );
    assert.throws(
      () => startSecondInnings(finished),
      /COMPLETED/
    );
    assert.throws(
      () => completeMatch(finished),
      /already completed/
    );
    assert.throws(
      () => selectNextBowler(finished, "ind-2"),
      /COMPLETED/
    );
    assert.throws(
      () => replaceBatter(finished, "aus-3"),
      /COMPLETED/
    );

    assert.deepEqual(finished.state.result, resultSnapshot);
    assert.ok(Object.isFrozen(finished.state.result));
  });
});
