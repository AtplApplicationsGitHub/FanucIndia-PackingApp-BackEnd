ALTER TABLE "LocationAuditBin"
  ADD COLUMN "downloadedAt" TIMESTAMPTZ(3),
  ADD COLUMN "uploadedAt" TIMESTAMPTZ(3),
  ADD COLUMN "submissionId" VARCHAR(36),
  ADD COLUMN "scanResult" JSONB;
