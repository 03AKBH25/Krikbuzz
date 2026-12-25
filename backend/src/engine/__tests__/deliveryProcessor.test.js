import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DISMISSAL_TYPES,
  EXTRAS_TYPES,
  INNINGS_STATUS,
  MATCH_STATUS,
  createMatchState,
  processDelivery,
} from "../index.js";

function createTestMatch(overrides = {}) {
  return createMatchState({
    matchId: "demo",
    status: MATCH_STATUS.LIVE,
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
        { id: "aus-1", name: "Bowler One", role: "BOWLER" },
        { id: "aus-2", name: "Bowler Two", role: "BOWLER" },
      ],
    },
    ...overrides,
  });
}

describe("Stage 3B: Delivery processing and scoring", () => {
  it("handles normal batter scoring (0, 1, 2, 3, 4, 6) and updates stats accurately", () => {
    let match = createTestMatch();
    const outcomes = [0, 1, 2, 3, 4, 6];
    const events = [];

    outcomes.forEach((runs, idx) => {
      const result = processDelivery(match, {
        batterRuns: runs,
        seq: idx + 1,
        timestamp: `2026-12-25T07:00:0${idx}.000Z`,
      });
      match = result.match;
      events.push(result.event);
    });

    const innings = match.state.innings[0];
    assert.equal(innings.score, 16);
    assert.equal(innings.wickets, 0);
    assert.equal(innings.legalBalls, 6);
    assert.deepEqual(innings.extras, {
      total: 0,
      wides: 0,
      noBalls: 0,
      byes: 0,
      legByes: 0,
    });

    // After [0, 1, 2, 3, 4, 6]:
    // ball 1 (0): ind-1 on strike; ball 2 (1): rotate -> ind-2
    // ball 3 (2): ind-2 on strike; ball 4 (3): rotate -> ind-1
    // ball 5 (4): ind-1 boundary (no rotate); ball 6 (6): ind-1 boundary (no rotate)
    // End of over completes (6 legal balls) -> strike swaps to ind-2, awaits next bowler.
    assert.equal(innings.currentOver, 1);
    assert.equal(innings.currentOverLegalBalls, 0);
    assert.equal(innings.needsNextBowler, true);
    assert.equal(innings.previousBowlerId, "aus-1");
    assert.equal(innings.currentBowlerId, null);
    assert.equal(innings.strikerId, "ind-2");
    assert.equal(innings.nonStrikerId, "ind-1");

    assert.deepEqual(innings.battingStats["ind-1"], {
      runs: 11,
      ballsFaced: 4,
      fours: 1,
      sixes: 1,
      isOut: false,
      dismissalType: null,
    });
    assert.deepEqual(innings.battingStats["ind-2"], {
      runs: 5,
      ballsFaced: 2,
      fours: 0,
      sixes: 0,
      isOut: false,
      dismissalType: null,
    });
    assert.deepEqual(innings.bowlingStats["aus-1"], {
      legalBalls: 6,
      runsConceded: 16,
      wickets: 0,
      wides: 0,
      noBalls: 0,
    });

    assert.equal(events[4].batterRuns, 4);
    assert.equal(events[4].totalRuns, 4);
    assert.equal(events[5].ballNumber, 6);
    assert.equal(events[5].overNumber, 0);
    assert.equal(events[5].isLegal, true);
    assert.ok(Object.isFrozen(match.config));
  });

  it("handles wides including wides with additional runs", () => {
    const initial = createTestMatch();
    const { match: afterWide, event: wideEvent } = processDelivery(initial, {
      extrasType: EXTRAS_TYPES.WIDE,
      extras: 1,
      seq: 1,
    });

    const { match: afterWideFive, event: wideFiveEvent } = processDelivery(afterWide, {
      extrasType: EXTRAS_TYPES.WIDE,
      extras: 5,
      seq: 2,
    });

    const innings = afterWideFive.state.innings[0];
    assert.equal(wideEvent.isLegal, false);
    assert.equal(wideEvent.totalRuns, 1);
    assert.equal(wideFiveEvent.isLegal, false);
    assert.equal(wideFiveEvent.extras, 5);
    assert.equal(wideFiveEvent.totalRuns, 5);

    assert.equal(innings.score, 6);
    assert.equal(innings.legalBalls, 0);
    assert.equal(innings.extras.total, 6);
    assert.equal(innings.extras.wides, 6);

    // Wides do not count as balls faced by the batter.
    assert.equal(innings.battingStats["ind-1"].ballsFaced, 0);
    assert.equal(innings.battingStats["ind-1"].runs, 0);

    // Bowler concedes all wide runs and gets no legal ball credit.
    assert.deepEqual(innings.bowlingStats["aus-1"], {
      legalBalls: 0,
      runsConceded: 6,
      wickets: 0,
      wides: 6,
      noBalls: 0,
    });

    // Original match remains unchanged.
    assert.equal(initial.state.innings[0].score, 0);
  });

  it("handles no-balls with and without batter runs (including boundaries)", () => {
    const initial = createTestMatch();

    const step1 = processDelivery(initial, {
      extrasType: EXTRAS_TYPES.NO_BALL,
      extras: 1,
      batterRuns: 0,
      seq: 1,
    });
    const step2 = processDelivery(step1.match, {
      extrasType: EXTRAS_TYPES.NO_BALL,
      extras: 1,
      batterRuns: 4,
      seq: 2,
    });

    const innings = step2.match.state.innings[0];
    assert.equal(step2.event.isLegal, false);
    assert.equal(step2.event.batterRuns, 4);
    assert.equal(step2.event.extras, 1);
    assert.equal(step2.event.totalRuns, 5);

    assert.equal(innings.score, 6);
    assert.equal(innings.legalBalls, 0);
    assert.equal(innings.extras.total, 2);
    assert.equal(innings.extras.noBalls, 2);

    // No-balls count as balls faced by the batter, and batter gets runs/fours.
    assert.deepEqual(innings.battingStats["ind-1"], {
      runs: 4,
      ballsFaced: 2,
      fours: 1,
      sixes: 0,
      isOut: false,
      dismissalType: null,
    });

    // Bowler concedes both no-ball penalty and batter runs; no legal ball increment.
    assert.deepEqual(innings.bowlingStats["aus-1"], {
      legalBalls: 0,
      runsConceded: 6,
      wickets: 0,
      wides: 0,
      noBalls: 2,
    });
  });

  it("handles byes and leg-byes as legal deliveries not charged to the bowler", () => {
    const initial = createTestMatch();

    const step1 = processDelivery(initial, {
      extrasType: EXTRAS_TYPES.BYE,
      extras: 2,
      seq: 1,
    });
    const step2 = processDelivery(step1.match, {
      extrasType: EXTRAS_TYPES.LEG_BYE,
      extras: 4,
      seq: 2,
    });

    const innings = step2.match.state.innings[0];
    assert.equal(step1.event.isLegal, true);
    assert.equal(step2.event.isLegal, true);

    assert.equal(innings.score, 6);
    assert.equal(innings.legalBalls, 2);
    assert.deepEqual(innings.extras, {
      total: 6,
      wides: 0,
      noBalls: 0,
      byes: 2,
      legByes: 4,
    });

    // Batter faces legal balls but earns 0 batter runs and 0 boundaries.
    assert.deepEqual(innings.battingStats["ind-1"], {
      runs: 0,
      ballsFaced: 2,
      fours: 0,
      sixes: 0,
      isOut: false,
      dismissalType: null,
    });

    // Bowler gets legal ball credit but concedes 0 runs for byes/leg-byes.
    assert.deepEqual(innings.bowlingStats["aus-1"], {
      legalBalls: 2,
      runsConceded: 0,
      wickets: 0,
      wides: 0,
      noBalls: 0,
    });
  });

  it("handles bowler-credited wickets (bowled, caught, LBW, stumped) and stumped off a wide", () => {
    const bowlerWicketCases = [
      { dismissalType: DISMISSAL_TYPES.BOWLED, extrasType: null, extras: 0, isLegal: true },
      { dismissalType: DISMISSAL_TYPES.CAUGHT, extrasType: null, extras: 0, isLegal: true },
      { dismissalType: DISMISSAL_TYPES.LBW, extrasType: null, extras: 0, isLegal: true },
      { dismissalType: DISMISSAL_TYPES.STUMPED, extrasType: null, extras: 0, isLegal: true },
      { dismissalType: DISMISSAL_TYPES.STUMPED, extrasType: EXTRAS_TYPES.WIDE, extras: 1, isLegal: false },
    ];

    for (const testCase of bowlerWicketCases) {
      const initial = createTestMatch();
      const { match, event } = processDelivery(initial, {
        extrasType: testCase.extrasType,
        extras: testCase.extras,
        isWicket: true,
        dismissalType: testCase.dismissalType,
        seq: 1,
      });

      const innings = match.state.innings[0];
      assert.equal(event.isWicket, true);
      assert.equal(event.dismissalType, testCase.dismissalType);
      assert.equal(event.isLegal, testCase.isLegal);
      assert.equal(innings.wickets, 1);
      assert.equal(innings.bowlingStats["aus-1"].wickets, 1);
      assert.equal(innings.battingStats["ind-1"].isOut, true);
      assert.equal(innings.battingStats["ind-1"].dismissalType, testCase.dismissalType);
      // No batter replacement or strike rotation in Stage 3B.
      assert.equal(innings.strikerId, "ind-1");
      assert.equal(innings.nonStrikerId, "ind-2");
    }
  });

  it("handles run out without crediting the bowler, including non-striker run out off a no-ball", () => {
    const initial = createTestMatch();
    const { match, event } = processDelivery(initial, {
      extrasType: EXTRAS_TYPES.NO_BALL,
      extras: 1,
      batterRuns: 1,
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.RUN_OUT,
      dismissedPlayerId: "ind-2",
      seq: 1,
    });

    const innings = match.state.innings[0];
    assert.equal(event.isWicket, true);
    assert.equal(event.dismissalType, DISMISSAL_TYPES.RUN_OUT);
    assert.equal(event.totalRuns, 2);
    assert.equal(innings.score, 2);
    assert.equal(innings.wickets, 1);
    assert.equal(innings.legalBalls, 0);
    assert.equal(innings.bowlingStats["aus-1"].wickets, 0);
    assert.equal(innings.bowlingStats["aus-1"].runsConceded, 2);
    assert.equal(innings.battingStats["ind-1"].isOut, false);
    assert.equal(innings.battingStats["ind-1"].runs, 1);
    assert.equal(innings.battingStats["ind-2"].isOut, true);
    assert.equal(innings.battingStats["ind-2"].dismissalType, DISMISSAL_TYPES.RUN_OUT);
  });

  it("rejects invalid delivery inputs and combinations without mutating match state", () => {
    const match = createTestMatch();
    const snapshot = structuredClone(match.state);

    const invalidCases = [
      // Invalid batterRuns
      [{ batterRuns: 5 }, /batterRuns/],
      [{ batterRuns: -1 }, /batterRuns/],
      [{ batterRuns: 7 }, /batterRuns/],
      [{ batterRuns: 1.5 }, /batterRuns/],
      // Invalid extras combinations
      [{ extras: 1, extrasType: null }, /extras must be 0/],
      [{ extras: 0, extrasType: EXTRAS_TYPES.WIDE }, /at least 1/],
      [{ extras: 1, extrasType: EXTRAS_TYPES.WIDE, batterRuns: 1 }, /WIDE/],
      [{ extras: 0, extrasType: EXTRAS_TYPES.NO_BALL }, /at least 1/],
      [{ extras: 1, extrasType: EXTRAS_TYPES.BYE, batterRuns: 2 }, /BYE/],
      [{ extras: 1, extrasType: EXTRAS_TYPES.LEG_BYE, batterRuns: 1 }, /LEG_BYE/],
      [{ extras: 1, extrasType: "PENALTY" }, /extrasType/],
      // Conflicting isLegal flag
      [{ extras: 1, extrasType: EXTRAS_TYPES.WIDE, isLegal: true }, /isLegal/],
      [{ batterRuns: 1, isLegal: false }, /isLegal/],
      // Invalid wicket combinations
      [{ isWicket: false, dismissalType: DISMISSAL_TYPES.BOWLED }, /dismissalType must be null/],
      [{ isWicket: false, dismissedPlayerId: "ind-1" }, /dismissedPlayerId must be null/],
      [{ isWicket: true }, /dismissalType/],
      [{ isWicket: true, dismissalType: "HIT_WICKET" }, /dismissalType/],
      [
        {
          extrasType: EXTRAS_TYPES.WIDE,
          extras: 1,
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.BOWLED,
        },
        /WIDE/,
      ],
      [
        {
          extrasType: EXTRAS_TYPES.NO_BALL,
          extras: 1,
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.CAUGHT,
        },
        /NO_BALL/,
      ],
      [
        {
          extrasType: EXTRAS_TYPES.BYE,
          extras: 1,
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.LBW,
        },
        /BYE/,
      ],
      [
        {
          batterRuns: 1,
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.CAUGHT,
        },
        /batterRuns must be 0/,
      ],
      [
        {
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.BOWLED,
          dismissedPlayerId: "ind-2",
        },
        /Only the striker/,
      ],
      [
        {
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.RUN_OUT,
          dismissedPlayerId: "ind-3",
        },
        /striker or non-striker/,
      ],
    ];

    for (const [input, pattern] of invalidCases) {
      assert.throws(() => processDelivery(match, input), pattern);
      // Match state must remain untouched after every failed delivery.
      assert.deepEqual(match.state, snapshot);
    }

    // Cannot proceed with a dismissed batter still at the crease without replacement.
    const { match: afterOut, dismissedPlayerId } = processDelivery(match, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      seq: 1,
    });
    assert.equal(dismissedPlayerId, "ind-1");
    assert.throws(
      () =>
        processDelivery(afterOut, {
          isWicket: true,
          dismissalType: DISMISSAL_TYPES.LBW,
          seq: 2,
        }),
      /Dismissed batter .* must be replaced/
    );

    // Cannot process delivery on completed match or completed innings or all-out innings.
    const completedMatch = createTestMatch({ status: MATCH_STATUS.COMPLETED });
    assert.throws(() => processDelivery(completedMatch, { batterRuns: 1 }), /COMPLETED/);

    const completedInningsMatch = createTestMatch();
    completedInningsMatch.state.innings[0].status = INNINGS_STATUS.COMPLETED;
    assert.throws(() => processDelivery(completedInningsMatch, { batterRuns: 1 }), /completed/);

    const allOutMatch = createTestMatch({ config: { maxWickets: 1 } });
    allOutMatch.state.innings[0].wickets = 1;
    assert.throws(() => processDelivery(allOutMatch, { batterRuns: 1 }), /maxWickets/);
  });
});
