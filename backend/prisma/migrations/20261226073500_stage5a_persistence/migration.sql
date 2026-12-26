-- AlterTable
ALTER TABLE `Delivery` ADD COLUMN `battersCrossed` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `completedRuns` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `dismissedPlayerId` VARCHAR(64) NULL,
    ADD COLUMN `incomingBatterId` VARCHAR(64) NULL,
    ADD COLUMN `occurredAt` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `Innings` ADD COLUMN `legalBalls` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `score` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `target` INTEGER NULL,
    ADD COLUMN `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    ADD COLUMN `wickets` INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE `Match` ADD COLUMN `completedAt` DATETIME(3) NULL,
    ADD COLUMN `generation` INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN `logicalId` VARCHAR(64) NULL,
    ADD COLUMN `resultOutcome` VARCHAR(32) NULL,
    ADD COLUMN `winnerTeamId` VARCHAR(64) NULL;

-- CreateTable
CREATE TABLE `MatchSnapshot` (
    `id` VARCHAR(36) NOT NULL,
    `matchId` VARCHAR(64) NOT NULL,
    `schemaVersion` INTEGER NOT NULL DEFAULT 1,
    `version` INTEGER NOT NULL DEFAULT 0,
    `lastSeq` INTEGER NOT NULL DEFAULT 0,
    `snapshot` JSON NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `MatchSnapshot_matchId_key`(`matchId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `Match_logicalId_status_idx` ON `Match`(`logicalId`, `status`);

-- CreateIndex
CREATE UNIQUE INDEX `Match_logicalId_generation_key` ON `Match`(`logicalId`, `generation`);

-- AddForeignKey
ALTER TABLE `MatchSnapshot` ADD CONSTRAINT `MatchSnapshot_matchId_fkey` FOREIGN KEY (`matchId`) REFERENCES `Match`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
