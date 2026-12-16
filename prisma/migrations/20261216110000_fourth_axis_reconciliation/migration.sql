ALTER TABLE "FourthAxisAudit"
ADD COLUMN "reconciliationReviews" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN "closedAt" TIMESTAMPTZ(3),
ADD COLUMN "closedByName" VARCHAR(255);
