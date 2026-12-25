import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  EXTRAS_TYPES,
  INNINGS_STATUS,
  MATCH_STATUS,
  createDeliveryEvent,
  createInningsState,
  createMatchConfig,
  createMatchState,
} from "../index.js";

function buildFixtureTeams() {
  return {
    teamA: {
      id: "ind",
      name: "India",
      shortName: "IND",
      players: [
        { id: "ind-1", name: "Batter One", role: "BATTER" },
        { id: "ind-2", name: "Batter Two", role: "BATTER" },
        { id: "ind-3", name: "Bowler One", role: "BOWLER" },
      ],
    },
    teamB: {
      id: "aus",
      name: "Australia",
      shortName: "AUS",
      players: [
        { id: "aus-1", name: "Opener One", role: "BATTER" },
        { id: "aus-2", name: "Opener Two", role: "BATTER" },
        { id: "aus-3", name: "Pacer One", role: "BOWLER" },
      ],
    },
  };
}

describe("Stage 3A: Match configuration and state structures", () => {
  it("creates a match with default T20 configuration separated from runtime state", () => {
    const { teamA, teamB } = buildFixtureTeams();
    const match = createMatchState({ matchId: "demo", teamA, teamB });

    assert.deepEqual(match.config, {
      format: "T20",
      oversPerInnings: 20,
      maxWickets: 10,
      ballsPerOver: 6,
      inningsPerMatch: 2,
    });
    assert.ok(Object.isFrozen(match.config));

    assert.equal(match.state.matchId, "demo");
    assert.equal(match.state.status, MATCH_STATUS.UPCOMING);
    assert.equal(match.state.currentInningsNumber, 1);
    assert.equal(match.state.innings.length, 2);

    // Config must not be mixed into runtime state.
    assert.equal("config" in match.state, false);
    assert.equal("oversPerInnings" in match.state, false);
    assert.equal("maxWickets" in match.state, false);
    assert.equal("format" in match.state, false);

    // Must be cleanly JSON-serializable for future persistence.
    assert.deepEqual(JSON.parse(JSON.stringify(match)), match);
  });

  it("creates a match with custom configuration and future formats like ODI", () => {
    const { teamA, teamB } = buildFixtureTeams();

    const customT20 = createMatchState({
      matchId: "short-t20",
      teamA,
      teamB,
      config: { oversPerInnings: 5, maxWickets: 4 },
      battingFirstTeamId: "aus",
    });

    assert.deepEqual(customT20.config, {
      format: "T20",
      oversPerInnings: 5,
      maxWickets: 4,
      ballsPerOver: 6,
      inningsPerMatch: 2,
    });
    assert.equal(customT20.state.innings[0].battingTeamId, "aus");
    assert.equal(customT20.state.innings[0].bowlingTeamId, "ind");

    const odiConfig = createMatchConfig({
      format: "odi",
      oversPerInnings: 50,
      maxWickets: 10,
    });
    assert.deepEqual(odiConfig, {
      format: "ODI",
      oversPerInnings: 50,
      maxWickets: 10,
      ballsPerOver: 6,
      inningsPerMatch: 2,
    });
  });

  it("initializes two innings independently without shared mutable state", () => {
    const { teamA, teamB } = buildFixtureTeams();
    const { state } = createMatchState({ matchId: "ind-aus-1", teamA, teamB });
    const [firstInnings, secondInnings] = state.innings;

    assert.equal(firstInnings.inningsNumber, 1);
    assert.equal(firstInnings.battingTeamId, "ind");
    assert.equal(firstInnings.bowlingTeamId, "aus");

    assert.equal(secondInnings.inningsNumber, 2);
    assert.equal(secondInnings.battingTeamId, "aus");
    assert.equal(secondInnings.bowlingTeamId, "ind");

    assert.notEqual(firstInnings.extras, secondInnings.extras);
    assert.notEqual(firstInnings.battingStats, secondInnings.battingStats);
    assert.notEqual(firstInnings.bowlingStats, secondInnings.bowlingStats);

    firstInnings.score = 12;
    firstInnings.extras.wides = 2;
    firstInnings.battingStats["ind-1"].runs = 10;
    firstInnings.bowlingStats["aus-3"].runsConceded = 12;

    assert.equal(secondInnings.score, 0);
    assert.equal(secondInnings.extras.wides, 0);
    assert.equal(secondInnings.battingStats["aus-1"].runs, 0);
    assert.equal(secondInnings.bowlingStats["ind-3"].runsConceded, 0);
  });

  it("keeps player identities separate from initial innings statistics", () => {
    const { teamA, teamB } = buildFixtureTeams();
    const { state } = createMatchState({ matchId: "sep-check", teamA, teamB });
    const firstInnings = state.innings[0];

    // Player identity objects contain only identity/role metadata.
    assert.deepEqual(Object.keys(state.teams.teamA.players[0]).sort(), ["id", "name", "role"]);

    assert.equal(firstInnings.status, INNINGS_STATUS.PENDING);
    assert.equal(firstInnings.score, 0);
    assert.equal(firstInnings.wickets, 0);
    assert.equal(firstInnings.legalBalls, 0);
    assert.equal(firstInnings.currentOver, 0);
    assert.deepEqual(firstInnings.battingOrder, ["ind-1", "ind-2", "ind-3"]);
    assert.equal(firstInnings.strikerId, "ind-1");
    assert.equal(firstInnings.nonStrikerId, "ind-2");
    assert.equal(firstInnings.currentBowlerId, "aus-1");

    assert.deepEqual(firstInnings.battingStats["ind-1"], {
      runs: 0,
      ballsFaced: 0,
      fours: 0,
      sixes: 0,
      isOut: false,
      dismissalType: null,
    });
    assert.deepEqual(firstInnings.bowlingStats["aus-1"], {
      legalBalls: 0,
      runsConceded: 0,
      wickets: 0,
      wides: 0,
      noBalls: 0,
    });
  });

  it("creates a standardized delivery event structure", () => {
    const timestamp = "2026-12-25T06:30:00.000Z";
    const event = createDeliveryEvent({
      matchId: "demo",
      inningsNumber: 1,
      seq: 1,
      overNumber: 0,
      ballNumber: 1,
      batterId: "ind-1",
      bowlerId: "aus-3",
      batterRuns: 0,
      extras: 1,
      isLegal: false,
      extrasType: EXTRAS_TYPES.WIDE,
      timestamp,
    });

    assert.deepEqual(event, {
      matchId: "demo",
      inningsNumber: 1,
      seq: 1,
      overNumber: 0,
      ballNumber: 1,
      batterId: "ind-1",
      bowlerId: "aus-3",
      batterRuns: 0,
      extras: 1,
      totalRuns: 1,
      isLegal: false,
      isWicket: false,
      extrasType: "WIDE",
      dismissalType: null,
      timestamp,
    });
  });

  it("rejects invalid match configurations, teams, innings, and delivery inputs", () => {
    const { teamA, teamB } = buildFixtureTeams();

    // Invalid match config values
    assert.throws(() => createMatchConfig({ oversPerInnings: 0 }), /oversPerInnings/);
    assert.throws(() => createMatchConfig({ oversPerInnings: 1.5 }), /oversPerInnings/);
    assert.throws(() => createMatchConfig({ maxWickets: -1 }), /maxWickets/);
    assert.throws(() => createMatchConfig({ ballsPerOver: 0 }), /ballsPerOver/);
    assert.throws(() => createMatchConfig({ inningsPerMatch: 0 }), /inningsPerMatch/);
    assert.throws(() => createMatchConfig({ format: "   " }), /format/);
    assert.throws(() => createMatchConfig({ format: "ODI" }), /oversPerInnings/);
    assert.throws(() => createMatchConfig(null), /object/);

    // Invalid match state arguments
    assert.throws(() => createMatchState({ matchId: "", teamA, teamB }), /matchId/);
    assert.throws(
      () => createMatchState({ matchId: "bad-status", teamA, teamB, status: "PAUSED" }),
      /match status/
    );
    assert.throws(
      () => createMatchState({ matchId: "same-team", teamA, teamB: { ...teamB, id: teamA.id } }),
      /different ids/
    );
    assert.throws(
      () =>
        createMatchState({
          matchId: "dup-player",
          teamA,
          teamB: { ...teamB, players: [{ id: "ind-1", name: "Clone" }] },
        }),
      /Duplicate player id/
    );
    assert.throws(
      () =>
        createMatchState({
          matchId: "bad-toss",
          teamA,
          teamB,
          battingFirstTeamId: "eng",
        }),
      /battingFirstTeamId/
    );

    // Invalid innings state arguments
    assert.throws(
      () => createInningsState({ inningsNumber: 0, battingTeam: teamA, bowlingTeam: teamB }),
      /inningsNumber/
    );
    assert.throws(
      () => createInningsState({ inningsNumber: 1, battingTeam: teamA, bowlingTeam: teamA }),
      /different teams/
    );
    assert.throws(
      () =>
        createInningsState({
          inningsNumber: 1,
          battingTeam: teamA,
          bowlingTeam: teamB,
          status: "INVALID",
        }),
      /innings status/
    );

    // Invalid delivery event arguments
    assert.throws(
      () =>
        createDeliveryEvent({
          matchId: "demo",
          inningsNumber: 1,
          seq: 1,
          overNumber: 0,
          ballNumber: 1,
          batterId: "ind-1",
          bowlerId: "aus-3",
          extrasType: "UNKNOWN_EXTRA",
        }),
      /extrasType/
    );
    assert.throws(
      () =>
        createDeliveryEvent({
          matchId: "demo",
          inningsNumber: 1,
          seq: 1,
          overNumber: 0,
          ballNumber: 1,
          batterId: "ind-1",
          bowlerId: "aus-3",
          batterRuns: -4,
        }),
      /batterRuns/
    );
  });
});
