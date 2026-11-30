import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { AUDIT_OPERATOR_OPEN_STATUSES, AUDIT_STATUS, AuditStatus } from '../shared/audit.constants';
import { classifyLocationReads } from './location-audit-scan';

const auditFields = { id: true, auditNo: true, auditName: true, plantCode: true, status: true } as const;

@Injectable()
export class LocationAuditMobileService {
  constructor(private readonly prisma: PrismaService) {}

  async myTasks(operatorId: number) {
    const tasks = await this.prisma.locationAudit.findMany({
      where: {
        status: { in: AUDIT_OPERATOR_OPEN_STATUSES },
        bins: { some: { operatorId, uploadedAt: null } },
      },
      select: {
        ...auditFields,
        bins: { where: { operatorId, uploadedAt: null }, select: { downloadedAt: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const data = tasks.map(({ bins, ...audit }) => ({
      ...audit,
      pendingBins: bins.length,
      downloaded: bins.some((bin) => bin.downloadedAt !== null),
    }));
    return { message: 'Location Audit tasks fetched successfully.', data };
  }

  async download(id: number, operatorId: number) {
    const data = await this.prisma.$transaction(async (tx) => {
      await this.lockAudit(tx, id);
      const audit = await tx.locationAudit.findUniqueOrThrow({
        where: { id },
        select: {
          ...auditFields,
          bins: {
            where: { operatorId },
            orderBy: { storageBin: 'asc' },
            select: {
              id: true, storageBin: true, masterBarcode: true, uploadedAt: true,
              expectedOrders: {
                orderBy: { rowNumber: 'asc' },
                select: { id: true, soNo: true, ydNumber: true },
              },
            },
          },
        },
      });
      if (!audit.bins.length) throw new ForbiddenException('This audit is not assigned to you.');
      if (!AUDIT_OPERATOR_OPEN_STATUSES.includes(audit.status as AuditStatus) ||
          audit.bins.every((bin) => bin.uploadedAt)) {
        throw new ConflictException('Your bins for this audit have already been submitted.');
      }
      if (audit.status === AUDIT_STATUS.ASSIGNED) {
        await tx.locationAudit.update({ where: { id }, data: { status: AUDIT_STATUS.IN_PROGRESS } });
      }
      await tx.locationAuditBin.updateMany({
        where: { auditId: id, operatorId, downloadedAt: null },
        data: { downloadedAt: new Date() },
      });
      return { ...audit, status: AUDIT_STATUS.IN_PROGRESS };
    });
    return { message: 'Location Audit downloaded.', data };
  }

  async submit(
    id: number,
    binId: number,
    operatorId: number,
    input: { masterBarcode: string; submissionId: string; codes: string[] },
  ) {
    const codes = [...new Set(input.codes.map((code) => code.trim().toUpperCase()))];
    const data = await this.prisma.$transaction(async (tx) => {
      const audit = await this.lockAudit(tx, id);
      const bin = await tx.locationAuditBin.findFirst({
        where: { id: binId, auditId: id },
        include: { expectedOrders: { orderBy: { rowNumber: 'asc' } } },
      });
      if (!bin) throw new NotFoundException('Location Audit bin was not found.');
      if (bin.operatorId !== operatorId) throw new ForbiddenException('This bin is not assigned to you.');
      if (bin.masterBarcode !== input.masterBarcode) throw new BadRequestException('Master barcode does not match this bin.');
      const result = classifyLocationReads(bin.expectedOrders, codes);

      if (bin.uploadedAt) {
        const saved = bin.scanResult as { reads?: { code: string }[] } | null;
        if (bin.submissionId !== input.submissionId ||
            JSON.stringify(saved?.reads?.map((read) => read.code)) !== JSON.stringify(codes)) {
          throw new ConflictException('This bin has already been submitted.');
        }
        return { binId, uploadedAt: bin.uploadedAt, auditStatus: audit.status };
      }
      if (audit.status !== AUDIT_STATUS.IN_PROGRESS || !bin.downloadedAt) {
        throw new ConflictException('Download the assigned bins before submitting.');
      }
      const uploadedAt = new Date();
      await tx.locationAuditBin.update({
        where: { id: binId },
        data: { uploadedAt, submissionId: input.submissionId, scanResult: result },
      });
      const remaining = await tx.locationAuditBin.count({ where: { auditId: id, uploadedAt: null } });
      const auditStatus = remaining ? AUDIT_STATUS.IN_PROGRESS : AUDIT_STATUS.RECONCILIATION_PENDING;
      if (!remaining) await tx.locationAudit.update({ where: { id }, data: { status: auditStatus } });
      return { binId, uploadedAt, auditStatus };
    });
    return { message: 'Location Audit bin submitted.', data };
  }

  private async lockAudit(tx: Prisma.TransactionClient, id: number) {
    // Serialize downloads and submissions with admin deletion and with other operators.
    const [audit] = await tx.$queryRaw<{ status: string }[]>`
      SELECT "status" FROM "LocationAudit" WHERE "id" = ${id} FOR UPDATE
    `;
    if (!audit) throw new NotFoundException('Location Audit was not found.');
    return audit;
  }
}
