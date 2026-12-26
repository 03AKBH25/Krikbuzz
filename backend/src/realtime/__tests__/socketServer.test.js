import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { io as createSocketClient } from "socket.io-client";
import { createApp } from "../../app.js";
import { createMatch, recordDelivery } from "../../engine/index.js";
import { createMatchRepository } from "../../persistence/index.js";
import {
  CLIENT_EVENTS,
  SERVER_EVENTS,
  SOCKET_ERROR_CODES,
  createSocketServer,
} from "../index.js";

function createTestMatchData({ matchId = "demo", logicalId = "demo", generation = 1, deliverOne = true } = {}) {
  let match = createMatch({
    matchId: logicalId,
    config: { oversPerInnings: 2, ballsPerOver: 6, maxWickets: 2 },
    teamA: {
      id: "ind",
      name: "India",
      shortName: "IND",
      players: [
        { id: "ind-1", name: "R. Sharma", role: "BATTER" },
        { id: "ind-2", name: "S. Gill", role: "BATTER" },
        { id: "ind-3", name: "V. Kohli", role: "BATTER" },
      ],
    },
    teamB: {
      id: "aus",
      name: "Australia",
      shortName: "AUS",
      players: [
        { id: "aus-1", name: "P. Cummins", role: "BOWLER" },
        { id: "aus-2", name: "M. Starc", role: "BOWLER" },
        { id: "aus-3", name: "A. Zampa", role: "BOWLER" },
      ],
    },
  });

  let deliveryResult = null;
  const deliveryInput = {
    batterRuns: 4,
    seq: 1,
    timestamp: "2026-12-26T17:15:00.000Z",
  };

  if (deliverOne) {
    deliveryResult = recordDelivery(match, deliveryInput);
    match = deliveryResult.match;
  }

  return { matchId, logicalId, generation, match, deliveryResult, deliveryInput };
}

function createFakePrismaForRealtime() {
  let state = {
    matches: new Map(),
    innings: new Map(),
    deliveries: new Map(),
    snapshots: new Map(),
  };
  let idCounter = 1;
  let failNextQuery = false;

  const nextId = (prefix) => {
    const id = `${prefix}-${idCounter}`;
    idCounter += 1;
    return id;
  };

  const hydrateMatch = (row, include) => {
    if (!row) return null;
    const out = structuredClone(row);
    if (include?.snapshot) {
      const snap = state.snapshots.get(row.id);
      out.snapshot = snap ? structuredClone(snap) : null;
    }
    if (include?.innings) {
      out.innings = [...state.innings.values()]
        .filter((inn) => inn.matchId === row.id)
        .sort((a, b) => a.inningsNumber - b.inningsNumber)
        .map((inn) => structuredClone(inn));
    }
    return out;
  };

  const buildTx = (db) => ({
    match: {
      async create({ data }) {
        const row = { ...data, completedAt: data.completedAt ?? null };
        db.matches.set(row.id, row);
        return row;
      },
      async update({ where, data }) {
        const existing = db.matches.get(where.id);
        const updated = { ...existing, ...data };
        db.matches.set(where.id, updated);
        return updated;
      },
    },
    innings: {
      async create({ data }) {
        const row = { id: nextId("inn"), ...data };
        db.innings.set(row.id, row);
        return row;
      },
      async findUnique({ where }) {
        const { matchId, inningsNumber } = where.matchId_inningsNumber;
        for (const inn of db.innings.values()) {
          if (inn.matchId === matchId && inn.inningsNumber === inningsNumber) {
            return inn;
          }
        }
        return null;
      },
      async update({ where, data }) {
        const existing = db.innings.get(where.id);
        const updated = { ...existing, ...data };
        db.innings.set(where.id, updated);
        return updated;
      },
    },
    delivery: {
      async create({ data }) {
        const row = { id: nextId("del"), ...data };
        db.deliveries.set(row.id, row);
        return row;
      },
    },
    matchSnapshot: {
      async create({ data }) {
        const row = { id: nextId("snap"), ...data };
        db.snapshots.set(row.matchId, row);
        return row;
      },
      async updateMany({ where, data }) {
        const existing = db.snapshots.get(where.matchId);
        if (!existing || existing.version !== where.version) return { count: 0 };
        db.snapshots.set(where.matchId, { ...existing, ...data });
        return { count: 1 };
      },
    },
  });

  return {
    setFailNextQuery(val) {
      failNextQuery = val;
    },
    async $transaction(fn) {
      const staged = structuredClone(state);
      const result = await fn(buildTx(staged));
      state = staged;
      return result;
    },
    match: {
      async findUnique({ where, include }) {
        if (failNextQuery) {
          failNextQuery = false;
          throw new Error("Simulated DB failure");
        }
        return hydrateMatch(state.matches.get(where.id), include);
      },
      async findFirst({ where, orderBy, include }) {
        if (failNextQuery) {
          failNextQuery = false;
          throw new Error("Simulated DB failure");
        }
        let rows = [...state.matches.values()].filter((row) =>
          where?.logicalId ? row.logicalId === where.logicalId : true
        );
        if (orderBy?.generation === "desc") {
          rows.sort((a, b) => b.generation - a.generation);
        }
        return hydrateMatch(rows[0] ?? null, include);
      },
    },
    delivery: {
      async findFirst({ where, orderBy }) {
        const rows = [...state.deliveries.values()].filter((d) =>
          where?.matchId ? d.matchId === where.matchId : true
        );
        if (orderBy?.seq === "desc") {
          rows.sort((a, b) => b.seq - a.seq);
        }
        return rows[0] ? structuredClone(rows[0]) : null;
      },
    },
  };
}

