BEGIN;

ALTER TABLE "RfidTagPrintRow" ADD COLUMN "paddedTagNumber" TEXT;

-- Backfill legacy rows using the configured RFID character length (default 24).
-- Fail rather than truncate an existing tag or store an invalid EPC.
DO $$
DECLARE
    configured_length TEXT;
    tag_length INTEGER;
BEGIN
    SELECT "value" INTO configured_length
    FROM "SystemConfig"
    WHERE "key" = 'RFID_TAG_LENGTH';

    configured_length := COALESCE(configured_length, '24');
    IF btrim(configured_length) !~ '^[+]?[0-9]+$' THEN
        RAISE EXCEPTION 'RFID_TAG_LENGTH must be a multiple of 4 between 4 and 60 characters.';
    END IF;
    IF btrim(configured_length)::numeric NOT BETWEEN 4 AND 60 THEN
        RAISE EXCEPTION 'RFID_TAG_LENGTH must be a multiple of 4 between 4 and 60 characters.';
    END IF;
    tag_length := btrim(configured_length)::integer;
    IF tag_length % 4 <> 0 THEN
        RAISE EXCEPTION 'RFID_TAG_LENGTH must be a multiple of 4 between 4 and 60 characters.';
    END IF;

    IF EXISTS (
        SELECT 1 FROM "RfidTagPrintRow"
        WHERE char_length("tagNumber") NOT BETWEEN 1 AND tag_length
    ) THEN
        RAISE EXCEPTION 'Existing RFID Tag Numbers do not fit the configured length. Review these rows before migrating.';
    END IF;

    UPDATE "RfidTagPrintRow"
    SET "paddedTagNumber" = lpad("tagNumber", tag_length, '0');
END;
$$;

ALTER TABLE "RfidTagPrintRow" ALTER COLUMN "paddedTagNumber" SET NOT NULL;

COMMIT;
