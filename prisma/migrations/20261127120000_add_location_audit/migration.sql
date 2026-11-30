CREATE TABLE "LocationAudit" (
    "id" SERIAL PRIMARY KEY,
    "auditNo" VARCHAR(40) NOT NULL,
    "auditName" VARCHAR(255) NOT NULL,
    "plantCode" TEXT NOT NULL,
    "fileName" VARCHAR(500) NOT NULL,
    "status" VARCHAR(40) NOT NULL DEFAULT 'ASSIGNED',
    "createdById" INTEGER,
    "createdByName" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LocationAudit_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "LocationAuditBin" (
    "id" SERIAL PRIMARY KEY,
    "auditId" INTEGER NOT NULL,
    "storageBin" TEXT NOT NULL,
    "masterBarcode" VARCHAR(15) NOT NULL,
    "operatorId" INTEGER,
    "operatorName" TEXT NOT NULL,
    CONSTRAINT "LocationAuditBin_auditId_fkey" FOREIGN KEY ("auditId") REFERENCES "LocationAudit"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "LocationAuditBin_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "LocationAuditExpectedOrder" (
    "id" SERIAL PRIMARY KEY,
    "binId" INTEGER NOT NULL,
    "rowNumber" INTEGER NOT NULL,
    "soNo" VARCHAR(255) NOT NULL,
    "ydNumber" VARCHAR(255),
    CONSTRAINT "LocationAuditExpectedOrder_binId_fkey" FOREIGN KEY ("binId") REFERENCES "LocationAuditBin"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "LocationAudit_auditNo_key" ON "LocationAudit"("auditNo");
CREATE INDEX "LocationAudit_status_createdAt_idx" ON "LocationAudit"("status", "createdAt");
CREATE INDEX "LocationAudit_createdAt_id_idx" ON "LocationAudit"("createdAt", "id");
CREATE UNIQUE INDEX "LocationAuditBin_auditId_storageBin_key" ON "LocationAuditBin"("auditId", "storageBin");
CREATE INDEX "LocationAuditBin_operatorId_idx" ON "LocationAuditBin"("operatorId");
CREATE UNIQUE INDEX "LocationAuditExpectedOrder_binId_rowNumber_key" ON "LocationAuditExpectedOrder"("binId", "rowNumber");
