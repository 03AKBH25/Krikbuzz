import {
  OptimisticConcurrencyError,
  PersistenceError,
  isUniqueConstraintError,
} from "./errors.js";
import {
  SNAPSHOT_SCHEMA_VERSION,
  extractDeliveryPersistenceFields,
  extractInningsPersistenceFields,
  extractMatchPersistenceFields,
  serializeMatchSnapshot,
} from "./snapshotCodec.js";

function assertPrismaClient(prismaClient) {
  if (!prismaClient || typeof prismaClient.$transaction !== "function") {
    throw new Error("A valid Prisma client instance with $transaction is required.");
  }
}

export const DEFAULT_TRANSACTION_OPTIONS = Object.freeze({
  maxWait: 10000,
  timeout: 15000,
});

export function createMatchRepository(prismaClient, options = {}) {
  assertPrismaClient(prismaClient);

  const transactionOptions = {
    ...DEFAULT_TRANSACTION_OPTIONS,
    ...(options.transactionOptions ?? {}),
  };

  async function createMatchInstance({
    matchId,
    logicalId = null,
    generation = 1,
    match,
  }) {
    if (typeof matchId !== "string" || matchId.trim() === "") {
      throw new PersistenceError("matchId must be a non-empty string.", {
        code: "INVALID_MATCH_ID",
      });
    }

    if (!Number.isInteger(generation) || generation < 1) {
      throw new PersistenceError("generation must be a positive integer.", {
        code: "INVALID_GENERATION",
      });
    }

    const matchFields = extractMatchPersistenceFields(match);
    const snapshotPayload = serializeMatchSnapshot(match);

    try {
      return await prismaClient.$transaction(async (tx) => {
        await tx.match.create({
          data: {
            id: matchId,
            logicalId,
            generation,
            ...matchFields,
          },
        });

        const inningsIdsByNumber = {};
        for (const innings of match.state.innings) {
          const createdInnings = await tx.innings.create({
            data: {
              matchId,
              ...extractInningsPersistenceFields(match, innings),
            },
          });
          inningsIdsByNumber[innings.inningsNumber] = createdInnings.id;
        }

        await tx.matchSnapshot.create({
          data: {
            matchId,
            schemaVersion: SNAPSHOT_SCHEMA_VERSION,
            version: 0,
            lastSeq: 0,
            snapshot: snapshotPayload,
          },
        });

        return {
          matchId,
          logicalId,
          generation,
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          version: 0,
          lastSeq: 0,
          inningsIdsByNumber,
        };
      }, transactionOptions);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new PersistenceError(
          `Match instance "${matchId}" (logicalId="${logicalId}", generation=${generation}) already exists.`,
          { code: "DUPLICATE_MATCH_INSTANCE", cause: error }
        );
      }
      throw error;
    }
  }

  async function commitDelivery({
    matchId,
    expectedVersion,
    match,
    deliveryResult,
    deliveryInput = {},
    completedAt = new Date(),
  }) {
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      throw new PersistenceError("expectedVersion must be a non-negative integer.", {
        code: "INVALID_VERSION",
      });
    }

    const { event, matchCompleted } = deliveryResult;
    if (!Number.isSafeInteger(event.seq) || event.seq < 1) {
      throw new PersistenceError("Delivery sequence must be a positive integer.", {
        code: "INVALID_SEQUENCE",
      });
    }
    const activeInnings = match.state.innings.find(
      (entry) => entry.inningsNumber === event.inningsNumber
    );

    if (!activeInnings) {
      throw new PersistenceError(
        `Innings #${event.inningsNumber} not found in match state for "${matchId}".`,
        { code: "MISSING_INNINGS" }
      );
    }

    const matchFields = extractMatchPersistenceFields(match);
    const inningsFields = extractInningsPersistenceFields(match, activeInnings);
    const snapshotPayload = serializeMatchSnapshot(match);

    try {
      const committed = await prismaClient.$transaction(async (tx) => {
        const existingInnings = await tx.innings.findUnique({
          where: {
            matchId_inningsNumber: {
              matchId,
              inningsNumber: event.inningsNumber,
            },
          },
        });

        if (!existingInnings) {
          throw new PersistenceError(
            `Persisted innings #${event.inningsNumber} not found for match "${matchId}".`,
            { code: "MISSING_INNINGS" }
          );
        }

        const deliveryData = extractDeliveryPersistenceFields({
          matchId,
          inningsId: existingInnings.id,
          deliveryResult,
          deliveryInput,
        });

        const createdDelivery = await tx.delivery.create({
          data: { ...deliveryData, matchState: snapshotPayload },
        });

        await tx.innings.update({
          where: { id: existingInnings.id },
          data: {
            status: inningsFields.status,
            score: inningsFields.score,
            wickets: inningsFields.wickets,
            legalBalls: inningsFields.legalBalls,
            target: inningsFields.target,
          },
        });

        await tx.match.update({
          where: { id: matchId },
          data: {
            status: matchFields.status,
            resultOutcome: matchFields.resultOutcome,
            winnerTeamId: matchFields.winnerTeamId,
            ...(matchCompleted ? { completedAt } : {}),
          },
        });

        const snapshotUpdate = await tx.matchSnapshot.updateMany({
          where: {
            matchId,
            version: expectedVersion,
            lastSeq: event.seq - 1,
          },
          data: {
            schemaVersion: SNAPSHOT_SCHEMA_VERSION,
            version: expectedVersion + 1,
            lastSeq: event.seq,
            snapshot: snapshotPayload,
          },
        });

        if (snapshotUpdate.count !== 1) {
          throw new OptimisticConcurrencyError(matchId, expectedVersion);
        }

        return {
          matchId,
          deliveryId: createdDelivery.id,
          version: expectedVersion + 1,
          lastSeq: event.seq,
        };
      }, transactionOptions);
      // The transaction promise resolves only after commit. Notification failure
      // cannot turn an already committed delivery into a failed transaction.
      if (typeof options.onDeliveryCommitted === "function") {
        try {
          Promise.resolve(options.onDeliveryCommitted(committed)).catch((error) => {
            (options.logger ?? console).error("Delivery notification failed", error);
          });
        } catch (error) {
          (options.logger ?? console).error("Delivery notification failed", error);
        }
      }
      return committed;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new PersistenceError(
          `Duplicate delivery seq ${event.seq} for match "${matchId}".`,
          { code: "DUPLICATE_SEQUENCE", cause: error }
        );
      }
      throw error;
    }
  }

  async function persistInningsTransition({ matchId, expectedVersion, match }) {
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      throw new PersistenceError("expectedVersion must be a non-negative integer.", {
        code: "INVALID_VERSION",
      });
    }

    const firstInnings = match.state.innings.find((entry) => entry.inningsNumber === 1);
    const secondInnings = match.state.innings.find((entry) => entry.inningsNumber === 2);

    if (!firstInnings || !secondInnings) {
      throw new PersistenceError(
        `Both innings are required to persist innings transition for "${matchId}".`,
        { code: "MISSING_INNINGS" }
      );
    }

    const firstFields = extractInningsPersistenceFields(match, firstInnings);
    const secondFields = extractInningsPersistenceFields(match, secondInnings);
    const matchFields = extractMatchPersistenceFields(match);
    const snapshotPayload = serializeMatchSnapshot(match);

    return prismaClient.$transaction(async (tx) => {
      await tx.innings.upsert({
        where: {
          matchId_inningsNumber: { matchId, inningsNumber: 1 },
        },
        update: {
          status: firstFields.status,
          score: firstFields.score,
          wickets: firstFields.wickets,
          legalBalls: firstFields.legalBalls,
          target: firstFields.target,
        },
        create: {
          matchId,
          ...firstFields,
        },
      });

      await tx.innings.upsert({
        where: {
          matchId_inningsNumber: { matchId, inningsNumber: 2 },
        },
        update: {
          battingTeam: secondFields.battingTeam,
          bowlingTeam: secondFields.bowlingTeam,
          status: secondFields.status,
          score: secondFields.score,
          wickets: secondFields.wickets,
          legalBalls: secondFields.legalBalls,
          target: secondFields.target,
        },
        create: {
          matchId,
          ...secondFields,
        },
      });

      await tx.match.update({
        where: { id: matchId },
        data: {
          status: matchFields.status,
        },
      });

      const snapshotUpdate = await tx.matchSnapshot.updateMany({
        where: {
          matchId,
          version: expectedVersion,
        },
        data: {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          version: expectedVersion + 1,
          snapshot: snapshotPayload,
        },
      });

      if (snapshotUpdate.count !== 1) {
        throw new OptimisticConcurrencyError(matchId, expectedVersion);
      }

      return {
        matchId,
        version: expectedVersion + 1,
        target: secondFields.target,
      };
    }, transactionOptions);
  }

  async function persistMatchCompletion({
    matchId,
    expectedVersion,
    match,
    completedAt = new Date(),
  }) {
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      throw new PersistenceError("expectedVersion must be a non-negative integer.", {
        code: "INVALID_VERSION",
      });
    }

    const matchFields = extractMatchPersistenceFields(match);
    const snapshotPayload = serializeMatchSnapshot(match);

    return prismaClient.$transaction(async (tx) => {
      const existingMatch = await tx.match.findUnique({
        where: { id: matchId },
      });

      if (!existingMatch) {
        throw new PersistenceError(`Match "${matchId}" was not found.`, {
          code: "MATCH_NOT_FOUND",
        });
      }

      if (existingMatch.status === "COMPLETED") {
        return {
          matchId,
          version: expectedVersion,
          alreadyCompleted: true,
        };
      }

      for (const innings of match.state.innings) {
        const fields = extractInningsPersistenceFields(match, innings);
        await tx.innings.upsert({
          where: {
            matchId_inningsNumber: {
              matchId,
              inningsNumber: innings.inningsNumber,
            },
          },
          update: {
            status: fields.status,
            score: fields.score,
            wickets: fields.wickets,
            legalBalls: fields.legalBalls,
            target: fields.target,
          },
          create: {
            matchId,
            ...fields,
          },
        });
      }

      await tx.match.update({
        where: { id: matchId },
        data: {
          status: matchFields.status,
          resultOutcome: matchFields.resultOutcome,
          winnerTeamId: matchFields.winnerTeamId,
          completedAt,
        },
      });

      const snapshotUpdate = await tx.matchSnapshot.updateMany({
        where: {
          matchId,
          version: expectedVersion,
        },
        data: {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          version: expectedVersion + 1,
          snapshot: snapshotPayload,
        },
      });

      if (snapshotUpdate.count !== 1) {
        throw new OptimisticConcurrencyError(matchId, expectedVersion);
      }

      return {
        matchId,
        version: expectedVersion + 1,
        alreadyCompleted: false,
      };
    }, transactionOptions);
  }

  async function createNextGeneration({ logicalId, matchId, generation, match }) {
    if (typeof logicalId !== "string" || logicalId.trim() === "") {
      throw new PersistenceError("logicalId must be a non-empty string.", {
        code: "INVALID_LOGICAL_ID",
      });
    }

    return createMatchInstance({
      matchId,
      logicalId,
      generation,
      match,
    });
  }

  async function getMatchSnapshot(matchId) {
    return prismaClient.match.findUnique({
      where: { id: matchId },
      include: {
        snapshot: true,
        innings: {
          orderBy: { inningsNumber: "asc" },
        },
      },
    });
  }

  async function findLatestMatchByLogicalId(logicalId) {
    if (typeof logicalId !== "string" || logicalId.trim() === "") {
      throw new PersistenceError("logicalId must be a non-empty string.", {
        code: "INVALID_LOGICAL_ID",
      });
    }

    return prismaClient.match.findFirst({
      where: { logicalId: logicalId.trim() },
      orderBy: { generation: "desc" },
      include: {
        snapshot: true,
        innings: {
          orderBy: { inningsNumber: "asc" },
        },
      },
    });
  }

  async function getDeliverySequenceSummary(matchId) {
    const result = await prismaClient.delivery.aggregate({
      where: { matchId },
      _min: { seq: true },
      _max: { seq: true },
      _count: { _all: true },
    });

    return {
      count: result?._count?._all ?? 0,
      minSeq: result?._min?.seq ?? null,
      maxSeq: result?._max?.seq ?? 0,
    };
  }

  async function getMatchDeliveries(matchId, { inningsNumber = null } = {}) {
    const where = { matchId };

    if (inningsNumber !== null) {
      where.innings = { inningsNumber };
    }

    return prismaClient.delivery.findMany({
      where,
      orderBy: { seq: "asc" },
    });
  }

  async function getLatestDelivery(matchId, through = undefined) {
    return prismaClient.delivery.findFirst({
      where: { matchId, ...(through === undefined ? {} : { seq: { lte: through } }) },
      orderBy: { seq: "desc" },
    });
  }

  async function getDeliveryById(deliveryId) {
    return prismaClient.delivery.findUnique({
      where: { id: deliveryId },
      include: { innings: { select: { inningsNumber: true } } },
    });
  }

  async function getDeliveryPage(matchId, { after, through, limit }) {
    return prismaClient.delivery.findMany({
      where: { matchId, seq: { gt: after, lte: through } },
      orderBy: { seq: "asc" },
      take: limit,
      include: {
        innings: { select: { inningsNumber: true } },
        commentary: { select: { text: true, status: true, updatedAt: true } },
      },
    });
  }

  return {
    createMatchInstance,
    commitDelivery,
    persistInningsTransition,
    persistMatchCompletion,
    createNextGeneration,
    getMatchSnapshot,
    findLatestMatchByLogicalId,
    getDeliverySequenceSummary,
    getMatchDeliveries,
    getLatestDelivery,
    getDeliveryById,
    getDeliveryPage,
  };
}
