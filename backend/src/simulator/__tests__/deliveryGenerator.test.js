import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DISMISSAL_TYPES,
  EXTRAS_TYPES,
  MATCH_STATUS,
  beginSecondInnings,
  createMatch,
  recordDelivery,
} from "../../engine/index.js";
import {
  DEFAULT_DISMISSAL_PROBABILITIES,
  DEFAULT_EXTRAS_PROBABILITIES,
  DEFAULT_OUTCOME_PROBABILITIES,
  OUTCOME_CATEGORIES,
  generateDeliveryInput,
  validateProbabilityMap,
} from "../index.js";

const FIXED_TIMESTAMP = "2026-12-25T10:00:00.000Z";

function sequenceRandom(values) {
  let index = 0;
  return () => {
    if (index >= values.length) {
      throw new Error(`Random sequence exhausted at index ${index}.`);
    }
    const value = values[index];
    index += 1;
    return value;
  };
}

function buildTestMatch(configOverrides = {}, playerCountA = 4) {
  const playersA = Array.from({ length: playerCountA }, (_, idx) => ({
    id: `ind-${idx + 1}`,
    name: `India Player ${idx + 1}`,
    role: "BATTER",
  }));

  return createMatch({
    matchId: "sim-test",
    status: MATCH_STATUS.LIVE,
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
      players: playersA,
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

describe("Stage 4A: Simulator delivery generator", () => {
  it("uses default probabilities summing to 100%", () => {
    assert.deepEqual(DEFAULT_OUTCOME_PROBABILITIES, {
      DOT: 30,
      ONE: 25,
      TWO: 10,
      THREE: 2,
      FOUR: 15,
      SIX: 8,
      WICKET: 7,
      EXTRAS: 3,
    });

    const sum = (obj) => Object.values(obj).reduce((acc, n) => acc + n, 0);
    assert.equal(sum(DEFAULT_OUTCOME_PROBABILITIES), 100);
    assert.equal(sum(DEFAULT_EXTRAS_PROBABILITIES), 100);
    assert.equal(sum(DEFAULT_DISMISSAL_PROBABILITIES), 100);
  });

  it("generates every scoring outcome deterministically and passes engine validation", () => {
    const match = buildTestMatch();
    // Cumulative default bands:
    // DOT [0,30), ONE [30,55), TWO [55,65), THREE [65,67), FOUR [67,82), SIX [82,90)
    const cases = [
      { r: 0.0, expectedRuns: 0 },
      { r: 0.3, expectedRuns: 1 },
      { r: 0.55, expectedRuns: 2 },
      { r: 0.65, expectedRuns: 3 },
      { r: 0.67, expectedRuns: 4 },
      { r: 0.82, expectedRuns: 6 },
    ];

    cases.forEach(({ r, expectedRuns }, idx) => {
      const input = generateDeliveryInput(match, {
        random: sequenceRandom([r]),
        seq: idx + 1,
        timestamp: FIXED_TIMESTAMP,
      });

      assert.equal(input.batterRuns, expectedRuns);
      assert.equal(input.extras, 0);
      assert.equal(input.extrasType, null);
      assert.equal(input.isWicket, false);
      assert.equal(input.dismissalType, null);
      assert.equal(input.dismissedPlayerId, null);
      assert.equal(input.incomingBatterId, null);
      assert.equal(input.battersCrossed, false);

      const result = recordDelivery(match, input);
      assert.equal(result.event.batterRuns, expectedRuns);
      assert.equal(result.event.isLegal, true);
    });
  });

  it("generates every supported extras type cleanly without compound no-ball extras", () => {
    const match = buildTestMatch();
    // EXTRAS starts at 0.97 in defaults.
    // Extras bands: WIDE [0,40), NO_BALL [40,65), BYE [65,80), LEG_BYE [80,100)
    const cases = [
      { rExtra: 0.0, expectedType: EXTRAS_TYPES.WIDE, expectedLegal: false },
      { rExtra: 0.4, expectedType: EXTRAS_TYPES.NO_BALL, expectedLegal: false },
      { rExtra: 0.65, expectedType: EXTRAS_TYPES.BYE, expectedLegal: true },
      { rExtra: 0.8, expectedType: EXTRAS_TYPES.LEG_BYE, expectedLegal: true },
    ];

    cases.forEach(({ rExtra, expectedType, expectedLegal }, idx) => {
      const input = generateDeliveryInput(match, {
        random: sequenceRandom([0.97, rExtra]),
        seq: idx + 1,
        timestamp: FIXED_TIMESTAMP,
      });

      assert.equal(input.batterRuns, 0);
      assert.equal(input.extras, 1);
      assert.equal(input.extrasType, expectedType);
      assert.equal(input.isWicket, false);

      const result = recordDelivery(match, input);
      assert.equal(result.event.extrasType, expectedType);
      assert.equal(result.event.isLegal, expectedLegal);
      assert.equal(result.event.totalRuns, 1);
    });
  });

  it("generates every supported dismissal type with eligible incoming batter", () => {
    const match = buildTestMatch();
    // WICKET starts at 0.90 in defaults.
    // Dismissal bands: BOWLED [0,25), CAUGHT [25,65), LBW [65,80), RUN_OUT [80,92), STUMPED [92,100)
    const nonRunOutCases = [
      { rDismissal: 0.0, expectedType: DISMISSAL_TYPES.BOWLED },
      { rDismissal: 0.25, expectedType: DISMISSAL_TYPES.CAUGHT },
      { rDismissal: 0.65, expectedType: DISMISSAL_TYPES.LBW },
      { rDismissal: 0.92, expectedType: DISMISSAL_TYPES.STUMPED },
    ];

    nonRunOutCases.forEach(({ rDismissal, expectedType }, idx) => {
      const input = generateDeliveryInput(match, {
        random: sequenceRandom([0.9, rDismissal]),
        seq: idx + 1,
        timestamp: FIXED_TIMESTAMP,
      });

      assert.equal(input.isWicket, true);
      assert.equal(input.dismissalType, expectedType);
      assert.equal(input.dismissedPlayerId, "ind-1");
      assert.equal(input.incomingBatterId, "ind-3");
      assert.equal(input.battersCrossed, false);

      const result = recordDelivery(match, input);
      assert.equal(result.event.dismissalType, expectedType);
      assert.equal(result.dismissedPlayerId, "ind-1");
      assert.equal(result.match.state.innings[0].strikerId, "ind-3");
    });
  });

  it("generates run-outs for striker/non-striker with and without crossing", () => {
    const match = buildTestMatch();
    const cases = [
      {
        rTarget: 0.2,
        rCrossed: 0.8,
        expectedDismissed: "ind-1",
        expectedCrossed: false,
        expectedStriker: "ind-3",
        expectedNonStriker: "ind-2",
      },
      {
        rTarget: 0.2,
        rCrossed: 0.1,
        expectedDismissed: "ind-1",
        expectedCrossed: true,
        expectedStriker: "ind-2",
        expectedNonStriker: "ind-3",
      },
      {
        rTarget: 0.8,
        rCrossed: 0.8,
        expectedDismissed: "ind-2",
        expectedCrossed: false,
        expectedStriker: "ind-1",
        expectedNonStriker: "ind-3",
      },
      {
        rTarget: 0.8,
        rCrossed: 0.1,
        expectedDismissed: "ind-2",
        expectedCrossed: true,
        expectedStriker: "ind-3",
        expectedNonStriker: "ind-1",
      },
    ];

    cases.forEach((tc, idx) => {
      const input = generateDeliveryInput(match, {
        random: sequenceRandom([0.9, 0.85, tc.rTarget, tc.rCrossed]),
        seq: idx + 1,
        timestamp: FIXED_TIMESTAMP,
      });

      assert.equal(input.dismissalType, DISMISSAL_TYPES.RUN_OUT);
      assert.equal(input.dismissedPlayerId, tc.expectedDismissed);
      assert.equal(input.battersCrossed, tc.expectedCrossed);
      assert.equal(input.incomingBatterId, "ind-3");

      const result = recordDelivery(match, input);
      assert.equal(result.match.state.innings[0].strikerId, tc.expectedStriker);
      assert.equal(result.match.state.innings[0].nonStrikerId, tc.expectedNonStriker);
    });
  });

  it("skips incoming batters who are already dismissed and omits incomingBatterId on final wicket", () => {
    let match = buildTestMatch({ maxWickets: 2 }, 3);

    // Wicket 1: ind-1 dismissed, ind-3 enters.
    const w1Input = generateDeliveryInput(match, {
      random: sequenceRandom([0.9, 0.0]),
      seq: 1,
      timestamp: FIXED_TIMESTAMP,
    });
    assert.equal(w1Input.incomingBatterId, "ind-3");
    match = recordDelivery(match, w1Input).match;

    // Final wicket (wickets + 1 === maxWickets): incomingBatterId MUST be null.
    const w2Input = generateDeliveryInput(match, {
      random: sequenceRandom([0.9, 0.0]),
      seq: 2,
      timestamp: FIXED_TIMESTAMP,
    });
    assert.equal(w2Input.isWicket, true);
    assert.equal(w2Input.incomingBatterId, null);

    const w2Result = recordDelivery(match, w2Input);
    assert.equal(w2Result.inningsCompleted, true);
    assert.equal(w2Result.match.state.innings[0].wickets, 2);

    // Roster too short for non-final wicket throws clearly.
    const shortRosterMatch = buildTestMatch({ maxWickets: 3 }, 2);
    assert.throws(
      () =>
        generateDeliveryInput(shortRosterMatch, {
          random: sequenceRandom([0.9, 0.0]),
          seq: 1,
          timestamp: FIXED_TIMESTAMP,
        }),
      /Not enough eligible batters/
    );
  });

  it("does not mutate match state and produces identical outputs for identical random sequences", () => {
    const match = buildTestMatch();
    const snapshot = structuredClone(match.state);

    const inputA = generateDeliveryInput(match, {
      random: sequenceRandom([0.9, 0.85, 0.7, 0.2]),
      seq: 1,
      timestamp: FIXED_TIMESTAMP,
    });
    const inputB = generateDeliveryInput(match, {
      random: sequenceRandom([0.9, 0.85, 0.7, 0.2]),
      seq: 1,
      timestamp: FIXED_TIMESTAMP,
    });

    assert.deepEqual(inputA, inputB);
    assert.deepEqual(match.state, snapshot);
  });

  it("refuses to generate deliveries when match, innings, bowler, or replacement state is not ready", () => {
    // Completed innings
    const oneBallOut = buildTestMatch({ maxWickets: 1 }, 2);
    const inningsDone = recordDelivery(oneBallOut, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      seq: 1,
      timestamp: FIXED_TIMESTAMP,
    }).match;
    assert.throws(
      () => generateDeliveryInput(inningsDone, { random: sequenceRandom([0.1]) }),
      /innings #1 is completed/
    );

    // Completed match
    const secondReady = beginSecondInnings(inningsDone);
    const completedMatch = recordDelivery(secondReady, {
      batterRuns: 1,
      seq: 2,
      timestamp: FIXED_TIMESTAMP,
    }).match;
    assert.equal(completedMatch.state.status, MATCH_STATUS.COMPLETED);
    assert.throws(
      () => generateDeliveryInput(completedMatch, { random: sequenceRandom([0.1]) }),
      /COMPLETED/
    );

    // Pending batter replacement
    const base = buildTestMatch();
    const pendingReplacement = recordDelivery(base, {
      isWicket: true,
      dismissalType: DISMISSAL_TYPES.BOWLED,
      seq: 1,
      timestamp: FIXED_TIMESTAMP,
    }).match;
    assert.throws(
      () => generateDeliveryInput(pendingReplacement, { random: sequenceRandom([0.1]) }),
      /batter replacement is pending/
    );

    // Pending next bowler selection
    let afterOver = base;
    for (let i = 0; i < 6; i += 1) {
      afterOver = recordDelivery(afterOver, {
        batterRuns: 0,
        seq: i + 1,
        timestamp: FIXED_TIMESTAMP,
      }).match;
    }
    assert.throws(
      () => generateDeliveryInput(afterOver, { random: sequenceRandom([0.1]) }),
      /awaiting next bowler selection/
    );

    // Missing non-striker
    const missingNonStriker = buildTestMatch();
    missingNonStriker.state.innings[0].nonStrikerId = null;
    assert.throws(
      () => generateDeliveryInput(missingNonStriker, { random: sequenceRandom([0.1]) }),
      /valid non-striker/
    );
  });

  it("validates probability configurations and random function outputs", () => {
    const match = buildTestMatch();

    assert.throws(
      () => validateProbabilityMap({ DOT: 50 }, Object.values(OUTCOME_CATEGORIES), "outcomes"),
      /must sum to 100/
    );
    assert.throws(
      () =>
        validateProbabilityMap(
          { DOT: 100, UNKNOWN: 0 },
          Object.values(OUTCOME_CATEGORIES),
          "outcomes"
        ),
      /Unknown key/
    );
    assert.throws(
      () =>
        validateProbabilityMap(
          { DOT: -10, ONE: 110 },
          Object.values(OUTCOME_CATEGORIES),
          "outcomes"
        ),
      /non-negative/
    );

    // Invalid random outputs
    assert.throws(
      () => generateDeliveryInput(match, { random: "not-a-fn" }),
      /must be a function/
    );
    assert.throws(
      () => generateDeliveryInput(match, { random: () => 1 }),
      /\[0, 1\)/
    );
    assert.throws(
      () => generateDeliveryInput(match, { random: () => -0.01 }),
      /\[0, 1\)/
    );
    assert.throws(
      () => generateDeliveryInput(match, { random: () => Number.NaN }),
      /\[0, 1\)/
    );

    // Custom outcome probabilities allow tuning without modifying generator code.
    const alwaysSix = generateDeliveryInput(match, {
      random: sequenceRandom([0.5]),
      outcomeProbabilities: { SIX: 100 },
      seq: 1,
      timestamp: FIXED_TIMESTAMP,
    });
    assert.equal(alwaysSix.batterRuns, 6);
  });
});
