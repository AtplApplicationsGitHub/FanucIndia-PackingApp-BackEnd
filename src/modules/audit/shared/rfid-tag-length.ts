import { ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

export const RFID_TAG_LENGTH_KEY = 'RFID_TAG_LENGTH';
export const DEFAULT_RFID_TAG_LENGTH = 24;

// This configuration is a character count, not a bit count.
export async function getRfidTagLength(db: Pick<Prisma.TransactionClient, 'systemConfig'>) {
  const config = await db.systemConfig.findUnique({ where: { key: RFID_TAG_LENGTH_KEY }, select: { value: true } });
  const length = config ? Number(config.value) : DEFAULT_RFID_TAG_LENGTH;
  if (!Number.isInteger(length) || length < 4 || length > 60 || length % 4 !== 0) {
    throw new ServiceUnavailableException('RFID_TAG_LENGTH must be a multiple of 4 between 4 and 60 characters.');
  }
  return length;
}

export function paddedRfidValue(value: string, length: number): string | null {
  const chars = Array.from(value);
  return chars.length && chars.length <= length ? '0'.repeat(length - chars.length) + value : null;
}
