ALTER TABLE `StockTransfer` ADD COLUMN `requesterId` VARCHAR(191) NULL, ADD COLUMN `notes` TEXT NULL;
ALTER TABLE `StockTransfer` ADD CONSTRAINT `StockTransfer_requesterId_fkey` FOREIGN KEY (`requesterId`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
