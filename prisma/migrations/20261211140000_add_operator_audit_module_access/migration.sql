ALTER TABLE "User"
    ADD COLUMN "accessBomCompletenessAudit" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "accessCycleCountAudit" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "accessLocationAudit" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "accessFreeStockAudit" BOOLEAN NOT NULL DEFAULT false;
