import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DISMISSAL_TYPES,
  EXTRAS_TYPES,
  MATCH_STATUS,
  createMatchState,
  processDelivery,
  selectNextBowler,
} from "../index.js";

function createTestMatch(configOverrides = {}) {
  return createMatchState({
    matchId: "stage-3c",
    status: MATCH_STATUS.LIVE,
    config: configOverrides,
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
        { id: "aus-1", name: "Bowler One", role: "BOWLER" },
        { id: "aus-2", name: "Bowler Two", role: "BOWLER" },
      ],
    },
  });
}

describe("Stage 3C: Strike rotation, wicket replacement, and over management", () => {
  it("rotates strike on odd completed runs and not on even runs or boundaries", () => {
    let match = createTestMatch();

    // 1 run -> rotate
    match = processDelivery(match, { batterRuns: 1, seq: 1 }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-2");
    assert.equal(match.state.innings[0].nonStrikerId, "ind-1");

    // 2 runs -> stay
    match = processDelivery(match, { batterRuns: 2, seq: 2 }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-2");

    // 3 runs -> rotate
    match = processDelivery(match, { batterRuns: 3, seq: 3 }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-1");

    // 4 boundary -> stay
    match = processDelivery(match, { batterRuns: 4, seq: 4 }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-1");

    // 6 boundary -> stay
    match = processDelivery(match, { batterRuns: 6, seq: 5 }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-1");
  });

  it("handles wide and no-ball rotation by distinguishing penalty extras from completed runs", () => {
    let match = createTestMatch();

    // Plain wide (1 penalty extra) -> 0 completed runs, no rotation.
    match = processDelivery(match, {
      extrasType: EXTRAS_TYPES.WIDE,
      extras: 1,
      seq: 1,
    }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-1");

    // Wide + 1 additional run (total 2 extras) -> 1 completed run, rotate.
    match = processDelivery(match, {
      extrasType: EXTRAS_TYPES.WIDE,
      extras: 2,
      seq: 2,
    }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-2");

    // Wide + 4 boundary (total 5 extras) -> 0 completed runs, no rotation.
    match = processDelivery(match, {
      extrasType: EXTRAS_TYPES.WIDE,
      extras: 5,
      seq: 3,
    }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-2");

    // No-ball with 0 batter runs (1 penalty extra) -> no rotation.
    match = processDelivery(match, {
      extrasType: EXTRAS_TYPES.NO_BALL,
      extras: 1,
      batterRuns: 0,
      seq: 4,
    }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-2");

    // No-ball with 1 batter run -> rotate.
    match = processDelivery(match, {
      extrasType: EXTRAS_TYPES.NO_BALL,
      extras: 1,
      batterRuns: 1,
      seq: 5,
    }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-1");

    // No-ball with 4 batter runs -> boundary, no rotation.
    match = processDelivery(match, {
      extrasType: EXTRAS_TYPES.NO_BALL,
      extras: 1,
      batterRuns: 4,
      seq: 6,
    }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-1");
    assert.equal(match.state.innings[0].legalBalls, 0);
  });

  it("handles bye and leg-bye strike rotation accurately", () => {
    let match = createTestMatch();

    // 1 bye -> rotate
    match = processDelivery(match, {
      extrasType: EXTRAS_TYPES.BYE,
      extras: 1,
      seq: 1,
    }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-2");

    // 2 leg-byes -> stay
    match = processDelivery(match, {
      extrasType: EXTRAS_TYPES.LEG_BYE,
      extras: 2,
      seq: 2,
    }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-2");

    // 3 leg-byes -> rotate
    match = processDelivery(match, {
      extrasType: EXTRAS_TYPES.LEG_BYE,
      extras: 3,
      seq: 3,
    }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-1");

    // 4 bye boundary -> no rotation
    match = processDelivery(match, {
      extrasType: EXTRAS_TYPES.BYE,
      extras: 4,
      seq: 4,
    }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-1");
  });

  it("replaces dismissed striker or non-striker at the correct end and supports multiple wickets", () => {
    let match = createTestMatch();

    // Striker bowled -> ind-3 enters at striker end.
    match = processDelivery(match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      incomingBatterId: "ind-3",
      seq: 1,
    }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-3");
    assert.equal(match.state.innings[0].nonStrikerId, "ind-2");
    assert.equal(match.state.innings[0].battingStats["ind-1"].isOut, true);

    // Non-striker run out with 0 completed runs -> ind-4 enters at non-striker end.
    match = processDelivery(match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-2",
      incomingBatterId: "ind-4",
      seq: 2,
    }).match;
    assert.equal(match.state.innings[0].strikerId, "ind-3");
    assert.equal(match.state.innings[0].nonStrikerId, "ind-4");
    assert.equal(match.state.innings[0].wickets, 2);
  });

  it("rejects invalid incoming batter assignments without mutating state", () => {
    const match = createTestMatch({ maxWickets: 2 });
    const snapshot = structuredClone(match.state);

    // Passing incomingBatterId on non-wicket ball
    assert.throws(
      () => processDelivery(match, { batterRuns: 0, incomingBatterId: "ind-3", seq: 1 }),
      /incomingBatterId/
    );
    // Passing player already at the crease
    assert.throws(
      () =>
        processDelivery(match, {
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.BOWLED,
          incomingBatterId: "ind-2",
          seq: 1,
        }),
      /already at the crease/
    );
    // Passing dismissed batter replacing themselves
    assert.throws(
      () =>
        processDelivery(match, {
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.BOWLED,
          incomingBatterId: "ind-1",
          seq: 1,
        }),
      /cannot replace themselves/
    );
    // Passing bowling-team player
    assert.throws(
      () =>
        processDelivery(match, {
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.BOWLED,
          incomingBatterId: "aus-1",
          seq: 1,
        }),
      /not in innings battingStats/
    );
    assert.deepEqual(match.state, snapshot);

    // Re-using an already dismissed batter on a later wicket
    const afterFirst = processDelivery(match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      incomingBatterId: "ind-3",
      seq: 1,
    }).match;

    // On final wicket (maxWickets: 2), no incoming batter is allowed
    assert.throws(
      () =>
        processDelivery(afterFirst, {
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.LBW,
          incomingBatterId: "ind-4",
          seq: 2,
        }),
      /final wicket/
    );

    const matchThreeWickets = createTestMatch({ maxWickets: 3 });
    const afterFirstOut = processDelivery(matchThreeWickets, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      incomingBatterId: "ind-3",
      seq: 1,
    }).match;
    assert.throws(
      () =>
        processDelivery(afterFirstOut, {
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.CAUGHT,
          incomingBatterId: "ind-1",
          seq: 2,
        }),
      /already been dismissed/
    );
  });

  it("completes an over after six legal balls (excluding wides/no-balls) and manages bowler selection", () => {
    let match = createTestMatch();
    let overCompleted = false;

    // 1 wide + 1 no-ball + 5 dot balls should NOT complete the over.
    match = processDelivery(match, { extrasType: EXTRAS_TYPES.WIDE, extras: 1, seq: 1 }).match;
    match = processDelivery(match, { extrasType: EXTRAS_TYPES.NO_BALL, extras: 1, seq: 2 }).match;

    for (let i = 0; i < 5; i += 1) {
      const result = processDelivery(match, { batterRuns: 0, seq: 3 + i });
      match = result.match;
      overCompleted = result.overCompleted;
      assert.equal(overCompleted, false);
    }

    assert.equal(match.state.innings[0].currentOver, 0);
    assert.equal(match.state.innings[0].currentOverLegalBalls, 5);
    assert.equal(match.state.innings[0].needsNextBowler, false);

    // Mid-over bowler change must be rejected.
    assert.throws(() => selectNextBowler(match, "aus-2"), /before the current over is complete/);

    // 6th legal ball completes the over and exchanges strike.
    const sixth = processDelivery(match, { batterRuns: 0, seq: 8 });
    match = sixth.match;
    assert.equal(sixth.overCompleted, true);

    const innings = match.state.innings[0];
    assert.equal(innings.currentOver, 1);
    assert.equal(innings.currentOverLegalBalls, 0);
    assert.equal(innings.legalBalls, 6);
    assert.equal(innings.previousBowlerId, "aus-1");
    assert.equal(innings.currentBowlerId, null);
    assert.equal(innings.needsNextBowler, true);
    assert.equal(innings.strikerId, "ind-2");
    assert.equal(innings.nonStrikerId, "ind-1");

    // Cannot bowl next ball without selecting next bowler.
    assert.throws(() => processDelivery(match, { batterRuns: 0, seq: 9 }), /Select the next bowler/);

    // Cannot select same bowler for consecutive overs.
    assert.throws(() => selectNextBowler(match, "aus-1"), /cannot bowl consecutive overs/);

    // Cannot select non-bowling-team player.
    assert.throws(() => selectNextBowler(match, "ind-1"), /not in innings bowlingStats/);

    // Valid bowler change allows next over cleanly without mutating previous match state.
    const nextOverMatch = selectNextBowler(match, "aus-2");
    assert.equal(match.state.innings[0].currentBowlerId, null);
    assert.equal(nextOverMatch.state.innings[0].currentBowlerId, "aus-2");
    assert.equal(nextOverMatch.state.innings[0].needsNextBowler, false);

    const firstBallOver2 = processDelivery(nextOverMatch, { batterRuns: 1, seq: 9 });
    assert.equal(firstBallOver2.event.overNumber, 1);
    assert.equal(firstBallOver2.event.ballNumber, 1);
    assert.equal(firstBallOver2.event.bowlerId, "aus-2");
    assert.equal(firstBallOver2.match.state.innings[0].currentOverLegalBalls, 1);
  });

  it("handles wicket with replacement combined with odd completed run and over completion", () => {
    let match = createTestMatch({ ballsPerOver: 6 });

    // Bowl 5 dot balls.
    for (let i = 0; i < 5; i += 1) {
      match = processDelivery(match, { batterRuns: 0, seq: i + 1 }).match;
    }

    // Ball 6: striker (ind-1) is run out after completing 1 run (crossed with ind-2).
    // Step 1: odd run swaps -> ind-2 at striker end, ind-1 at non-striker end.
    // Step 2: ind-3 replaces ind-1 at non-striker end.
    // Step 3: over completes -> end-of-over swap puts ind-3 on strike for Over 2, ind-2 non-striker.
    const finalBall = processDelivery(match, {
      batterRuns: 1,
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-1",
      incomingBatterId: "ind-3",
      seq: 6,
    });

    assert.equal(finalBall.overCompleted, true);
    const innings = finalBall.match.state.innings[0];
    assert.equal(innings.currentOver, 1);
    assert.equal(innings.currentOverLegalBalls, 0);
    assert.equal(innings.wickets, 1);
    assert.equal(innings.strikerId, "ind-3");
    assert.equal(innings.nonStrikerId, "ind-2");
    assert.equal(innings.needsNextBowler, true);
    assert.equal(innings.battingStats["ind-1"].isOut, true);
    assert.equal(finalBall.dismissedPlayerId, "ind-1");
  });

  it("handles run-out with zero completed runs and batters crossing for either batter", () => {
    const initial = createTestMatch();

    // Striker (ind-1) run out at non-striker's end after crossing on unfinished 1st run.
    const strikerOut = processDelivery(initial, {
      batterRuns: 0,
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-1",
      incomingBatterId: "ind-3",
      battersCrossed: true,
      seq: 1,
    });
    assert.equal(strikerOut.dismissedPlayerId, "ind-1");
    assert.equal(strikerOut.match.state.innings[0].strikerId, "ind-2");
    assert.equal(strikerOut.match.state.innings[0].nonStrikerId, "ind-3");
    assert.equal(strikerOut.match.state.innings[0].battingStats["ind-1"].isOut, true);
    assert.equal("dismissedPlayerId" in strikerOut.event, false);

    // Non-striker (ind-2) run out at striker's end after crossing on unfinished 1st run.
    const nonStrikerOut = processDelivery(initial, {
      batterRuns: 0,
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-2",
      incomingBatterId: "ind-3",
      battersCrossed: true,
      seq: 1,
    });
    assert.equal(nonStrikerOut.dismissedPlayerId, "ind-2");
    assert.equal(nonStrikerOut.match.state.innings[0].strikerId, "ind-3");
    assert.equal(nonStrikerOut.match.state.innings[0].nonStrikerId, "ind-1");
    assert.equal(nonStrikerOut.match.state.innings[0].battingStats["ind-2"].isOut, true);
  });

  it("handles one completed run plus crossing on an unfinished second run", () => {
    const initial = createTestMatch();

    // 1 completed run + crossed on 2nd attempt = 2 swaps (even parity):
    // ind-1 reaches striker's end, ind-2 is out at non-striker's end -> ind-3 enters at non-striker's end.
    const result = processDelivery(initial, {
      batterRuns: 1,
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-2",
      incomingBatterId: "ind-3",
      battersCrossed: true,
      seq: 1,
    });

    assert.equal(result.dismissedPlayerId, "ind-2");
    assert.equal(result.match.state.innings[0].score, 1);
    assert.equal(result.match.state.innings[0].strikerId, "ind-1");
    assert.equal(result.match.state.innings[0].nonStrikerId, "ind-3");
    assert.equal(result.match.state.innings[0].battingStats["ind-2"].isOut, true);
  });

  it("handles sixth-ball run-outs accurately both with and without crossing", () => {
    let baseMatch = createTestMatch({ ballsPerOver: 6 });
    for (let i = 0; i < 5; i += 1) {
      baseMatch = processDelivery(baseMatch, { batterRuns: 0, seq: i + 1 }).match;
    }

    // 6th ball: 0 completed runs, crossed, ind-1 run out at old non-striker's end ->
    // ind-3 replaces at old non-striker's end -> end-of-over swap puts ind-3 on strike for Over 2.
    const withCrossing = processDelivery(baseMatch, {
      batterRuns: 0,
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-1",
      incomingBatterId: "ind-3",
      battersCrossed: true,
      seq: 6,
    });
    assert.equal(withCrossing.overCompleted, true);
    assert.equal(withCrossing.dismissedPlayerId, "ind-1");
    assert.equal(withCrossing.match.state.innings[0].strikerId, "ind-3");
    assert.equal(withCrossing.match.state.innings[0].nonStrikerId, "ind-2");

    // 6th ball: 0 completed runs, NOT crossed, ind-1 run out at old striker's end ->
    // ind-3 replaces at old striker's end -> end-of-over swap puts ind-2 on strike for Over 2.
    const withoutCrossing = processDelivery(baseMatch, {
      batterRuns: 0,
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-1",
      incomingBatterId: "ind-3",
      battersCrossed: false,
      seq: 6,
    });
    assert.equal(withoutCrossing.overCompleted, true);
    assert.equal(withoutCrossing.dismissedPlayerId, "ind-1");
    assert.equal(withoutCrossing.match.state.innings[0].strikerId, "ind-2");
    assert.equal(withoutCrossing.match.state.innings[0].nonStrikerId, "ind-3");
  });

  it("rejects invalid battersCrossed, completedRuns overloading, and unsupported no-ball extras", () => {
    const match = createTestMatch();
    const snapshot = structuredClone(match.state);

    // Non-boolean battersCrossed
    assert.throws(
      () => processDelivery(match, { batterRuns: 0, battersCrossed: "yes", seq: 1 }),
      /battersCrossed must be a boolean/
    );
    // battersCrossed: true on non-wicket
    assert.throws(
      () => processDelivery(match, { batterRuns: 0, battersCrossed: true, seq: 1 }),
      /RUN_OUT/
    );
    // battersCrossed: true on BOWLED
    assert.throws(
      () =>
        processDelivery(match, {
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.BOWLED,
          battersCrossed: true,
          seq: 1,
        }),
      /RUN_OUT/
    );
    // battersCrossed: true on CAUGHT
    assert.throws(
      () =>
        processDelivery(match, {
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.CAUGHT,
          battersCrossed: true,
          seq: 1,
        }),
      /RUN_OUT/
    );
    // Overloading completedRuns above actual scored runs
    assert.throws(
      () =>
        processDelivery(match, {
          batterRuns: 0,
          completedRuns: 1,
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.RUN_OUT,
          seq: 1,
        }),
      /cannot exceed actual scored runs/
    );
    // Unsupported compound no-ball extras > 1
    assert.throws(
      () =>
        processDelivery(match, {
          extrasType: EXTRAS_TYPES.NO_BALL,
          extras: 2,
          batterRuns: 0,
          seq: 1,
        }),
      /extras must be 1 for "NO_BALL"/
    );

    assert.deepEqual(match.state, snapshot);
  });

  it("blocks subsequent deliveries when a dismissed batter has not been replaced (preserving all-out)", () => {
    const match = createTestMatch({ maxWickets: 2 });

    // Wicket 1 without incomingBatterId leaves dismissed striker unreplaced.
    const { match: afterFirstOut, dismissedPlayerId } = processDelivery(match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      seq: 1,
    });
    assert.equal(dismissedPlayerId, "ind-1");

    assert.throws(
      () => processDelivery(afterFirstOut, { batterRuns: 1, seq: 2 }),
      /Dismissed batter "ind-1" must be replaced/
    );

    // Non-striker run out without incomingBatterId also blocks subsequent deliveries.
    const { match: afterNonStrikerOut } = processDelivery(match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-2",
      seq: 1,
    });
    assert.throws(
      () => processDelivery(afterNonStrikerOut, { batterRuns: 0, seq: 2 }),
      /Dismissed batter "ind-2" must be replaced/
    );

    // Final wicket (all-out) succeeds without incomingBatterId and rejects further balls via maxWickets.
    const properlyReplaced = processDelivery(match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      incomingBatterId: "ind-3",
      seq: 1,
    }).match;
    const allOut = processDelivery(properlyReplaced, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.LBW,
      seq: 2,
    });
    assert.equal(allOut.dismissedPlayerId, "ind-3");
    assert.equal(allOut.inningsCompleted, true);
    assert.equal(allOut.match.state.innings[0].wickets, 2);
    assert.equal(allOut.match.state.innings[0].status, "COMPLETED");
    assert.throws(
      () => processDelivery(allOut.match, { batterRuns: 0, seq: 3 }),
      /innings #1 is completed/
    );
  });

  it("returns null dismissedPlayerId for non-wicket deliveries while keeping event shape intact", () => {
    const match = createTestMatch();
    const result = processDelivery(match, { batterRuns: 2, seq: 1 });

    assert.equal(result.dismissedPlayerId, null);
    assert.equal("dismissedPlayerId" in result.event, false);
    assert.equal(result.match.state.innings[0].score, 2);
  });
});
