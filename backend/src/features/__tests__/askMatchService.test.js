import { test } from "node:test";
import assert from "node:assert/strict";
import { createAskMatchService } from "../askMatchService.js";

function response(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return payload; } };
}

function createService(fetchImpl, overrides = {}) {
  return createAskMatchService({
    snapshotService: { async getInitialSnapshot() {
      return { matchId: "demo", instanceId: "demo-gen-1", generation: 1, status: "LIVE", format: "T20", lastSeq: 0,
        teams: { teamA: { name: "North" }, teamB: { name: "South" } }, currentInnings: null, result: null };
    } },
    replayService: { async getPage() { return { events: [] }; } },
    apiKey: "test-key",
    fetchImpl,
    ...overrides,
  });
}

test("Ask the Match sends persisted match context to Gemini and returns a non-authoritative answer", async () => {
  let request;
  const service = createAskMatchService({
    snapshotService: { async getInitialSnapshot() {
      return { matchId: "demo", instanceId: "demo-gen-3", generation: 3, status: "LIVE", format: "T20", lastSeq: 12,
        teams: { teamA: { name: "North" }, teamB: { name: "South" } },
        currentInnings: { score: 42, wickets: 1, overs: "5.0", striker: { id: "b1", name: "A. Batter" }, currentBowler: { id: "p1", name: "C. Bowler" } },
        matchState: { config: { ballsPerOver: 6 }, state: {
          currentInningsNumber: 1,
          teams: { teamA: { id: "north", name: "North", players: [{ id: "b1", name: "A. Batter" }, { id: "b2", name: "B. Batter" }] }, teamB: { id: "south", name: "South", players: [{ id: "p1", name: "C. Bowler" }] } },
          innings: [{ inningsNumber: 1, status: "LIVE", battingTeamId: "north", bowlingTeamId: "south", score: 42, wickets: 1, legalBalls: 30, target: null, strikerId: "b1", nonStrikerId: "b2", battingStats: { b1: { runs: 30, ballsFaced: 20, fours: 4, sixes: 1, isOut: false, dismissalType: null }, b2: { runs: 12, ballsFaced: 10, fours: 1, sixes: 0, isOut: false, dismissalType: null } }, bowlingStats: { p1: { legalBalls: 30, runsConceded: 42, wickets: 1, wides: 0, noBalls: 0 } } }],
        } }, result: null };
    } },
    replayService: { async getPage(instanceId, range) {
      assert.equal(instanceId, "demo-gen-3");
      assert.equal(range.since, 0);
      assert.equal(range.through, 12);
      return { events: [{ seq: 12, delivery: { totalRuns: 4, commentary: "Driven for four" } }] };
    } },
    apiKey: "test-secret",
    model: "gemini-3.5-flash-lite",
    fetchImpl: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return response({ steps: [{ type: "model_output", content: [{ type: "text", text: "The latest ball added four." }] }] });
    },
  });

  const result = await service.ask({ matchId: "demo", userId: "user-1", question: "What happened on the latest ball?" });

  assert.equal(request.url, "https://generativelanguage.googleapis.com/v1beta/interactions");
  assert.equal(request.options.headers["x-goog-api-key"], "test-secret");
  assert.equal("Authorization" in request.options.headers, false);
  assert.equal(request.body.model, "gemini-3.5-flash-lite");
  assert.match(request.body.system_instruction, /Never invent match statistics/);
  assert.equal(request.body.generation_config.max_output_tokens, 350);
  assert.match(request.body.input, /demo-gen-3/);
  assert.match(request.body.input, /A\. Batter/);
  assert.match(request.body.input, /"runs":30/);
  assert.match(request.body.input, /"wickets":1/);
  assert.match(request.body.input, /Driven for four/);
  assert.match(request.body.input, /What happened on the latest ball\?/);
  assert.equal(result.answer, "The latest ball added four.");
  assert.equal(result.authoritative, false);
  assert.equal(result.instanceId, "demo-gen-3");
  assert.equal(result.generation, 3);
});

test("Ask the Match reports missing Gemini configuration without calling the provider", async () => {
  const service = createAskMatchService({
    snapshotService: {}, replayService: {}, apiKey: "",
    fetchImpl: async () => { throw new Error("must not call provider"); },
  });
  await assert.rejects(service.ask({ matchId: "demo", userId: "user-1", question: "What is the score?" }), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, "AI_NOT_CONFIGURED");
    assert.match(error.message, /GEMINI_API_KEY/);
    return true;
  });
});

test("Ask the Match safely handles invalid Gemini credentials", async () => {
  const invalidKey400 = { ok: false, status: 400, async json() { return { error: { status: "INVALID_ARGUMENT", message: "API key not valid. Do not leak this detail." } }; } };
  for (const providerResponse of [response({}, 403), invalidKey400]) {
    await assert.rejects(createService(async () => providerResponse).ask({ matchId: "demo", userId: `fan-auth-${providerResponse.status}`, question: "What is the score?" }), (error) => {
      assert.equal(error.status, 502);
      assert.equal(error.code, "AI_PROVIDER_AUTHENTICATION");
      assert.match(error.message, /GEMINI_API_KEY/);
      assert.equal(error.message.includes("Do not leak"), false);
      return true;
    });
  }
});

test("Ask the Match maps provider rate limits, failures, and timeouts to safe errors", async () => {
  const cases = [
    [async () => response({}, 429), "AI_PROVIDER_RATE_LIMITED", 429],
    [async () => response({}, 500), "AI_PROVIDER_ERROR", 502],
    [async () => { const error = new Error("private provider detail"); error.name = "TimeoutError"; throw error; }, "AI_TIMEOUT", 504],
    [async () => { throw new Error("private network detail"); }, "AI_UNAVAILABLE", 502],
  ];
  for (const [fetchImpl, code, status] of cases) {
    await assert.rejects(createService(fetchImpl).ask({ matchId: "demo", userId: `fan-${code}`, question: "What is the score?" }), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(error.message.includes("private"), false);
      return true;
    });
  }
});

test("Ask the Match rejects unreadable or malformed Gemini responses", async () => {
  const unreadable = createService(async () => ({ ok: true, status: 200, async json() { throw new Error("provider body"); } }));
  await assert.rejects(unreadable.ask({ matchId: "demo", userId: "fan-json", question: "What is the score?" }), (error) => error.code === "AI_INVALID_RESPONSE");

  const malformed = createService(async () => response({ steps: [{ type: "model_output", content: [{ type: "image", text: 5 }] }] }));
  await assert.rejects(malformed.ask({ matchId: "demo", userId: "fan-shape", question: "What is the score?" }), (error) => error.code === "AI_EMPTY_RESPONSE");
});

test("Ask the Match limits each user to six provider requests per minute", async () => {
  let calls = 0;
  const service = createService(async () => {
    calls += 1;
    return response({ steps: [{ type: "model_output", content: [{ type: "text", text: "Current score is unavailable in this test context." }] }] });
  });
  for (let index = 0; index < 6; index += 1) await service.ask({ matchId: "demo", userId: "fan-limit", question: "What is the score?" });
  await assert.rejects(service.ask({ matchId: "demo", userId: "fan-limit", question: "What is the score?" }), (error) => error.code === "AI_RATE_LIMITED");
  assert.equal(calls, 6);
});
