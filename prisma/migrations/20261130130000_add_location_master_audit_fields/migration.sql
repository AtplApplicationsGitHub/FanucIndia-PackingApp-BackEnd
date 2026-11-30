BEGIN;

ALTER TABLE "Location"
  ADD COLUMN "createdAt" TIMESTAMPTZ(3),
  ADD COLUMN "createdBy" TEXT,
  ADD COLUMN "updatedAt" TIMESTAMPTZ(3),
  ADD COLUMN "updatedBy" TEXT;

ALTER TABLE "LocationRack"
  ADD COLUMN "createdAt" TIMESTAMPTZ(3),
  ADD COLUMN "createdBy" TEXT,
  ADD COLUMN "updatedAt" TIMESTAMPTZ(3),
  ADD COLUMN "updatedBy" TEXT;

-- Future inserts receive a timestamp. Existing creation dates are unknown.
ALTER TABLE "Location" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "LocationRack" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_TIMESTAMP;

-- Preserve permanent rack assignments while allowing updates to editor metadata.
CREATE OR REPLACE FUNCTION "location_keep_rack_assignment"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE'
        AND NEW."id" IS NOT DISTINCT FROM OLD."id"
        AND NEW."plantCode" IS NOT DISTINCT FROM OLD."plantCode"
        AND NEW."rackKey" IS NOT DISTINCT FROM OLD."rackKey"
        AND NEW."masterBarcode" IS NOT DISTINCT FROM OLD."masterBarcode"
        AND NEW."createdAt" IS NOT DISTINCT FROM OLD."createdAt"
        AND NEW."createdBy" IS NOT DISTINCT FROM OLD."createdBy" THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Location rack assignments are permanent' USING ERRCODE = '23514';
END;
$$;

COMMIT;
