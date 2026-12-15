BEGIN;

-- AlterTable
ALTER TABLE "FourthAxisAudit" ADD COLUMN     "downloadOwnerId" UUID,
ADD COLUMN     "downloadedAt" TIMESTAMPTZ(3),
ADD COLUMN     "scanResult" JSONB,
ADD COLUMN     "submissionId" UUID,
ADD COLUMN     "uploadedAt" TIMESTAMPTZ(3);


COMMIT;
