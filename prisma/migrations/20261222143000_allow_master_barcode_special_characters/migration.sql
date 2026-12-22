BEGIN;

ALTER TABLE "LocationRack"
  DROP CONSTRAINT IF EXISTS "LocationRack_barcode_format";

ALTER TABLE "LocationRack"
  ADD CONSTRAINT "LocationRack_barcode_format"
  CHECK ("masterBarcode" COLLATE "C" ~ '^[!-~]+$');

COMMIT;
