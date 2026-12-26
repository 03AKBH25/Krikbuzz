const DEFAULT_BLOCKED_TERMS = Object.freeze([
  "fuck", "fucking", "shit", "bitch", "asshole", "cunt", "nigger", "faggot",
]);

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileTerm(term) {
  const normalized = term.normalize("NFKC").toLowerCase().trim();
  if (normalized.length < 2 || normalized.length > 64) return null;
  const characters = [...normalized].map(escapeRegex).join("[^\\p{L}\\p{N}]*");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${characters}(?:$|[^\\p{L}\\p{N}])`, "iu");
}

export function createChatModeration({ extraBlockedTerms = process.env.CHAT_BLOCKED_TERMS || "" } = {}) {
  const terms = [...DEFAULT_BLOCKED_TERMS, ...extraBlockedTerms.split(",")];
  const patterns = terms.slice(0, 200).map(compileTerm).filter(Boolean);
  const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
  const linkPattern = /\b(?:https?:\/\/|www\.)\S+/i;

  return function moderateChatMessage(text) {
    if (emailPattern.test(text) || linkPattern.test(text)) return { allowed: false, reason: "CONTACT_OR_LINK" };
    if (patterns.some((pattern) => pattern.test(text))) return { allowed: false, reason: "ABUSIVE_LANGUAGE" };
    return { allowed: true };
  };
}

export function normalizeChatMessage(text) {
  if (typeof text !== "string") return null;
  return text.normalize("NFKC").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
}
