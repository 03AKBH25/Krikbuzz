import { Server } from "socket.io";
import { CLIENT_EVENTS, SERVER_EVENTS, SOCKET_ERROR_CODES, getMatchRoomName, getMatchChatRoomName } from "./socketEvents.js";
import { SocketContractError, createMatchSnapshotService, validateMatchIdInput } from "./matchSnapshotService.js";
import { createDeliveryReplayService, validateReplayCursor } from "./deliveryReplayService.js";

function sendAck(ack, payload) {
  if (typeof ack === "function") {
    try { ack(payload); } catch { /* Client callback is no longer available. */ }
  }
}

export function createSocketServer(httpServer, options = {}) {
  if (!httpServer) throw new Error("httpServer is required to initialize Socket.IO.");
  const {
    corsOrigin = process.env.FRONTEND_URL || "http://localhost:5173",
    matchRepository,
    snapshotService = createMatchSnapshotService({ matchRepository }),
    replayService = createDeliveryReplayService({ matchRepository }),
    logger = console,
    socketAdapter = undefined,
    authService = undefined,
    chatService = undefined,
    maxConnections = Number(process.env.SOCKET_MAX_CONNECTIONS) || 2000,
    maxSubscriptionsPerSocket = Number(process.env.SOCKET_MAX_SUBSCRIPTIONS) || 8,
    maxPendingEventsPerSocket = Number(process.env.SOCKET_MAX_PENDING_EVENTS) || 256,
    maxPendingOperationsPerSocket = Number(process.env.SOCKET_MAX_PENDING_OPERATIONS) || 32,
  } = options;
  for (const [name, value] of Object.entries({ maxConnections, maxSubscriptionsPerSocket, maxPendingEventsPerSocket, maxPendingOperationsPerSocket })) {
    if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer.`);
  }
  const io = new Server(httpServer, {
    cors: { origin: corsOrigin, methods: ["GET", "POST"], credentials: true },
    // Browser WebSocket handshakes are not protected by CORS checks. Validate
    // an Origin when the browser supplies one; origin-less native clients are
    // still allowed to connect to the public spectator stream.
    allowRequest: (request, callback) => {
      const requestOrigin = request.headers.origin;
      callback(null, !requestOrigin || requestOrigin === corsOrigin);
    },
    // CVE-2026-160211 affects the currently published Engine.IO 6.6.13
    // WebSocket upgrade path. Keep real-time delivery on long polling until
    // Socket.IO publishes and we can install a patched 6.x Engine.IO release.
    transports: ["polling"],
  });
  // Adapter selection stays at the transport boundary for future shared rooms.
  if (socketAdapter) io.adapter(socketAdapter);
  let draining = false;
  const metrics = { connectionsAccepted: 0, connectionRejections: 0, eventsPublished: 0,
    eventsReplayed: 0, resyncRequired: 0, recoveryFailures: 0, broadcastLatencyMsTotal: 0,
    broadcastLatencyMsMax: 0 };

  io.use((socket, next) => {
    if (draining || io.sockets.sockets.size >= maxConnections) {
      metrics.connectionRejections += 1;
      const error = new Error(draining ? "Server is shutting down." : "Connection capacity reached.");
      error.data = { code: draining ? "SERVER_DRAINING" : "CONNECTION_LIMIT" };
      return next(error);
    }
    next();
  });
  if (authService) {
    io.use(async (socket, next) => {
      try {
        socket.data.user = await authService.authenticateRequest({ headers: socket.handshake.headers });
      } catch (error) {
        logger.error("Socket session lookup failed", error);
        socket.data.user = null;
      }
      next();
    });
  }

  function deliver(socket, stream, event) {
    if (event.seq <= stream.lastSeq) return;
    if (event.seq !== stream.lastSeq + 1) {
      socket.emit(SERVER_EVENTS.MATCH_RESYNC, { instanceId: event.instanceId });
      stream.syncing = true;
      metrics.resyncRequired += 1;
      return;
    }
    socket.emit(SERVER_EVENTS.MATCH_DELIVERY, event);
    stream.lastSeq = event.seq;
  }

  function publishDelivery(event) {
    const startedAt = Date.now();
    const room = io.sockets.adapter.rooms.get(getMatchRoomName(event.instanceId));
    if (!room) return;
    metrics.eventsPublished += 1;
    for (const socketId of room) {
      const socket = io.sockets.sockets.get(socketId);
      const stream = socket?.data.streams.get(event.instanceId);
      if (!stream) continue;
      if (stream.syncing) {
        if (stream.buffer.size >= maxPendingEventsPerSocket) {
          stream.buffer.clear();
          stream.overflowed = true;
          metrics.resyncRequired += 1;
          if (!stream.resyncNotified) {
            stream.resyncNotified = true;
            socket.emit(SERVER_EVENTS.MATCH_RESYNC, { instanceId: event.instanceId, reason: "BUFFER_LIMIT" });
          }
        } else if (!stream.overflowed) stream.buffer.set(event.seq, event);
      }
      else deliver(socket, stream, event);
    }
    const elapsed = Date.now() - startedAt;
    metrics.broadcastLatencyMsTotal += elapsed;
    metrics.broadcastLatencyMsMax = Math.max(metrics.broadcastLatencyMsMax, elapsed);
  }

  function reportError(socket, ack, error) {
    const known = error instanceof SocketContractError;
    metrics.recoveryFailures += 1;
    if (!known) logger.error("Socket operation failed", error);
    const response = {
      success: false,
      error: {
        code: known ? error.code : SOCKET_ERROR_CODES.INTERNAL_ERROR,
        message: known ? error.message : "Unable to complete match operation.",
      },
    };
    if (socket.connected) socket.emit(SERVER_EVENTS.MATCH_ERROR, response);
    sendAck(ack, response);
  }

  io.on("connection", (socket) => {
    socket.data.streams = new Map();
    socket.data.subscriptions = new Map();
    socket.data.chatSubscriptions = new Map();
    metrics.connectionsAccepted += 1;
    // Serialize join and leave requests for this socket.
    let operations = Promise.resolve();
    let pendingOperations = 0;
    async function requireCurrentSocketUser() {
      const user = authService
        ? await authService.authenticateRequest({ headers: socket.handshake.headers })
        : null;
      socket.data.user = user;
      if (!user) throw new SocketContractError("UNAUTHENTICATED", "Sign in to use match chat.");
      return user;
    }

    function enqueue(operation, ack) {
      if (pendingOperations >= maxPendingOperationsPerSocket) {
        reportError(socket, ack, new SocketContractError("OPERATION_LIMIT", "Too many pending socket operations."));
        return;
      }
      pendingOperations += 1;
      operations = operations.then(operation).catch((error) => reportError(socket, ack, error))
        .finally(() => { pendingOperations -= 1; });
    }

    socket.on(CLIENT_EVENTS.MATCH_JOIN, (payload, ack) => enqueue(async () => {
      const validation = validateMatchIdInput(payload);
      if (!validation.ok) throw new SocketContractError(validation.error.code, validation.error.message);
      const { matchId } = validation;
      if (!socket.data.subscriptions.has(matchId) && socket.data.subscriptions.size >= maxSubscriptionsPerSocket) {
        throw new SocketContractError("SUBSCRIPTION_LIMIT", "Subscription capacity reached for this connection.");
      }
      const resolved = await replayService.resolveMatch(matchId);
      const instanceId = resolved.id;
      const room = getMatchRoomName(instanceId);
      const previous = socket.data.subscriptions.get(matchId);
      const stream = { syncing: true, lastSeq: 0, buffer: new Map() };
      socket.data.streams.set(instanceId, stream);
      try {
        await socket.join(room);
        // Read the watermark only after joining the live room.
        const current = await snapshotService.getInitialSnapshot(instanceId);
        if (!socket.connected) return;
        const snapshot = { ...current, matchId };
        const requested = payload && typeof payload === "object" ? payload : {};
        let reset = false;
        if (requested.since !== undefined) {
          validateReplayCursor(requested.since);
          if (requested.instanceId !== instanceId) {
            reset = true;
          } else {
            let page = await replayService.getPage(instanceId, {
              since: requested.since, through: snapshot.lastSeq,
            });
            while (true) {
              if (!socket.connected) return;
              socket.emit(SERVER_EVENTS.MATCH_REPLAY, page);
              metrics.eventsReplayed += page.events.length;
              if (!page.hasMore) break;
              page = await replayService.getPage(instanceId, {
                since: page.nextSince, through: snapshot.lastSeq,
              });
            }
          }
        }
        if (!socket.connected) return;
        stream.lastSeq = snapshot.lastSeq;
        // Retain the Stage 6A public room label. The snapshot identifies the
        // physical instance room used internally.
        const joined = { success: true, matchId, room: getMatchRoomName(matchId) };
        socket.data.subscriptions.set(matchId, instanceId);
        if (previous && previous !== instanceId && ![...socket.data.subscriptions.values()].includes(previous)) {
          await socket.leave(getMatchRoomName(previous));
          socket.data.streams.delete(previous);
        }
        socket.emit(SERVER_EVENTS.MATCH_JOINED, joined);
        socket.emit(SERVER_EVENTS.MATCH_SNAPSHOT, { success: true, matchId, snapshot, reset });
        // Any events received while reading the snapshot or replay are now
        // covered by the watermark or delivered in sequence above it.
        stream.syncing = false;
        if (stream.overflowed) {
          socket.emit(SERVER_EVENTS.MATCH_RESYNC, { instanceId, reason: "BUFFER_LIMIT" });
          stream.syncing = true;
          stream.buffer.clear();
        }
        for (const event of [...stream.buffer.values()].sort((a, b) => a.seq - b.seq)) {
          deliver(socket, stream, event);
          if (stream.syncing) break;
        }
        if (!stream.overflowed) stream.buffer.clear();
        sendAck(ack, joined);
        // A logical generation may have changed while the join was in flight.
        // The subscription is registered before checking, so later changes
        // are covered by notifyGeneration.
        if (snapshot.logicalId === matchId && snapshot.instanceId !== matchId) {
          try {
            const latest = await replayService.resolveMatch(matchId);
            if (socket.connected && latest.id !== instanceId) {
              socket.emit(SERVER_EVENTS.MATCH_GENERATION, {
                matchId, instanceId: latest.id, generation: latest.generation,
              });
            }
          } catch (error) {
            metrics.recoveryFailures += 1;
            logger.error("Unable to check current match generation", error);
          }
        }
      } catch (error) {
        await socket.leave(room);
        socket.data.streams.delete(instanceId);
        for (const [id, subscribed] of socket.data.subscriptions) {
          if (subscribed === instanceId) socket.data.subscriptions.delete(id);
        }
        throw error;
      }
    }, ack));

    socket.on(CLIENT_EVENTS.MATCH_LEAVE, (payload, ack) => enqueue(async () => {
      const validation = validateMatchIdInput(payload);
      if (!validation.ok) throw new SocketContractError(validation.error.code, validation.error.message);
      const { matchId } = validation;
      const instanceId = socket.data.subscriptions.get(matchId);
      socket.data.subscriptions.delete(matchId);
      if (instanceId && ![...socket.data.subscriptions.values()].includes(instanceId)) {
        await socket.leave(getMatchRoomName(instanceId));
        socket.data.streams.delete(instanceId);
      }
      const left = { success: true, matchId, room: getMatchRoomName(matchId) };
      socket.emit(SERVER_EVENTS.MATCH_LEFT, left);
      sendAck(ack, left);
    }, ack));
    if (chatService) {
      socket.on(CLIENT_EVENTS.MATCH_CHAT_JOIN, (payload, ack) => enqueue(async () => {
        await requireCurrentSocketUser();
        const validation = validateMatchIdInput(payload);
        if (!validation.ok) throw new SocketContractError(validation.error.code, validation.error.message);
        const record = await chatService.resolveMatch(validation.matchId);
        const room = getMatchChatRoomName(record.id);
        const previous = socket.data.chatSubscriptions.get(validation.matchId);
        if (previous && previous !== record.id && ![...socket.data.chatSubscriptions.values()].includes(previous)) {
          await socket.leave(getMatchChatRoomName(previous));
        }
        await socket.join(room);
        socket.data.chatSubscriptions.set(validation.matchId, record.id);
        const history = await chatService.getHistory(record.id, 50);
        if (!socket.connected) return;
        socket.emit(SERVER_EVENTS.MATCH_CHAT_HISTORY, history);
        sendAck(ack, { success: true, instanceId: record.id });
      }, ack));

      socket.on(CLIENT_EVENTS.MATCH_CHAT_LEAVE, (payload, ack) => enqueue(async () => {
        const validation = validateMatchIdInput(payload);
        if (!validation.ok) throw new SocketContractError(validation.error.code, validation.error.message);
        const instanceId = socket.data.chatSubscriptions.get(validation.matchId);
        socket.data.chatSubscriptions.delete(validation.matchId);
        if (instanceId && ![...socket.data.chatSubscriptions.values()].includes(instanceId)) await socket.leave(getMatchChatRoomName(instanceId));
        sendAck(ack, { success: true });
      }, ack));

      socket.on(CLIENT_EVENTS.MATCH_CHAT_SEND, (payload, ack) => enqueue(async () => {
        const user = await requireCurrentSocketUser();
        const validation = validateMatchIdInput(payload);
        if (!validation.ok) throw new SocketContractError(validation.error.code, validation.error.message);
        const message = await chatService.createMessage({ matchId: validation.matchId, userId: user.id, text: payload?.text });
        io.to(getMatchChatRoomName(message.instanceId)).emit(SERVER_EVENTS.MATCH_CHAT_MESSAGE, message);
        sendAck(ack, { success: true, message });
      }, ack));
    }
    socket.on("error", (error) => logger.error("Socket error", error));
    socket.on("disconnect", () => {
      socket.data.streams.clear();
      socket.data.subscriptions.clear();
      socket.data.chatSubscriptions.clear();
    });
  });

  return {
    io,
    publishDelivery,
    getActiveInstanceIds() {
      return [...new Set([...io.sockets.sockets.values()]
        .flatMap((socket) => [...socket.data.streams.keys()]))];
    },
    notifyGeneration({ matchId, instanceId, generation }) {
      // Control notification only. Delivery data stays in instance rooms.
      for (const socket of io.sockets.sockets.values()) {
        if (socket.data.subscriptions.has(matchId)) {
          socket.emit(SERVER_EVENTS.MATCH_GENERATION, { matchId, instanceId, generation });
        }
      }
    },
    getRoomName: getMatchRoomName,
    getConnectedSocketCount: () => io.sockets.sockets.size,
    beginShutdown() { draining = true; },
    getMetrics() {
      return { ...metrics, activeConnections: io.sockets.sockets.size,
        activeMatchRooms: [...io.sockets.adapter.rooms.keys()].filter((name) => name.startsWith("match:")).length,
        averageBroadcastLatencyMs: metrics.eventsPublished ? metrics.broadcastLatencyMsTotal / metrics.eventsPublished : 0 };
    },
    getRoomSocketCount: (matchId) => [...io.sockets.sockets.values()].filter((socket) =>
      socket.data.subscriptions.has(matchId) ||
      [...socket.data.subscriptions.values()].includes(matchId)
    ).length,
    async close() { await io.close(); },
  };
}
