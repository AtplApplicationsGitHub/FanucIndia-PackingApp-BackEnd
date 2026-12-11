ALTER TABLE "LocationAudit"
    ADD COLUMN "closedAt" TIMESTAMPTZ(3),
    ADD COLUMN "closedByName" TEXT;

ALTER TABLE "LocationAuditBin"
    ADD COLUMN "reconciliationReviews" JSONB NOT NULL DEFAULT '{}';
