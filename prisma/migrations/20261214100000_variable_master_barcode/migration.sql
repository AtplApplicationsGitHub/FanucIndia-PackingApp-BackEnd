BEGIN;

ALTER TABLE "Location" DROP CONSTRAINT "Location_plantCode_masterBarcode_fkey";
ALTER TABLE "LocationRack"
  DROP CONSTRAINT "LocationRack_barcode_format",
  ALTER COLUMN "masterBarcode" TYPE TEXT;
ALTER TABLE "LocationRack" ADD CONSTRAINT "LocationRack_barcode_format"
  CHECK ("masterBarcode" ~ '^[A-Za-z0-9]+$');
ALTER TABLE "Location" ALTER COLUMN "masterBarcode" TYPE TEXT;
ALTER TABLE "LocationAuditBin" ALTER COLUMN "masterBarcode" TYPE TEXT;
ALTER TABLE "Location" ADD CONSTRAINT "Location_plantCode_masterBarcode_fkey"
  FOREIGN KEY ("plantCode", "masterBarcode")
  REFERENCES "LocationRack" ("plantCode", "masterBarcode")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

COMMIT;