function onceEvent(socket, eventName) {
  return new Promise((resolve) => {
    socket.once(eventName, resolve);
  });
}

function connectClient(baseUrl, options = {}) {
  return new Promise((resolve, reject) => {
    const client = createSocketClient(baseUrl, {
      transports: ["polling"],
      forceNew: true,
      reconnection: false,
      ...options,
    });
    client.once("connect", () => resolve(client));
    client.once("connect_error", (error) => {
      client.close();
      reject(error);
    });
  });
}

function emitAck(client, eventName, payload) {
  return new Promise((resolve) => client.emit(eventName, payload, resolve));
}

const silentLogger = {
  info() {},
  warn() {},
  error() {},
};

describe("Stage 6A: Socket.IO infrastructure, match rooms, and initial snapshots", () => {
  const activeServers = [];
  const activeClients = [];

  async function setupTestServer({ seedDemo = true, seedSecondMatch = false, authService, chatService } = {}) {
    const prisma = createFakePrismaForRealtime();
    const repo = createMatchRepository(prisma);

    if (seedDemo) {
      const demo = createTestMatchData({
        matchId: "demo-gen-1",
        logicalId: "demo",
        generation: 1,
        deliverOne: false,
      });
      await repo.createNextGeneration({
        logicalId: "demo",
        matchId: "demo-gen-1",
        generation: 1,
        match: demo.match,
      });
      const input = { batterRuns: 4, seq: 1, timestamp: "2026-12-26T17:15:00.000Z" };
      const res = recordDelivery(demo.match, input);
      await repo.commitDelivery({
        matchId: "demo-gen-1",
        expectedVersion: 0,
        match: res.match,
        deliveryResult: res,
        deliveryInput: input,
      });
    }

    if (seedSecondMatch) {
      const second = createTestMatchData({
        matchId: "ind-aus-2",
        logicalId: "ind-aus-2",
        generation: 1,
        deliverOne: false,
      });
      await repo.createMatchInstance({
        matchId: "ind-aus-2",
        logicalId: "ind-aus-2",
        generation: 1,
        match: second.match,
      });
    }

    const httpServer = http.createServer(createApp({ matchRepository: repo }));
    const realtime = createSocketServer(httpServer, {
      corsOrigin: "http://localhost:5173",
      matchRepository: repo,
      logger: silentLogger,
      authService,
      chatService,
    });

    await new Promise((resolve) => {
      httpServer.listen(0, "127.0.0.1", resolve);
    });

    const address = httpServer.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    activeServers.push({ httpServer, realtime });

    return { baseUrl, prisma, repo, realtime, httpServer };
  }

  afterEach(async () => {
    while (activeClients.length > 0) {
      const client = activeClients.pop();
      if (client.connected) {
        client.disconnect();
      } else {
        client.close();
      }
    }
    while (activeServers.length > 0) {
      const { realtime, httpServer } = activeServers.pop();
      await realtime.close();
      if (httpServer.listening) {
        await new Promise((resolve) => httpServer.close(resolve));
      }
    }
  });

  it("connects multiple clients simultaneously, tracks count, and handles disconnection", async () => {
    const { baseUrl, realtime } = await setupTestServer();

    const c1 = await connectClient(baseUrl);
    const c2 = await connectClient(baseUrl);
    activeClients.push(c1, c2);

    assert.equal(c1.connected, true);
    assert.equal(c2.connected, true);
    assert.equal(realtime.getConnectedSocketCount(), 2);

    const disconnectPromise = new Promise((resolve) => {
      setTimeout(resolve, 30);
    });
    c1.disconnect();
    await disconnectPromise;

    assert.equal(realtime.getConnectedSocketCount(), 1);
  });

  it("keeps existing Express REST API (/api/health) working alongside Socket.IO", async () => {
    const { baseUrl } = await setupTestServer();

    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { status: "ok" });
  });

  it("serves the persisted REST snapshot and rejects invalid match IDs before repository access", async () => {
    const { baseUrl } = await setupTestServer();
    const snapshotResponse = await fetch(`${baseUrl}/api/matches/demo`);
    assert.equal(snapshotResponse.status, 200);
    const snapshot = await snapshotResponse.json();
    assert.equal(snapshot.instanceId, "demo-gen-1");
    assert.equal(snapshot.lastSeq, 1);
    assert.equal(snapshot.currentInnings.score, 4);

    const invalidResponse = await fetch(`${baseUrl}/api/matches/bad.id`);
    assert.equal(invalidResponse.status, 400);
    assert.equal((await invalidResponse.json()).error.code, "INVALID_MATCH_ID");
  });

  it("joins an existing match room, delivers initial snapshot only to the requesting socket, and supports repeated joins", async () => {
    const { baseUrl, realtime } = await setupTestServer({ seedDemo: true, seedSecondMatch: true });

    const c1 = await connectClient(baseUrl);
    const c2 = await connectClient(baseUrl);
    activeClients.push(c1, c2);

    // c2 joins ind-aus-2 so it must NOT receive c1's snapshot for demo
    const c2SnapshotPromise = onceEvent(c2, SERVER_EVENTS.MATCH_SNAPSHOT);
    c2.emit(CLIENT_EVENTS.MATCH_JOIN, { matchId: "ind-aus-2" });
    await c2SnapshotPromise;

    let c2ReceivedExtraSnapshot = false;
    c2.on(SERVER_EVENTS.MATCH_SNAPSHOT, () => {
      c2ReceivedExtraSnapshot = true;
    });

    const joinedPromise = onceEvent(c1, SERVER_EVENTS.MATCH_JOINED);
    const snapshotPromise = onceEvent(c1, SERVER_EVENTS.MATCH_SNAPSHOT);
    c1.emit(CLIENT_EVENTS.MATCH_JOIN, { matchId: "demo" });

    const [joined, snapshotEvent] = await Promise.all([joinedPromise, snapshotPromise]);

    assert.deepEqual(joined, {
      success: true,
      matchId: "demo",
      room: "match:demo",
    });
    assert.equal(snapshotEvent.success, true);
    assert.equal(snapshotEvent.matchId, "demo");
    assert.equal(snapshotEvent.snapshot.instanceId, "demo-gen-1");
    assert.equal(snapshotEvent.snapshot.lastSeq, 1);
    assert.equal(snapshotEvent.snapshot.currentInnings.score, 4);
    assert.equal(snapshotEvent.snapshot.latestDelivery.batterRuns, 4);
    assert.equal(realtime.getRoomSocketCount("demo"), 1);
    assert.equal(c2ReceivedExtraSnapshot, false);

    // Repeated join does not duplicate room membership
    const repeatJoined = onceEvent(c1, SERVER_EVENTS.MATCH_JOINED);
    c1.emit(CLIENT_EVENTS.MATCH_JOIN, { matchId: "demo" });
    await repeatJoined;
    assert.equal(realtime.getRoomSocketCount("demo"), 1);
  });

  it("rejects nonexistent, missing, and invalid match IDs without joining any room", async () => {
    const { baseUrl, realtime } = await setupTestServer({ seedDemo: true });

    const client = await connectClient(baseUrl);
    activeClients.push(client);

    const testCases = [
      { payload: { matchId: "nonexistent" }, expectedCode: SOCKET_ERROR_CODES.MATCH_NOT_FOUND },
      { payload: {}, expectedCode: SOCKET_ERROR_CODES.MISSING_MATCH_ID },
      { payload: { matchId: "   " }, expectedCode: SOCKET_ERROR_CODES.MISSING_MATCH_ID },
      { payload: { matchId: "../etc/passwd" }, expectedCode: SOCKET_ERROR_CODES.INVALID_MATCH_ID },
      { payload: { matchId: 12345 }, expectedCode: SOCKET_ERROR_CODES.INVALID_MATCH_ID },
    ];

    for (const tc of testCases) {
      const errPromise = onceEvent(client, SERVER_EVENTS.MATCH_ERROR);
      client.emit(CLIENT_EVENTS.MATCH_JOIN, tc.payload);
      const err = await errPromise;

      assert.equal(err.success, false);
      assert.equal(err.error.code, tc.expectedCode);
      assert.equal(typeof err.error.message, "string");
    }

    assert.equal(realtime.getRoomSocketCount("nonexistent"), 0);
  });

  it("allows leaving a match room without affecting another client's membership", async () => {
    const { baseUrl, realtime } = await setupTestServer({ seedDemo: true });

    const c1 = await connectClient(baseUrl);
    const c2 = await connectClient(baseUrl);
    activeClients.push(c1, c2);

    const j1 = onceEvent(c1, SERVER_EVENTS.MATCH_JOINED);
    const j2 = onceEvent(c2, SERVER_EVENTS.MATCH_JOINED);
    c1.emit(CLIENT_EVENTS.MATCH_JOIN, { matchId: "demo" });
    c2.emit(CLIENT_EVENTS.MATCH_JOIN, { matchId: "demo" });
    await Promise.all([j1, j2]);

    assert.equal(realtime.getRoomSocketCount("demo"), 2);

    const leftPromise = onceEvent(c1, SERVER_EVENTS.MATCH_LEFT);
    c1.emit(CLIENT_EVENTS.MATCH_LEAVE, { matchId: "demo" });
    const leftPayload = await leftPromise;

    assert.deepEqual(leftPayload, {
      success: true,
      matchId: "demo",
      room: "match:demo",
    });
    assert.equal(realtime.getRoomSocketCount("demo"), 1);
  });

  it("handles snapshot retrieval failures safely without exposing internal stack traces", async () => {
    const { baseUrl, prisma, realtime } = await setupTestServer({ seedDemo: true });

    const client = await connectClient(baseUrl);
    activeClients.push(client);

    prisma.setFailNextQuery(true);
    const errPromise = onceEvent(client, SERVER_EVENTS.MATCH_ERROR);
    client.emit(CLIENT_EVENTS.MATCH_JOIN, { matchId: "demo" });
    const errPayload = await errPromise;

    assert.equal(errPayload.success, false);
    assert.equal(errPayload.error.code, SOCKET_ERROR_CODES.SNAPSHOT_UNAVAILABLE);
    assert.equal(errPayload.error.message, "Unable to retrieve match snapshot.");
    assert.equal(realtime.getRoomSocketCount("demo"), 0);
  });

  it("rejects browser transport requests from an unconfigured origin", async () => {
    const { baseUrl } = await setupTestServer();
    await assert.rejects(
      connectClient(baseUrl, { extraHeaders: { Origin: "https://attacker.example" } }),
      /websocket error|xhr poll error|connection error/i
    );
  });

  it("keeps the vulnerable WebSocket transport disabled until Engine.IO is patched", async () => {
    const { baseUrl } = await setupTestServer();
    await assert.rejects(
      connectClient(baseUrl, { transports: ["websocket"] }),
      /websocket error|xhr poll error|connection error/i
    );
  });

  it("rechecks the session before each chat operation so logout revokes existing sockets", async () => {
    const activeTokens = new Set(["valid-session"]);
    const createdMessages = [];
    const authService = {
      async authenticateRequest(request) {
        const cookie = request.headers?.cookie ?? "";
        return cookie.includes("krikbuzz_session=valid-session") && activeTokens.has("valid-session")
          ? { id: "user-1", name: "Fan", role: "FAN" }
          : null;
      },
    };
    const chatService = {
      async resolveMatch() { return { id: "demo-gen-1", logicalId: "demo", generation: 1 }; },
      async getHistory() { return { matchId: "demo", instanceId: "demo-gen-1", messages: [] }; },
      async createMessage(message) { createdMessages.push(message); return { ...message, id: "chat-1", instanceId: "demo-gen-1" }; },
    };
    const { baseUrl } = await setupTestServer({ authService, chatService });
    const client = await connectClient(baseUrl, { extraHeaders: { Cookie: "krikbuzz_session=valid-session" } });
    const spectator = await connectClient(baseUrl, { extraHeaders: { Cookie: "krikbuzz_session=valid-session" } });
    activeClients.push(client, spectator);

    const joined = await emitAck(client, CLIENT_EVENTS.MATCH_CHAT_JOIN, { matchId: "demo" });
    const spectatorJoined = await emitAck(spectator, CLIENT_EVENTS.MATCH_CHAT_JOIN, { matchId: "demo" });
    assert.equal(joined.success, true);
    assert.equal(spectatorJoined.success, true);
    const receivedMessage = onceEvent(spectator, SERVER_EVENTS.MATCH_CHAT_MESSAGE);
    const firstSend = await emitAck(client, CLIENT_EVENTS.MATCH_CHAT_SEND, { matchId: "demo", text: "Live chat works" });
    assert.equal(firstSend.success, true);
    assert.equal((await receivedMessage).text, "Live chat works");
    assert.equal(createdMessages.length, 1);
    activeTokens.clear();

    const sent = await emitAck(client, CLIENT_EVENTS.MATCH_CHAT_SEND, { matchId: "demo", text: "Still signed in?" });
    assert.equal(sent.success, false);
    assert.equal(sent.error.code, "UNAUTHENTICATED");
    assert.equal(createdMessages.length, 1);
  });
});
