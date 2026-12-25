function assertNonEmptyString(value, fieldName) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }
}

export function createPlayer({ id, name, role = null } = {}) {
  assertNonEmptyString(id, "player.id");
  assertNonEmptyString(name, "player.name");

  if (role !== null && (typeof role !== "string" || role.trim() === "")) {
    throw new Error("player.role must be null or a non-empty string.");
  }

  return {
    id: id.trim(),
    name: name.trim(),
    role: role === null ? null : role.trim(),
  };
}

export function createTeam({ id, name, shortName = null, players = [] } = {}) {
  assertNonEmptyString(id, "team.id");
  assertNonEmptyString(name, "team.name");

  if (shortName !== null && (typeof shortName !== "string" || shortName.trim() === "")) {
    throw new Error("team.shortName must be null or a non-empty string.");
  }

  if (!Array.isArray(players)) {
    throw new Error("team.players must be an array.");
  }

  const seenPlayerIds = new Set();
  const normalizedPlayers = players.map((player) => {
    const normalized = createPlayer(player);

    if (seenPlayerIds.has(normalized.id)) {
      throw new Error(`Duplicate player id "${normalized.id}" in team "${id.trim()}".`);
    }

    seenPlayerIds.add(normalized.id);
    return normalized;
  });

  return {
    id: id.trim(),
    name: name.trim(),
    shortName: shortName === null ? null : shortName.trim(),
    players: normalizedPlayers,
  };
}
