BEGIN;

-- Keep existing audit snapshots unchanged. Only newly released audits use
-- the new numeric identity; NULL marks the legacy EPC matching flow.
ALTER TABLE "FourthAxisAuditLine" ADD COLUMN "tagId" VARCHAR(24);
ALTER TABLE "FourthAxisAuditLine"
  ADD CONSTRAINT "FourthAxisAuditLine_tagId_numeric_check"
  CHECK ("tagId" IS NULL OR "tagId" ~ '^[0-9]{24}$');

COMMIT;
