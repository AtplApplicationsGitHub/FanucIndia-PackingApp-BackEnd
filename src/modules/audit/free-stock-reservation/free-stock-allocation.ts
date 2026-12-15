import { Prisma } from '@prisma/client';
import type { ReservationInput } from './free-stock-excel';

export type AllocationStock = {
  id: number;
  materialCode: string;
  storageBin: string | null;
  batch: string;
  certificateNo: string | null;
  stockQty: Prisma.Decimal;
  status: string;
  grDate: Date | null;
  updatedAt: Date;
  reservations: {
    id: number;
    reservedQty: Prisma.Decimal;
  }[];
};
export function getUnreservedQty(item: AllocationStock) {
  const reservedQty = item.reservations.reduce(
    (sum, reservation) => sum.plus(reservation.reservedQty),
    new Prisma.Decimal(0),
  );

  return Prisma.Decimal.max(0, item.stockQty.minus(reservedQty));
}

export type StockAllocationRequest = ReservationInput & { stockItemId?: number };

/** Excel requests use the existing quantity ranking. Manual requests use their selected stock row. */
export function allocateStock(
  lines: StockAllocationRequest[],
  items: AllocationStock[],
) {
  type AvailableStock = AllocationStock & {
    unreservedQty: Prisma.Decimal;
  };

  const eligible = new Map<string, AvailableStock[]>();
  const byId = new Map<number, AvailableStock>();

  for (const item of items) {
    const unreservedQty = getUnreservedQty(item);

    if (item.status === 'CLOSED' || !unreservedQty.greaterThan(0)) continue;

    const key = item.materialCode.trim().toUpperCase();

    const bucket = eligible.get(key) ?? [];

    if (!eligible.has(key)) {
      eligible.set(key, bucket);
    }

    const stock = { ...item, unreservedQty };
    bucket.push(stock);
    byId.set(item.id, stock);
  }

  const pools = new Map(
    [...eligible].map(([code, rows]) => {
      const take = (remaining: Prisma.Decimal): AvailableStock | undefined => {
        let best: AvailableStock | undefined;

        for (const row of rows) {
          if (!row.unreservedQty.greaterThan(0)) {
            continue;
          }

          if (!best) {
            best = row;
            continue;
          }

          const distance = row.unreservedQty.minus(remaining).abs();

          const bestDistance = best.unreservedQty.minus(remaining).abs();

          const comparison =
            distance.comparedTo(bestDistance) ||
            best.unreservedQty.comparedTo(row.unreservedQty) ||
            (row.grDate?.getTime() ?? Infinity) -
              (best.grDate?.getTime() ?? Infinity) ||
            row.id - best.id;

          if (comparison < 0) {
            best = row;
          }
        }

        return best;
      };

      return [code, { take }] as const;
    }),
  );

  let requestedQty = new Prisma.Decimal(0),
    allocatedQty = new Prisma.Decimal(0);
  const counts = { allocated: 0, partial: 0, notAllocated: 0 };
  const allocation = lines.map((line) => {
    let remaining = new Prisma.Decimal(line.qty);
    const allocations: {
      stockItemId: number;
      storageBin: string | null;
      batch: string;
      certificateNo: string | null;
      stockQty: string;
      allocatedQty: string;
      version: string;
    }[] = [];
    const exact = line.stockItemId === undefined ? undefined : byId.get(line.stockItemId);
    const pool = line.stockItemId === undefined ? pools.get(line.materialCode) : undefined;
    while (remaining.greaterThan(0)) {
      const best = pool ? pool.take(remaining) : exact;
      if (!best || !best.unreservedQty.greaterThan(0)) break;
      if (exact && exact.materialCode.trim().toUpperCase() !== line.materialCode) break;
      const amount = Prisma.Decimal.min(remaining, best.unreservedQty);
      allocations.push({
        stockItemId: best.id,
        storageBin: best.storageBin,
        batch: best.batch,
        certificateNo: best.certificateNo,
        stockQty: best.stockQty.toFixed(),
        allocatedQty: amount.toFixed(),
        version: best.updatedAt.toISOString(),
      });
      remaining = remaining.minus(amount);
      best.unreservedQty = best.unreservedQty.minus(amount);
    }
    const requested = new Prisma.Decimal(line.qty),
      allocated = requested.minus(remaining);
    requestedQty = requestedQty.plus(requested);
    allocatedQty = allocatedQty.plus(allocated);
    const status = allocated.equals(0)
      ? 'NOT_ALLOCATED'
      : remaining.greaterThan(0)
        ? 'PARTIAL'
        : 'ALLOCATED';
    if (status === 'ALLOCATED') counts.allocated++;
    else if (status === 'PARTIAL') counts.partial++;
    else counts.notAllocated++;
    return {
      ...line,
      requestedQty: requested.toFixed(),
      allocatedQty: allocated.toFixed(),
      pendingQty: remaining.toFixed(),
      status,
      remarks:
        status === 'ALLOCATED'
          ? 'Fully allocated.'
          : status === 'PARTIAL'
            ? 'Partially allocated; remaining quantity is unavailable.'
            : line.stockItemId === undefined
              ? 'No unreserved stock is available.'
              : 'No unreserved stock is available on the selected batch row.',
      allocations,
    };
  });
  return {
    lines: allocation,
    summary: {
      ...counts,
      requestedQty: requestedQty.toFixed(),
      allocatedQty: allocatedQty.toFixed(),
      pendingQty: requestedQty.minus(allocatedQty).toFixed(),
    },
    totalRows: lines.length,
    canConfirm: allocatedQty.greaterThan(0),
  };
}
