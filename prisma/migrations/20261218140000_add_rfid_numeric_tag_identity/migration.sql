BEGIN;

CREATE TABLE "RfidTagIdentity" (
    "tagNumber" TEXT NOT NULL,
    "tagId" VARCHAR(24) NOT NULL,
    CONSTRAINT "RfidTagIdentity_pkey" PRIMARY KEY ("tagNumber"),
    CONSTRAINT "RfidTagIdentity_tagId_numeric_check" CHECK ("tagId" ~ '^[0-9]{24}$')
);
CREATE UNIQUE INDEX "RfidTagIdentity_tagId_key" ON "RfidTagIdentity"("tagId");
CREATE UNIQUE INDEX "RfidTagIdentity_tagNumber_tagId_key" ON "RfidTagIdentity"("tagNumber", "tagId");

ALTER TABLE "RfidTagPrintRow" ADD COLUMN "tagId" VARCHAR(24);

-- Backfill one unique 24-digit identity per original Tag Number, including
-- duplicates, without changing or removing any historical print records.
DO $$
DECLARE
    source_tag TEXT;
    generated_id TEXT;
BEGIN
    FOR source_tag IN SELECT DISTINCT "tagNumber" FROM "RfidTagPrintRow" ORDER BY "tagNumber"
    LOOP
        LOOP
            generated_id :=
                floor(100000000000 + random() * 900000000000)::bigint::text ||
                lpad(floor(random() * 1000000000000)::bigint::text, 12, '0');
            INSERT INTO "RfidTagIdentity" ("tagNumber", "tagId")
            VALUES (source_tag, generated_id)
            ON CONFLICT DO NOTHING;
            EXIT WHEN FOUND;
        END LOOP;
    END LOOP;
END;
$$;

UPDATE "RfidTagPrintRow" AS r
SET "tagId" = i."tagId"
FROM "RfidTagIdentity" AS i
WHERE r."tagNumber" = i."tagNumber";

ALTER TABLE "RfidTagPrintRow" ALTER COLUMN "tagId" SET NOT NULL;
CREATE INDEX "RfidTagPrintRow_tagNumber_tagId_idx" ON "RfidTagPrintRow"("tagNumber", "tagId");
ALTER TABLE "RfidTagPrintRow"
    ADD CONSTRAINT "RfidTagPrintRow_tagNumber_tagId_fkey"
    FOREIGN KEY ("tagNumber", "tagId")
    REFERENCES "RfidTagIdentity"("tagNumber", "tagId")
    ON DELETE RESTRICT ON UPDATE RESTRICT;

COMMIT;
