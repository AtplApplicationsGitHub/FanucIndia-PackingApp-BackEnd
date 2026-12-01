-- Case-insensitive to match Location Audit. PostgreSQL rejects this migration
-- if existing mappings conflict, leaving the mappings available for review.
CREATE UNIQUE INDEX "Location_plantCode_rackNumber_ci_key"
    ON "Location" ("plantCode", lower("rackNumber"));
