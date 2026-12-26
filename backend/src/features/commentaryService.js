function playerName(state, playerId) {
  if (!playerId) return "A batter";
  for (const team of [state?.teams?.teamA, state?.teams?.teamB]) {
    const player = team?.players?.find((item) => item.id === playerId);
    if (player) return player.name;
  }
  return playerId;
}

function runsText(runs) {
  return `${runs} ${runs === 1 ? "run" : "runs"}`;
}

function dismissalText(type) {
  return type ? type.replaceAll("_", " ").toLowerCase() : "out";
}

function scoreAfterDelivery(delivery, state) {
  const inningsNumber = delivery.innings?.inningsNumber ?? delivery.inningsNumber ?? state?.currentInningsNumber;
  const innings = state?.innings?.find((item) => item.inningsNumber === inningsNumber);
  if (!Number.isInteger(innings?.score) || !Number.isInteger(innings?.wickets)) return null;
  return `Score ${innings.score}/${innings.wickets}.`;
}

export function generateDeliveryCommentary(delivery) {
  const state = delivery.matchState?.state;
  const batter = playerName(state, delivery.batter);
  const bowler = playerName(state, delivery.bowler);
  const dismissed = playerName(state, delivery.dismissedPlayerId ?? delivery.batter);
  const overBall = `Over ${(delivery.overNumber ?? 0) + 1}.${delivery.ballNumber ?? 0}`;
  const totalRuns = Number.isInteger(delivery.totalRuns) ? delivery.totalRuns : 0;
  let text;

  if (delivery.isWicket) {
    text = delivery.dismissalType
      ? `${dismissed} is out, ${dismissalText(delivery.dismissalType)}.`
      : `${dismissed} is out.`;
  } else if (delivery.extrasType === "WIDE") {
    text = `Wide from ${bowler}; ${runsText(totalRuns)} added.`;
  } else if (delivery.extrasType === "NO_BALL") {
    text = `No-ball from ${bowler}; ${runsText(totalRuns)} added.`;
  } else if (delivery.extrasType === "BYE") {
    text = `${runsText(totalRuns)} via byes.`;
  } else if (delivery.extrasType === "LEG_BYE") {
    text = `${runsText(totalRuns)} via leg-byes.`;
  } else if ((delivery.batterRuns ?? 0) === 0) {
    text = `Dot ball from ${bowler}.`;
  } else if (delivery.batterRuns === 4) {
    text = `${batter} finds the boundary for four.`;
  } else if (delivery.batterRuns === 6) {
    text = `${batter} clears the rope for six.`;
  } else {
    text = `${batter} takes ${runsText(delivery.batterRuns)} off ${bowler}.`;
  }

  const score = scoreAfterDelivery(delivery, state);
  return `${overBall}: ${text}${score ? ` ${score}` : ""}`;
}

export function createCommentaryService({ prisma, matchRepository, logger = console } = {}) {
  if (!prisma?.commentary || !matchRepository?.getDeliveryById) {
    throw new Error("prisma.commentary and matchRepository.getDeliveryById() are required.");
  }

  async function createForDelivery({ deliveryId }) {
    const delivery = await matchRepository.getDeliveryById(deliveryId);
    if (!delivery) return null;
    const text = generateDeliveryCommentary(delivery);
    const select = { id: true, deliveryId: true, text: true, status: true, updatedAt: true };
    try {
      return await prisma.commentary.upsert({
        where: { deliveryId },
        create: { deliveryId, text, status: "GENERATED" },
        update: { text, status: "GENERATED" },
        select,
      });
    } catch (error) {
      // Concurrent delivery publication and restart reconciliation can both
      // observe a missing row before either insert wins the unique key.
      if (error?.code !== "P2002") throw error;
      return prisma.commentary.update({
        where: { deliveryId },
        data: { text, status: "GENERATED" },
        select,
      });
    }
  }

  async function reconcileMissingBatch(limit = 100) {
    const take = Math.min(Math.max(Number(limit) || 100, 1), 250);
    const missing = await prisma.delivery.findMany({
      where: { commentary: { is: null } },
      orderBy: [{ matchId: "asc" }, { seq: "asc" }],
      take,
      select: { id: true },
    });
    let generated = 0;
    let failed = 0;
    for (const row of missing) {
      try {
        if (await createForDelivery({ deliveryId: row.id })) generated += 1;
      } catch (error) {
        failed += 1;
        logger.error("Unable to create persisted delivery commentary", error);
      }
    }
    return { checked: missing.length, generated, failed };
  }

  return { createForDelivery, reconcileMissingBatch };
}
