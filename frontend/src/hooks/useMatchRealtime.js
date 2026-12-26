import { useEffect, useRef, useState } from "react";
import { io } from "socket.io-client";
import { getMatchCenter } from "../lib/api.js";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL?.replace(/\/+$/, "");
const MAX_PENDING_REPLAY_EVENTS = 1000;
const MAX_VISIBLE_DELIVERIES = 60;

function appendUnique(current, incoming, instanceId) {
  const next = new Map(current.map((event) => [`${event.instanceId}:${event.seq}`, event]));
  for (const event of incoming) {
    if (event.instanceId === instanceId) next.set(`${event.instanceId}:${event.seq}`, event);
  }
  return [...next.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_VISIBLE_DELIVERIES);
}

function findPlayer(team, playerId) {
  const player = team?.players?.find((entry) => entry.id === playerId);
  return player ? { id: player.id, name: player.name, role: player.role ?? null } : playerId ? { id: playerId, name: playerId, role: null } : null;
}

function snapshotFromEvent(previous, event) {
  const matchState = event.matchState;
  if (!matchState?.state || !Array.isArray(matchState.state.innings)) return null;
  const state = matchState.state;
  const rawInnings = state.innings.find((item) => item.inningsNumber === state.currentInningsNumber);
  if (!rawInnings) return null;
  const teamA = state.teams?.teamA;
  const teamB = state.teams?.teamB;
  const batting = teamA?.id === rawInnings.battingTeamId ? teamA : teamB;
  const bowling = teamA?.id === rawInnings.bowlingTeamId ? teamA : teamB;
  const ballsPerOver = matchState.config?.ballsPerOver ?? 6;
  return {
    ...previous,
    status: state.status,
    currentInningsNumber: state.currentInningsNumber,
    result: state.result ?? null,
    lastSeq: event.seq,
    version: event.seq,
    matchState,
    teams: {
      teamA: teamA ? { id: teamA.id, name: teamA.name, shortName: teamA.shortName ?? null } : previous.teams.teamA,
      teamB: teamB ? { id: teamB.id, name: teamB.name, shortName: teamB.shortName ?? null } : previous.teams.teamB,
    },
    currentInnings: {
      ...(previous.currentInnings ?? {}),
      inningsNumber: rawInnings.inningsNumber,
      status: rawInnings.status,
      battingTeam: batting ? { id: batting.id, name: batting.name, shortName: batting.shortName ?? null } : previous.currentInnings?.battingTeam,
      bowlingTeam: bowling ? { id: bowling.id, name: bowling.name, shortName: bowling.shortName ?? null } : previous.currentInnings?.bowlingTeam,
      score: rawInnings.score,
      wickets: rawInnings.wickets,
      legalBalls: rawInnings.legalBalls,
      overs: `${Math.floor(rawInnings.legalBalls / ballsPerOver)}.${rawInnings.legalBalls % ballsPerOver}`,
      currentOver: rawInnings.currentOver,
      currentOverLegalBalls: rawInnings.currentOverLegalBalls,
      target: rawInnings.target ?? null,
      striker: findPlayer(batting, rawInnings.strikerId),
      nonStriker: findPlayer(batting, rawInnings.nonStrikerId),
      currentBowler: findPlayer(bowling, rawInnings.currentBowlerId),
      extras: rawInnings.extras ? { ...rawInnings.extras } : null,
    },
  };
}

