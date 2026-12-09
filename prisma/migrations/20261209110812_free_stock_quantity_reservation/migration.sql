BEGIN;

-- Remove the old whole-batch reservation restriction
DROP INDEX IF EXISTS
    public."FreeStockReservation_active_item_key";

-- Retain efficient active reservation lookups
CREATE INDEX IF NOT EXISTS
    "FreeStockReservation_active_item_idx"
ON public."FreeStockReservation" ("stockItemId")
WHERE "releasedAt" IS NULL
  AND "closedAt" IS NULL;

COMMIT;