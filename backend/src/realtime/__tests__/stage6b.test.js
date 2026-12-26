import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { io as connect } from "socket.io-client";
import { createApp } from "../../app.js";
import { createMatch, recordDelivery } from "../../engine/index.js";
import { DEFAULT_DEMO_TEAMS } from "../../simulator/index.js";
import { createDeliveryReplayService, createDeliveryPublisher, createSocketServer } from "../index.js";

const quiet = { info() {}, warn() {}, error() {} };

function createStore() {
  const records = new Map();
  const rows = new Map();
  let pageHook = null;
  function addGeneration(generation) {
    const id = "demo-gen-" + generation;
    const match = createMatch({ matchId: "demo", ...DEFAULT_DEMO_TEAMS });
    records.set(id, {
      id, logicalId: "demo", generation, status: match.state.status,
      format: match.config.format, snapshot: { snapshot: match, schemaVersion: 1, version: 0, lastSeq: 0 },
    });
    rows.set(id, []);
    return id;
  }
  function append(id) {
    const record = records.get(id);
    const seq = record.snapshot.lastSeq + 1;
    const result = recordDelivery(record.snapshot.snapshot, { batterRuns: 1, seq });
    const e = result.event;
    const row = {
      seq, overNumber: e.overNumber, ballNumber: e.ballNumber,
      batter: e.batterId, bowler: e.bowlerId, batterRuns: e.batterRuns,
      extras: e.extras, totalRuns: e.totalRuns, isLegal: e.isLegal, isWicket: e.isWicket,
      extrasType: e.extrasType, dismissalType: e.dismissalType, occurredAt: e.timestamp,
      innings: { inningsNumber: e.inningsNumber }, matchState: result.match,
    };
    rows.get(id).push(row);
    record.snapshot = {
      snapshot: result.match, schemaVersion: 1, version: seq, lastSeq: seq,
    };
    return { matchId: id, lastSeq: seq };
  }
  const repository = {
    async getMatchSnapshot(id) { return structuredClone(records.get(id) ?? null); },
    async findLatestMatchByLogicalId(id) {
      const found = [...records.values()].filter((r) => r.logicalId === id)
        .sort((a, b) => b.generation - a.generation)[0];
      return structuredClone(found ?? null);
    },
    async getLatestDelivery(id, through = Infinity) {
      return structuredClone(rows.get(id).filter((r) => r.seq <= through).at(-1) ?? null);
    },
    async getDeliveryPage(id, { after, through, limit }) {
      if (pageHook) await pageHook({ id, after, through });
      return structuredClone(rows.get(id).filter((r) => r.seq > after && r.seq <= through).slice(0, limit));
    },
  };
  return { repository, addGeneration, append, setPageHook: (hook) => { pageHook = hook; } };
}

async function start(repository) {
  const server = http.createServer(createApp({ matchRepository: repository }));
  const realtime = createSocketServer(server, { matchRepository: repository, logger: quiet });
  const replay = createDeliveryReplayService({ matchRepository: repository });
  const publisher = createDeliveryPublisher({ replayService: replay, publish: realtime.publishDelivery, logger: quiet });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const clients = [];
  async function client() {
    const socket = connect(url, { transports: ["polling"], forceNew: true, reconnection: false });
    clients.push(socket);
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
    });
    return socket;
  }
  async function close() {
    for (const socket of clients) socket.disconnect();
    publisher.close();
    await realtime.close();
  }
  return { url, client, publisher, realtime, close };
}

function join(socket, payload) {
  return new Promise((resolve, reject) => {
    socket.timeout(3000).emit("match:join", payload, (error, response) =>
      error ? reject(error) : resolve(response));
  });
}

async function waitFor(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for events");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("bounded replay validates cursors and pins a persisted watermark", async () => {
  const store = createStore();
  const id = store.addGeneration(1);
  for (let i = 0; i < 4; i++) store.append(id);
  const server = await start(store.repository);
  try {
    const get = (query) => fetch(server.url + "/api/matches/demo/events?" + query);
    const first = await (await get("since=1&limit=2")).json();
    assert.deepEqual(first.events.map((e) => e.seq), [2, 3]);
    assert.equal(first.through, 4);
    assert.equal(first.hasMore, true);
    store.append(id);
    const second = await (await get("since=3&through=4&limit=2")).json();
    assert.deepEqual(second.events.map((e) => e.seq), [4]);
    assert.equal(second.hasMore, false);
    assert.equal(second.events[0].matchState.state.innings[0].score, 4);
    for (const query of ["since=-1", "since=1.5", "since=99", "limit=201", "since=2&through=1"]) {
      assert.equal((await get(query)).status, 400);
    }
    assert.equal((await fetch(server.url + "/api/matches/missing/events")).status, 404);
  } finally { await server.close(); }
});

