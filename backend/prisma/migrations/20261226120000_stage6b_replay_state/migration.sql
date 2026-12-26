-- Existing deliveries remain available for replay without a per-delivery state.
ALTER TABLE `Delivery` ADD COLUMN `matchState` JSON NULL;
