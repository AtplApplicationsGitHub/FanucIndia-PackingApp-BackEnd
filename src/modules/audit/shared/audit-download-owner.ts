import { BadRequestException, ConflictException } from '@nestjs/common';

export function readAuditDownloadOwner(header: string | string[] | undefined): string | null {
  if (header === undefined) return null;
  if (typeof header !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(header)) {
    throw new BadRequestException('Invalid audit device ID.');
  }
  return header.toLowerCase();
}

export function auditDownloadedElsewhere() {
  return new ConflictException({
    code: 'AUDIT_DOWNLOADED_ELSEWHERE',
    message: 'This audit was already downloaded. Continue on the original device and server.',
  });
}

export function assertAuditDownloadOwner(saved: string | null, requested: string | null) {
  if (saved !== null && saved !== requested) throw auditDownloadedElsewhere();
}