export function useMatchRealtime(matchId, initialData, authenticated) {
  const [data, setData] = useState(initialData);
  const [connectionState, setConnectionState] = useState("connecting");
  const [chat, setChat] = useState({ status: authenticated ? "connecting" : "signed-out", messages: [], error: null });
  const socketRef = useRef(null);
  const cursorRef = useRef(initialData.snapshot.lastSeq ?? 0);
  const instanceRef = useRef(initialData.snapshot.instanceId);
  const generationRef = useRef(initialData.snapshot.generation);
  const dataRef = useRef(initialData);
  const pendingReplayRef = useRef(new Map());
  const recoveringRef = useRef(false);

  useEffect(() => {
    dataRef.current = initialData;
    cursorRef.current = initialData.snapshot.lastSeq ?? 0;
    instanceRef.current = initialData.snapshot.instanceId;
    generationRef.current = initialData.snapshot.generation;
    pendingReplayRef.current.clear();
    setData(initialData);
    setChat({ status: authenticated ? "connecting" : "signed-out", messages: [], error: null });
  }, [initialData, authenticated]);

  useEffect(() => {
    if (!API_BASE_URL) return undefined;
    const socket = io(API_BASE_URL, { transports: ["polling"], withCredentials: true, reconnection: true, reconnectionAttempts: Infinity });
    socketRef.current = socket;
    let disposed = false;
    let refreshing = false;

    const join = () => {
      if (!socket.connected || disposed) return;
      recoveringRef.current = true;
      pendingReplayRef.current.clear();
      setConnectionState("syncing");
      socket.emit("match:join", {
        matchId,
        instanceId: instanceRef.current,
        since: cursorRef.current,
      });
    };

    const refreshFromSource = async () => {
      if (refreshing || disposed) return;
      refreshing = true;
      setConnectionState("syncing");
      try {
        const next = await getMatchCenter(matchId);
        if (disposed) return;
        dataRef.current = next;
        instanceRef.current = next.snapshot.instanceId;
        generationRef.current = next.snapshot.generation;
        cursorRef.current = next.snapshot.lastSeq ?? 0;
        pendingReplayRef.current.clear();
        setData(next);
        if (socket.connected) join();
      } catch (error) {
        if (!disposed) setConnectionState(error.message || "recovery-error");
      } finally {
        refreshing = false;
      }
    };

    const onConnect = () => join();
    const onDisconnect = () => {
      setConnectionState("reconnecting");
      if (authenticated) setChat((previous) => ({ ...previous, status: "connecting" }));
    };
    const onConnectError = () => {
      setConnectionState("reconnecting");
      if (authenticated) setChat((previous) => ({ ...previous, status: "connecting" }));
    };
    const onReplay = (page) => {
      if (!page || page.instanceId !== instanceRef.current) return;
      for (const event of page.events ?? []) {
        if (event.seq <= cursorRef.current) continue;
        pendingReplayRef.current.set(event.seq, event);
        if (pendingReplayRef.current.size > MAX_PENDING_REPLAY_EVENTS) {
          pendingReplayRef.current.clear();
          void refreshFromSource();
          return;
        }
      }
    };

    const onSnapshot = ({ snapshot, reset }) => {
      if (!snapshot || disposed) return;
      const generationChanged = instanceRef.current !== snapshot.instanceId || generationRef.current !== snapshot.generation;
      const from = cursorRef.current;
      const through = snapshot.lastSeq ?? 0;
      if (!generationChanged && through < from) {
        void refreshFromSource();
        return;
      }
      const replay = [...pendingReplayRef.current.values()].filter((event) => event.seq <= through).sort((a, b) => a.seq - b.seq);
      let expected = from + 1;
      let complete = true;
      if (!generationChanged && through > from) {
        for (const event of replay) {
          if (event.seq !== expected) { complete = false; break; }
          expected += 1;
        }
        if (expected - 1 !== through) complete = false;
      }
      pendingReplayRef.current.clear();
      if (!generationChanged && !complete) {
        setConnectionState("recovering");
        void refreshFromSource();
        return;
      }

      const nextSnapshot = { ...snapshot, matchId, reset: Boolean(reset) };
      if (generationChanged && authenticated) setChat({ status: "connecting", messages: [], error: null });
      const nextDeliveries = generationChanged
        ? appendUnique([], replay, snapshot.instanceId)
        : appendUnique(dataRef.current.deliveries, replay, snapshot.instanceId);
      const next = { snapshot: nextSnapshot, deliveries: nextDeliveries };
      dataRef.current = next;
      instanceRef.current = snapshot.instanceId;
      generationRef.current = snapshot.generation;
      cursorRef.current = through;
      recoveringRef.current = false;
      setData(next);
      setConnectionState("connected");
      if (authenticated) {
        socket.emit("match:chat:join", { matchId }, (response) => {
          if (!response?.success && !disposed) setChat((previous) => ({ ...previous, status: "error", error: response?.error?.message || "Unable to open match chat." }));
        });
      }
    };

    const onDelivery = (event) => {
      if (!event || disposed) return;
      if (event.instanceId !== instanceRef.current || event.generation !== generationRef.current) {
        void refreshFromSource();
        return;
      }
      if (event.seq <= cursorRef.current) return;
      if (event.seq !== cursorRef.current + 1) {
        if (!recoveringRef.current) join();
        return;
      }
      const projected = snapshotFromEvent(dataRef.current.snapshot, event);
      if (!projected) {
        void refreshFromSource();
        return;
      }
      const next = {
        snapshot: projected,
        deliveries: appendUnique(dataRef.current.deliveries, [event], event.instanceId),
      };
      cursorRef.current = event.seq;
      dataRef.current = next;
      setData(next);
    };

    const onGeneration = ({ instanceId, generation }) => {
      if (!instanceId || (instanceId === instanceRef.current && generation === generationRef.current)) return;
      recoveringRef.current = true;
      setConnectionState("new-generation");
      if (authenticated) setChat({ status: "connecting", messages: [], error: null });
      void refreshFromSource();
    };

    const onResync = () => {
      if (!recoveringRef.current) join();
    };
    const onError = (response) => {
      const code = response?.error?.code;
      const chatError = code === "UNAUTHENTICATED" || response?.error?.message?.toLowerCase().includes("chat");
      if (code === "UNAUTHENTICATED") setChat((previous) => ({ ...previous, status: "signed-out", error: "Sign in to join match chat." }));
      else if (response?.error?.message?.toLowerCase().includes("chat")) setChat((previous) => ({ ...previous, status: "error", error: response.error.message }));
      if (code === "MATCH_NOT_FOUND") setConnectionState("match-unavailable");
      else if (code === "SNAPSHOT_UNAVAILABLE" || code === "INVALID_CURSOR") void refreshFromSource();
      else if (!chatError) setConnectionState("recovery-error");
    };

    const onChatHistory = (payload) => {
      if (!authenticated || payload?.instanceId !== instanceRef.current) return;
      setChat((previous) => {
        const merged = new Map([...(payload.messages ?? []), ...previous.messages].map((message) => [message.id, message]));
        const messages = [...merged.values()].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)).slice(-100);
        return { status: "connected", error: null, messages };
      });
    };
    const onChatMessage = (message) => {
      if (!authenticated || message?.instanceId !== instanceRef.current) return;
      setChat((previous) => {
        if (previous.messages.some((item) => item.id === message.id)) return previous;
        return { ...previous, status: "connected", error: null, messages: [...previous.messages, message].slice(-100) };
      });
    };

    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("connect_error", onConnectError);
    socket.on("match:replay", onReplay);
    socket.on("match:snapshot", onSnapshot);
    socket.on("match:delivery", onDelivery);
    socket.on("match:generation", onGeneration);
    socket.on("match:resync", onResync);
    socket.on("match:error", onError);
    socket.on("match:chat:history", onChatHistory);
    socket.on("match:chat:message", onChatMessage);
    if (!authenticated) setChat({ status: "signed-out", messages: [], error: null });

    return () => {
      disposed = true;
      socket.emit("match:chat:leave", { matchId });
      socket.emit("match:leave", { matchId });
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
      socket.off("connect_error", onConnectError);
      socket.off("match:replay", onReplay);
      socket.off("match:snapshot", onSnapshot);
      socket.off("match:delivery", onDelivery);
      socket.off("match:generation", onGeneration);
      socket.off("match:resync", onResync);
      socket.off("match:error", onError);
      socket.off("match:chat:history", onChatHistory);
      socket.off("match:chat:message", onChatMessage);
      socket.disconnect();
      if (socketRef.current === socket) socketRef.current = null;
    };
  }, [matchId, authenticated]);

  function sendChatMessage(text) {
    const socket = socketRef.current;
    if (!authenticated || !socket?.connected) return Promise.reject(new Error("Sign in and connect before sending a message."));
    return new Promise((resolve, reject) => {
      socket.emit("match:chat:send", { matchId, text }, (response) => {
        if (response?.success) {
          setChat((previous) => previous.messages.some((message) => message.id === response.message.id)
            ? previous
            : { ...previous, status: "connected", error: null, messages: [...previous.messages, response.message].slice(-100) });
          resolve(response.message);
        }
        else reject(new Error(response?.error?.message || "Message could not be sent."));
      });
    });
  }

  return { data, connectionState, chat, sendChatMessage };
}