test("spectators receive ordered committed events once, including out-of-order notifications", async () => {
  const store = createStore();
  const id = store.addGeneration(1);
  const server = await start(store.repository);
  try {
    const rssBefore = process.memoryUsage().rss;
    const cpuBefore = process.cpuUsage();
    const startedAt = performance.now();
    const clients = await Promise.all(Array.from({ length: 12 }, () => server.client()));
    assert.equal(server.realtime.getConnectedSocketCount(), 12);
    const received = clients.map(() => []);
    clients.forEach((socket, i) => socket.on("match:delivery", (e) => received[i].push(e)));
    await Promise.all(clients.map((socket) => join(socket, { matchId: "demo" })));
    clients[0].disconnect();
    await waitFor(() => server.realtime.getConnectedSocketCount() === 11);
    const first = store.append(id);
    const second = store.append(id);
    server.publisher.notify(second);
    server.publisher.notify(first);
    server.publisher.notify(second);
    await waitFor(() => received.slice(1).every((events) => events.length === 2));
    assert.equal(received[0].length, 0);
    for (const events of received.slice(1)) {
      assert.deepEqual(events.map((e) => e.seq), [1, 2]);
      assert.equal(events[1].instanceId, id);
      assert.equal(events[1].generation, 1);
      assert.equal(events[1].matchState.state.innings[0].score, 2);
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(received.slice(1).every((events) => events.length === 2));
    const cpu = process.cpuUsage(cpuBefore);
    console.info(`[socket-polling-smoke] clients=12 connected=11 deliveriesPerConnectedClient=2 duplicates=0 rssDeltaBytes=${process.memoryUsage().rss - rssBefore} cpuMs=${(cpu.user + cpu.system) / 1000} elapsedMs=${Math.round(performance.now() - startedAt)}`);
  } finally { await server.close(); }
});

test("events committed while replay is blocked are buffered after the snapshot", async () => {
  const store = createStore();
  const id = store.addGeneration(1);
  store.append(id);
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  store.setPageHook(async ({ after, through }) => {
    if (after === 0 && through === 1) { entered(); await gate; }
  });
  const server = await start(store.repository);
  try {
    const socket = await server.client();
    const messages = [];
    for (const name of ["match:replay", "match:snapshot", "match:delivery"]) {
      socket.on(name, (value) => messages.push({ name, value }));
    }
    const joining = join(socket, { matchId: "demo", instanceId: id, since: 0 });
    await started;
    server.publisher.notify(store.append(id));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(messages.length, 0);
    release();
    assert.equal((await joining).success, true);
    await waitFor(() => messages.some((m) => m.name === "match:delivery"));
    assert.deepEqual(messages.map((m) => m.name), ["match:replay", "match:snapshot", "match:delivery"]);
    assert.deepEqual(messages[0].value.events.map((e) => e.seq), [1]);
    assert.equal(messages[1].value.snapshot.lastSeq, 1);
    assert.equal(messages[2].value.seq, 2);
  } finally { release(); await server.close(); }
});

test("restart and reconnect recover missed deliveries and isolate demo generations", async () => {
  const store = createStore();
  const old = store.addGeneration(1);
  store.append(old);
  let server = await start(store.repository);
  const first = await server.client();
  let snapshot;
  first.on("match:snapshot", (value) => { snapshot = value.snapshot; });
  await join(first, { matchId: "demo" });
  await waitFor(() => snapshot);
  assert.equal(snapshot.lastSeq, 1);
  await server.close();
  store.append(old);
  server = await start(store.repository);
  try {
    const reconnect = await server.client();
    const replayed = [];
    reconnect.on("match:replay", (page) => replayed.push(...page.events));
    await join(reconnect, { matchId: "demo", instanceId: old, since: 1 });
    assert.deepEqual(replayed.map((e) => e.seq), [2]);
    let generationNotice;
    reconnect.on("match:generation", (event) => { generationNotice = event; });
    const current = store.addGeneration(2);
    server.realtime.notifyGeneration({ matchId: "demo", instanceId: current, generation: 2 });
    await waitFor(() => generationNotice);
    assert.equal(generationNotice.instanceId, current);
    const spectator = await server.client();
    const events = [];
    spectator.on("match:delivery", (event) => events.push(event));
    let reset;
    spectator.on("match:snapshot", (value) => { reset = value; });
    await join(spectator, { matchId: "demo", instanceId: old, since: 2 });
    await waitFor(() => reset);
    assert.equal(reset.reset, true);
    assert.equal(reset.snapshot.instanceId, current);
    server.publisher.notify(store.append(old));
    server.publisher.notify(store.append(current));
    await waitFor(() => events.length === 1);
    assert.equal(events[0].instanceId, current);
    assert.equal(events[0].seq, 1);
  } finally { await server.close(); }
});
