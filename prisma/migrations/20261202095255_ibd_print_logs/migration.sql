-- AlterTable
ALTER TABLE "IbdPrintRow" ADD COLUMN     "printLogs" JSONB NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "IbdPrintUpload" ADD COLUMN     "printLogs" JSONB NOT NULL DEFAULT '[]';
