export const CLIENT_EVENTS = Object.freeze({
  MATCH_JOIN: "match:join",
  MATCH_LEAVE: "match:leave",
  MATCH_CHAT_JOIN: "match:chat:join",
  MATCH_CHAT_LEAVE: "match:chat:leave",
  MATCH_CHAT_SEND: "match:chat:send",
});

export const SERVER_EVENTS = Object.freeze({
  MATCH_SNAPSHOT: "match:snapshot",
  MATCH_DELIVERY: "match:delivery",
  MATCH_REPLAY: "match:replay",
  MATCH_GENERATION: "match:generation",
  MATCH_RESYNC: "match:resync",
  MATCH_JOINED: "match:joined",
  MATCH_LEFT: "match:left",
  MATCH_ERROR: "match:error",
  MATCH_CHAT_HISTORY: "match:chat:history",
  MATCH_CHAT_MESSAGE: "match:chat:message",
});

export const SOCKET_ERROR_CODES = Object.freeze({
  MISSING_MATCH_ID: "MISSING_MATCH_ID",
  INVALID_MATCH_ID: "INVALID_MATCH_ID",
  MATCH_NOT_FOUND: "MATCH_NOT_FOUND",
  SNAPSHOT_UNAVAILABLE: "SNAPSHOT_UNAVAILABLE",
  INTERNAL_ERROR: "INTERNAL_ERROR",
});

export function getMatchRoomName(matchId) {
  return `match:${matchId}`;
}

export function getMatchChatRoomName(instanceId) {
  return `match-chat:${instanceId}`;
}
