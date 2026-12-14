BEGIN;

-- CreateEnum
CREATE TYPE "RfidTagPrintStatus" AS ENUM ('PENDING', 'SENT', 'FAILED', 'UNKNOWN', 'CONFIRMED');

-- CreateTable
CREATE TABLE "RfidTagPrintRow" (
    "id" SERIAL NOT NULL,
    "displayText" TEXT,
    "tagNumber" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "printedBy" TEXT,
    "printedAt" TIMESTAMPTZ(3),

    CONSTRAINT "RfidTagPrintRow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RfidTagPrintLog" (
    "id" SERIAL NOT NULL,
    "rowId" INTEGER NOT NULL,
    "jobId" UUID NOT NULL,
    "status" "RfidTagPrintStatus" NOT NULL DEFAULT 'PENDING',
    "error" TEXT,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "printedAt" TIMESTAMPTZ(3),
    "printedBy" TEXT NOT NULL,
    "printerId" INTEGER NOT NULL,
    "attemptedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "RfidTagPrintLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RfidTagPrintRow_createdAt_id_idx" ON "RfidTagPrintRow"("createdAt", "id");

-- CreateIndex
CREATE INDEX "RfidTagPrintLog_rowId_attemptedAt_id_idx" ON "RfidTagPrintLog"("rowId", "attemptedAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "RfidTagPrintLog_jobId_rowId_key" ON "RfidTagPrintLog"("jobId", "rowId");

-- AddForeignKey
ALTER TABLE "RfidTagPrintLog" ADD CONSTRAINT "RfidTagPrintLog_rowId_fkey" FOREIGN KEY ("rowId") REFERENCES "RfidTagPrintRow"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


INSERT INTO "SystemConfig" ("key", "value")
VALUES ('RFID_TAG_PRINT_COLUMN_1', 'Text'), ('RFID_TAG_PRINT_COLUMN_2', 'Tag')
ON CONFLICT ("key") DO NOTHING;

COMMIT;
