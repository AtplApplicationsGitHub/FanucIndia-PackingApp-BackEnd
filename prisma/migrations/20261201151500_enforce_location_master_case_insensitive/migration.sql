BEGIN;

LOCK TABLE "LocationRack", "Location" IN SHARE ROW EXCLUSIVE MODE;

-- Stop before changing any indexes if legacy rows would conflict.
DO $$
DECLARE
    duplicate_barcode text;
    duplicate_plant text;
    duplicate_rack text;
BEGIN
    SELECT lower("masterBarcode" COLLATE "C") INTO duplicate_barcode
    FROM "LocationRack"
    GROUP BY lower("masterBarcode" COLLATE "C")
    HAVING count(*) > 1
    LIMIT 1;

    IF FOUND THEN
        RAISE EXCEPTION 'Location Master contains duplicate Master Barcode values for "%". Resolve the case variants before applying this migration.', duplicate_barcode;
    END IF;

    SELECT lower("plantCode"), lower("rackNumber") INTO duplicate_plant, duplicate_rack
    FROM "Location"
    GROUP BY lower("plantCode"), lower("rackNumber")
    HAVING count(*) > 1
    LIMIT 1;

    IF FOUND THEN
        RAISE EXCEPTION 'Location Master contains duplicate Rack Number values for "%" in plant "%". Resolve the case variants before applying this migration.', duplicate_rack, duplicate_plant;
    END IF;
END;
$$;

CREATE UNIQUE INDEX "LocationRack_masterBarcode_ci_key"
    ON "LocationRack" (lower("masterBarcode" COLLATE "C"));
DROP INDEX IF EXISTS "Location_plantCode_rackNumber_ci_key";
CREATE UNIQUE INDEX "Location_plantCode_rackNumber_ci_key"
    ON "Location" (lower("plantCode"), lower("rackNumber"));

COMMIT;
