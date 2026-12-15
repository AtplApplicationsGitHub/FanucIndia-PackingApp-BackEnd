BEGIN;

-- CreateTable
CREATE TABLE "FourthAxisAudit" (
    "id" SERIAL NOT NULL,
    "auditNo" VARCHAR(40) NOT NULL,
    "auditName" VARCHAR(255) NOT NULL,
    "fileName" VARCHAR(500) NOT NULL,
    "operatorId" INTEGER,
    "operatorName" TEXT NOT NULL,
    "createdById" INTEGER,
    "createdByName" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" VARCHAR(40) NOT NULL DEFAULT 'ASSIGNED',

    CONSTRAINT "FourthAxisAudit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FourthAxisAuditLine" (
    "id" SERIAL NOT NULL,
    "auditId" INTEGER NOT NULL,
    "rowNumber" INTEGER NOT NULL,
    "tagNumber" TEXT NOT NULL,
    "classification" TEXT,

    CONSTRAINT "FourthAxisAuditLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FourthAxisAudit_auditNo_key" ON "FourthAxisAudit"("auditNo");

-- CreateIndex
CREATE INDEX "FourthAxisAudit_status_createdAt_idx" ON "FourthAxisAudit"("status", "createdAt");

-- CreateIndex
CREATE INDEX "FourthAxisAudit_operatorId_status_idx" ON "FourthAxisAudit"("operatorId", "status");

-- CreateIndex
CREATE INDEX "FourthAxisAuditLine_auditId_classification_idx" ON "FourthAxisAuditLine"("auditId", "classification");

-- CreateIndex
CREATE UNIQUE INDEX "FourthAxisAuditLine_auditId_rowNumber_key" ON "FourthAxisAuditLine"("auditId", "rowNumber");

-- AddForeignKey
ALTER TABLE "FourthAxisAudit" ADD CONSTRAINT "FourthAxisAudit_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FourthAxisAudit" ADD CONSTRAINT "FourthAxisAudit_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FourthAxisAuditLine" ADD CONSTRAINT "FourthAxisAuditLine_auditId_fkey" FOREIGN KEY ("auditId") REFERENCES "FourthAxisAudit"("id") ON DELETE CASCADE ON UPDATE CASCADE;


COMMIT;
