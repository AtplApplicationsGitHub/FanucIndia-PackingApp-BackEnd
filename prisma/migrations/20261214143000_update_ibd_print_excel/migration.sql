BEGIN;

ALTER TABLE "IbdPrintRow" ADD COLUMN "filPoDate" TEXT, ADD COLUMN "refill" TEXT;

-- Apply the new headers where the previous defaults are still configured.
WITH headers("key", old_value, new_value) AS (VALUES
  ('IBD_PRINT_COLUMN_MATERIAL_DESCRIPTION', 'Material D', 'Model'),
  ('IBD_PRINT_COLUMN_CUSTOMER_NAME', 'Customer Name', 'Customer name'),
  ('IBD_PRINT_COLUMN_CUSTOMER_M', 'Customer M', 'Customer Machine Model'),
  ('IBD_PRINT_COLUMN_FIL_PURCHASE', 'FIL Purcha', 'IMPD'),
  ('IBD_PRINT_COLUMN_FJ_OA_NUMBER', 'FJ OA Numb', 'Vendor OA No'),
  ('IBD_PRINT_COLUMN_FJ_INVOICE', 'FJ Invoice', 'Inv.'),
  ('IBD_PRINT_COLUMN_INVOICE_DATE', 'Invoice Da', 'Inv date'),
  ('IBD_PRINT_COLUMN_CASE_NUMBER', 'Case Numbe', 'Case no'),
  ('IBD_PRINT_COLUMN_FIL_SO_NUMBER', 'FIL SO Num', 'SAP SO No'),
  ('IBD_PRINT_COLUMN_WEIGHT_KG', 'WEIGHT (Kg', 'Weight')
)
INSERT INTO "SystemConfig" ("key", "value")
SELECT "key", new_value FROM headers
ON CONFLICT ("key") DO UPDATE
SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP
WHERE EXISTS (
  SELECT 1 FROM headers
  WHERE headers."key" = EXCLUDED."key" AND headers.old_value = "SystemConfig"."value"
);

INSERT INTO "SystemConfig" ("key", "value") VALUES
  ('IBD_PRINT_COLUMN_FIL_PO_DATE', 'FIL PO Date'),
  ('IBD_PRINT_COLUMN_REFILL', 'Refill')
ON CONFLICT ("key") DO NOTHING;

COMMIT;
