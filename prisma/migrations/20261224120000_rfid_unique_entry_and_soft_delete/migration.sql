BEGIN;

-- Allow multiple identities for one Tag Number without changing any issued EPC.
ALTER TABLE "RfidTagIdentity" DROP CONSTRAINT "RfidTagIdentity_pkey";
ALTER TABLE "RfidTagIdentity"
  ADD CONSTRAINT "RfidTagIdentity_pkey" PRIMARY KEY USING INDEX "RfidTagIdentity_tagId_key";

-- Keep printed labels, historical logs and already-released audit snapshots valid.
ALTER TABLE "RfidTagPrintRow"
  ADD COLUMN "deletedAt" TIMESTAMPTZ(3),
  ADD COLUMN "deletedBy" TEXT;

CREATE INDEX "RfidTagPrintRow_deletedAt_createdAt_id_idx"
  ON "RfidTagPrintRow"("deletedAt", "createdAt", "id");

COMMIT;
