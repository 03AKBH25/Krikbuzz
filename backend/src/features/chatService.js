import { FeatureError } from "../security/authService.js";
import { createChatModeration, normalizeChatMessage } from "./chatModeration.js";

export function createChatService(prisma, matchRepository, { moderate = createChatModeration(), logger = console } = {}) {
  const sendWindows = new Map();

  async function resolveMatch(matchId) {
    const record = await matchRepository.getMatchSnapshot(matchId)
      ?? await matchRepository.findLatestMatchByLogicalId(matchId);
    if (!record) throw new FeatureError(404, "MATCH_NOT_FOUND", "Match was not found.");
    return record;
  }

  async function getHistory(matchId, limit = 50) {
    const record = await resolveMatch(matchId);
    const messages = await prisma.chatMessage.findMany({
      where: { matchId: record.id },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(Number(limit) || 50, 1), 100),
      include: { user: { select: { id: true, name: true } } },
    });
    return { matchId: record.logicalId ?? record.id, instanceId: record.id, generation: record.generation, messages: messages.reverse().map((message) => ({ id: message.id, text: message.text, createdAt: message.createdAt, user: message.user })) };
  }

  async function createMessage({ matchId, userId, text }) {
    const clean = normalizeChatMessage(text);
    if (!clean || clean.length > 500) throw new FeatureError(400, "INVALID_MESSAGE", "Chat messages must contain 1 to 500 characters.");
    const now = Date.now();
    let window = sendWindows.get(userId);
    if (!window && sendWindows.size >= 5000) {
      for (const [id, entry] of sendWindows) if (now - entry.startedAt > 10_000) sendWindows.delete(id);
      if (sendWindows.size >= 5000) throw new FeatureError(429, "CHAT_RATE_LIMITED", "Chat is busy. Try again shortly.");
    }
    if (!window || now - window.startedAt > 10_000) window = { startedAt: now, count: 0 };
    window.count += 1;
    sendWindows.set(userId, window);
    if (window.count > 5) throw new FeatureError(429, "CHAT_RATE_LIMITED", "Slow down before sending another message.");
    let moderation;
    try {
      moderation = moderate(clean);
    } catch (error) {
      logger.error("Chat moderation failed", error);
      throw new FeatureError(503, "CHAT_MODERATION_UNAVAILABLE", "Chat moderation could not process this message. Try again.");
    }
    if (!moderation?.allowed) throw new FeatureError(400, "CHAT_MODERATED", "This message was blocked by chat rules.");
    const record = await resolveMatch(matchId);
    const message = await prisma.chatMessage.create({ data: { matchId: record.id, userId, text: clean }, include: { user: { select: { id: true, name: true } } } });
    return { id: message.id, matchId: record.logicalId ?? record.id, instanceId: record.id, generation: record.generation, text: message.text, createdAt: message.createdAt, user: message.user };
  }

  return { resolveMatch, getHistory, createMessage };
}
