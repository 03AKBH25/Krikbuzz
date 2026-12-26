import { test } from "node:test";
import assert from "node:assert/strict";
import { createChatModeration, normalizeChatMessage } from "../chatModeration.js";
import { createChatService } from "../chatService.js";

test("chat moderation normalizes controls and blocks abuse, links, and email addresses", () => {
  const moderate = createChatModeration({ extraBlockedTerms: "heck" });
  assert.equal(normalizeChatMessage("  Great\u0000 six!\n"), "Great six!");
  assert.equal(moderate("What a great over from the bowler.").allowed, true);
  assert.equal(moderate("That was f.u.c.k.ed up").allowed, false);
  assert.equal(moderate("Message me at fan@example.test").allowed, false);
  assert.equal(moderate("Visit https://example.test").allowed, false);
  assert.equal(moderate("That was heck").allowed, false);
});

test("moderation blocks before persistence and hides moderator failures behind a safe error", async () => {
  const stored = [];
  const prisma = { chatMessage: { async create({ data }) { stored.push(data); return { ...data, id: "message-1", createdAt: new Date(), user: { id: data.userId, name: "Fan" } }; } } };
  const matchRepository = { async getMatchSnapshot() { return { id: "demo-gen-1", logicalId: "demo", generation: 1 }; } };
  const quiet = { error() {} };
  const service = createChatService(prisma, matchRepository, { logger: quiet });
  await assert.rejects(service.createMessage({ matchId: "demo", userId: "fan-1", text: "Visit https://example.test" }), (error) => error.code === "CHAT_MODERATED");
  assert.equal(stored.length, 0);

  const brokenModerator = createChatService(prisma, matchRepository, { logger: quiet, moderate() { throw new Error("private moderation detail"); } });
  await assert.rejects(brokenModerator.createMessage({ matchId: "demo", userId: "fan-2", text: "Nice shot" }), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, "CHAT_MODERATION_UNAVAILABLE");
    assert.equal(error.message.includes("private moderation detail"), false);
    return true;
  });
  assert.equal(stored.length, 0);

  const saved = await service.createMessage({ matchId: "demo", userId: "fan-3", text: "  Great\n six!  " });
  assert.equal(saved.text, "Great six!");
  assert.equal(stored.length, 1);
});
