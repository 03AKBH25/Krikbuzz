-- CreateTable
CREATE TABLE `User` (
    `id` VARCHAR(36) NOT NULL,
    `name` VARCHAR(120) NOT NULL,
    `email` VARCHAR(255) NOT NULL,
    `passwordHash` VARCHAR(255) NOT NULL,
    `role` ENUM('FAN', 'ADMIN') NOT NULL DEFAULT 'FAN',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `User_email_key`(`email`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Match` (
    `id` VARCHAR(64) NOT NULL,
    `teamA` VARCHAR(100) NOT NULL,
    `teamB` VARCHAR(100) NOT NULL,
    `status` ENUM('UPCOMING', 'LIVE', 'COMPLETED', 'ABANDONED') NOT NULL DEFAULT 'UPCOMING',
    `format` VARCHAR(20) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Innings` (
    `id` VARCHAR(36) NOT NULL,
    `matchId` VARCHAR(64) NOT NULL,
    `inningsNumber` INTEGER NOT NULL,
    `battingTeam` VARCHAR(100) NOT NULL,
    `bowlingTeam` VARCHAR(100) NOT NULL,
    `status` ENUM('PENDING', 'LIVE', 'COMPLETED') NOT NULL DEFAULT 'PENDING',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `Innings_matchId_inningsNumber_key`(`matchId`, `inningsNumber`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Delivery` (
    `id` VARCHAR(36) NOT NULL,
    `matchId` VARCHAR(64) NOT NULL,
    `inningsId` VARCHAR(36) NOT NULL,
    `seq` INTEGER NOT NULL,
    `overNumber` INTEGER NOT NULL,
    `ballNumber` INTEGER NOT NULL,
    `batter` VARCHAR(120) NOT NULL,
    `bowler` VARCHAR(120) NOT NULL,
    `batterRuns` INTEGER NOT NULL,
    `extras` INTEGER NOT NULL DEFAULT 0,
    `totalRuns` INTEGER NOT NULL,
    `isLegal` BOOLEAN NOT NULL DEFAULT true,
    `isWicket` BOOLEAN NOT NULL DEFAULT false,
    `extrasType` VARCHAR(32) NULL,
    `dismissalType` VARCHAR(32) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `Delivery_inningsId_overNumber_ballNumber_idx`(`inningsId`, `overNumber`, `ballNumber`),
    UNIQUE INDEX `Delivery_matchId_seq_key`(`matchId`, `seq`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Prediction` (
    `id` VARCHAR(36) NOT NULL,
    `userId` VARCHAR(36) NOT NULL,
    `matchId` VARCHAR(64) NOT NULL,
    `inningsId` VARCHAR(36) NOT NULL,
    `overNumber` INTEGER NOT NULL,
    `bucket` ENUM('0-5', '6-10', '11+') NOT NULL,
    `points` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `Prediction_matchId_inningsId_overNumber_idx`(`matchId`, `inningsId`, `overNumber`),
    UNIQUE INDEX `Prediction_userId_inningsId_overNumber_key`(`userId`, `inningsId`, `overNumber`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ChatMessage` (
    `id` VARCHAR(36) NOT NULL,
    `userId` VARCHAR(36) NOT NULL,
    `matchId` VARCHAR(64) NOT NULL,
    `text` TEXT NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ChatMessage_matchId_createdAt_idx`(`matchId`, `createdAt`),
    INDEX `ChatMessage_userId_idx`(`userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `Commentary` (
    `id` VARCHAR(36) NOT NULL,
    `deliveryId` VARCHAR(36) NOT NULL,
    `text` TEXT NULL,
    `status` ENUM('PENDING', 'GENERATED', 'FAILED') NOT NULL DEFAULT 'PENDING',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Commentary_deliveryId_key`(`deliveryId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `Innings` ADD CONSTRAINT `Innings_matchId_fkey` FOREIGN KEY (`matchId`) REFERENCES `Match`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Delivery` ADD CONSTRAINT `Delivery_matchId_fkey` FOREIGN KEY (`matchId`) REFERENCES `Match`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Delivery` ADD CONSTRAINT `Delivery_inningsId_fkey` FOREIGN KEY (`inningsId`) REFERENCES `Innings`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Prediction` ADD CONSTRAINT `Prediction_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Prediction` ADD CONSTRAINT `Prediction_matchId_fkey` FOREIGN KEY (`matchId`) REFERENCES `Match`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Prediction` ADD CONSTRAINT `Prediction_inningsId_fkey` FOREIGN KEY (`inningsId`) REFERENCES `Innings`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ChatMessage` ADD CONSTRAINT `ChatMessage_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ChatMessage` ADD CONSTRAINT `ChatMessage_matchId_fkey` FOREIGN KEY (`matchId`) REFERENCES `Match`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `Commentary` ADD CONSTRAINT `Commentary_deliveryId_fkey` FOREIGN KEY (`deliveryId`) REFERENCES `Delivery`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
