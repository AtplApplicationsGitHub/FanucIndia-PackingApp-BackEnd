BEGIN;

-- Rack identity remains permanent. Editor metadata may still be updated.
CREATE OR REPLACE FUNCTION "location_keep_rack_assignment"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE'
        AND NEW."id" IS NOT DISTINCT FROM OLD."id"
        AND NEW."plantCode" IS NOT DISTINCT FROM OLD."plantCode"
        AND NEW."masterBarcode" IS NOT DISTINCT FROM OLD."masterBarcode"
        AND NEW."createdAt" IS NOT DISTINCT FROM OLD."createdAt"
        AND NEW."createdBy" IS NOT DISTINCT FROM OLD."createdBy" THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Location rack assignments are permanent' USING ERRCODE = '23514';
END;
$$;

CREATE OR REPLACE FUNCTION "location_validate_level_assignment"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW."plantCode" IS DISTINCT FROM OLD."plantCode"
            OR NEW."masterBarcode" IS DISTINCT FROM OLD."masterBarcode"
            OR NEW."rackNumber" IS DISTINCT FROM OLD."rackNumber" THEN
            RAISE EXCEPTION 'Plant Code, Master Barcode and Rack Number cannot be changed'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP INDEX "LocationRack_plantCode_rackKey_key";
ALTER TABLE "LocationRack" DROP COLUMN "rackKey";

ALTER TABLE "Location"
    DROP CONSTRAINT "Location_pkey",
    DROP CONSTRAINT "Location_rack_number_format",
    ADD CONSTRAINT "Location_pkey" PRIMARY KEY ("plantCode", "masterBarcode", "rackNumber"),
    ADD CONSTRAINT "Location_rack_number_required" CHECK (btrim("rackNumber") <> '');
DROP INDEX "Location_plantCode_masterBarcode_idx";
CREATE INDEX "Location_plantCode_rackNumber_idx" ON "Location"("plantCode", "rackNumber");

COMMIT;
