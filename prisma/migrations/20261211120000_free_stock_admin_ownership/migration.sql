CREATE TABLE "FreeStockReservationOwnershipEvent" (
    "id" SERIAL NOT NULL,
    "bulkReservationId" VARCHAR(36),
    "reservationIds" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
    "actorId" INTEGER NOT NULL,
    "actorName" VARCHAR(255) NOT NULL,
    "ownerId" INTEGER NOT NULL,
    "ownerName" VARCHAR(255) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FreeStockReservationOwnershipEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "FreeStockReservationOwnershipEvent_bulkReservationId_idx"
ON "FreeStockReservationOwnershipEvent"("bulkReservationId");
