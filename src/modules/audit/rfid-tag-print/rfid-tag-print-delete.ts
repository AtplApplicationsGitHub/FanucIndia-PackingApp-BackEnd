import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

const BATCH_SIZE = 500;

// Call only after locking every target active print row in ascending id order.
// Both the RFID print job and the two deletion entry points use that lock order.
export async function softDeleteLockedRfidRows(
  tx: Prisma.TransactionClient,
  ids: number[],
  deletedBy: string,
) {
  if (!ids.length) return { deletedCount: 0 };
  const batches: number[][] = [];
  for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
    batches.push(ids.slice(offset, offset + BATCH_SIZE));
  }
  // Check every batch before deleting anything. The surrounding transaction
  // guarantees all-or-nothing deletion, even for large audits.
  for (const batch of batches) {
    const pending = await tx.rfidTagPrintLog.findFirst({
      where: { rowId: { in: batch }, status: 'PENDING' },
      select: { id: true },
    });
    if (pending) {
      throw new ConflictException('A selected RFID tag has a pending print job. Verify the print status before deleting.');
    }
  }
  const deletedAt = new Date();
  let deletedCount = 0;
  for (const batch of batches) {
    const { count } = await tx.rfidTagPrintRow.updateMany({
      where: { id: { in: batch }, deletedAt: null },
      data: { deletedAt, deletedBy },
    });
    deletedCount += count;
  }
  return { deletedCount };
}
