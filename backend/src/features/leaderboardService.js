export function createLeaderboardService(prisma) {
  async function getLeaderboard(limit = 50) {
    const take = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const totals = await prisma.prediction.groupBy({ by: ["userId"], _sum: { points: true }, orderBy: [{ _sum: { points: "desc" } }, { userId: "asc" }], take });
    if (!totals.length) return { rankings: [] };
    const users = await prisma.user.findMany({ where: { id: { in: totals.map((entry) => entry.userId) } }, select: { id: true, name: true } });
    const byId = new Map(users.map((user) => [user.id, user]));
    let rank = 0;
    let previousPoints = null;
    return { rankings: totals.map((entry, index) => {
      const points = entry._sum.points ?? 0;
      if (points !== previousPoints) rank = index + 1;
      previousPoints = points;
      return { rank, userId: entry.userId, name: byId.get(entry.userId)?.name ?? "Fan", points };
    }) };
  }
  return { getLeaderboard };
}
