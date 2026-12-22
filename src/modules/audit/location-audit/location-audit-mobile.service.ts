import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { AUDIT_OPERATOR_OPEN_STATUSES, AUDIT_STATUS, AuditStatus } from '../shared/audit.constants';
import { assertAuditDownloadOwner, auditDownloadedElsewhere } from '../shared/audit-download-owner';
import { classifyLocationReads } from './location-audit-scan';

const auditFields = { id: true, auditNo: true, auditName: true, plantCode: true, status: true, createdAt: true, rfidTagLength: true } as const;

function normalizedManualCodes(codes: string[], manual: string[] = []) {
  const normalized = [...new Set(manual.map(code => code.trim().toUpperCase()))].sort();
  const all = new Set(codes);
  if (normalized.some(code => !all.has(code))) throw new BadRequestException('Manual codes must be included in the submitted codes.');
  return normalized;
}

export function foreignLocationAuditBin(operatorId: number, ownerId: string | null): Prisma.LocationAuditBinWhereInput {
  return {
    operatorId,
    uploadedAt: null,
    AND: [
      { downloadOwnerId: { not: null } },
      ...(ownerId ? [{ NOT: { downloadOwnerId: ownerId } }] : []),
    ],
  };
}

@Injectable()
export class LocationAuditMobileService {
  constructor(private readonly prisma: PrismaService) {}

  async myTasks(operatorId: number, ownerId: string | null) {
    const tasks = await this.prisma.locationAudit.findMany({
      where: {
        status: { in: AUDIT_OPERATOR_OPEN_STATUSES },
        bins: {
          some: { operatorId, uploadedAt: null },
          none: foreignLocationAuditBin(operatorId, ownerId),
        },
      },
      select: {
        ...auditFields,
        bins: { where: { operatorId }, select: { downloadedAt: true, downloadOwnerId: true, uploadedAt: true, masterBarcode: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const data = tasks.map(({ bins, ...audit }) => {
      const pending = bins.filter((bin) => !bin.uploadedAt);
      return {
        ...audit,
        // Pre-migration downloads can continue from the saved copy but cannot be claimed by another handheld.
        canDownload: pending.every((bin) => bin.downloadOwnerId !== null || bin.downloadedAt === null),
        pendingBins: pending.length,
        pendingRacks: new Set(pending.map((bin) => bin.masterBarcode)).size,
        rackCount: new Set(bins.map((bin) => bin.masterBarcode)).size,
        downloaded: pending.some((bin) => bin.downloadedAt !== null),
      };
    });
    return { message: 'Location Audit tasks fetched successfully.', data };
  }

  async download(id: number, operatorId: number, ownerId: string | null) {
    if (!ownerId) throw new BadRequestException('Update the handheld app before downloading audits.');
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
              id: true, storageBin: true, masterBarcode: true, uploadedAt: true, scanResult: true,
              downloadedAt: true, downloadOwnerId: true,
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
      const pending = audit.bins.filter((bin) => !bin.uploadedAt);
      if (pending.some((bin) =>
        bin.downloadOwnerId === null ? bin.downloadedAt !== null : bin.downloadOwnerId !== ownerId,
      )) {
        throw auditDownloadedElsewhere();
      }
      if (audit.status === AUDIT_STATUS.ASSIGNED) {
        await tx.locationAudit.update({ where: { id }, data: { status: AUDIT_STATUS.IN_PROGRESS } });
      }
      await tx.locationAuditBin.updateMany({
        where: { auditId: id, operatorId, uploadedAt: null, downloadedAt: null, downloadOwnerId: null },
        data: { downloadedAt: new Date(), downloadOwnerId: ownerId },
      });
      const groups = new Map<string, typeof audit.bins>();
      for (const bin of audit.bins) {
        const group = groups.get(bin.masterBarcode) ?? [];
        group.push(bin);
        groups.set(bin.masterBarcode, group);
      }
      const barcodes = [...groups.keys()];
      const [masterLevels, auditLevels] = await Promise.all([
        tx.location.findMany({
          where: { plantCode: { equals: audit.plantCode, mode: 'insensitive' }, masterBarcode: { in: barcodes } },
          select: { masterBarcode: true, rackNumber: true },
        }),
        tx.locationAuditBin.findMany({
          where: { auditId: id, masterBarcode: { in: barcodes } },
          select: { masterBarcode: true, storageBin: true },
        }),
      ]);
      const occupied = new Set(auditLevels.map((bin) =>
      JSON.stringify([bin.masterBarcode, bin.storageBin.toUpperCase()])
      ));
      const emptyLevels = new Map<string, string[]>();
      for (const level of masterLevels) {
      if (occupied.has(JSON.stringify([
      level.masterBarcode,
      level.rackNumber.toUpperCase()
      ]))) continue;
        const group = emptyLevels.get(level.masterBarcode) ?? [];
        group.push(level.rackNumber);
        emptyLevels.set(level.masterBarcode, group);
      }
      const racks = barcodes.sort().map((masterBarcode) => {
        const assigned = groups.get(masterBarcode)!;
        const levels = [
          ...assigned.map((bin) => ({ storageBin: bin.storageBin, binId: bin.id })),
          ...(emptyLevels.get(masterBarcode) ?? []).map((storageBin) => ({ storageBin, binId: null })),
        ];
        levels.sort((a, b) => a.storageBin.localeCompare(b.storageBin, 'en', { numeric: true }));
        return { masterBarcode, levels };
      });
      const bins = audit.bins.map(({ downloadOwnerId: _owner, downloadedAt: _downloadedAt, ...bin }) => bin);
      return { ...audit, bins, racks, status: AUDIT_STATUS.IN_PROGRESS };
    });
    return { message: 'Location Audit downloaded.', data };
  }

  async startRack(id: number, operatorId: number, ownerId: string | null, input: { masterBarcode: string; startedAt: string }) {
    if (!ownerId) throw new BadRequestException('X-Audit-Device-Id is required.');
    await this.prisma.$transaction(async (tx) => {
      const audit = await this.lockAudit(tx, id);
      const bins = await tx.locationAuditBin.findMany({
        where: { auditId: id, operatorId, masterBarcode: {
        equals: input.masterBarcode.replace(/[\\%_]/g, '\\$&'),
        mode: 'insensitive'
        }, uploadedAt: null },
      });
      if (!bins.length) throw new ForbiddenException('This rack is not assigned to you or was already submitted.');
      for (const bin of bins) assertAuditDownloadOwner(bin.downloadOwnerId, ownerId);
      if (audit.status !== AUDIT_STATUS.IN_PROGRESS || bins.some((bin) => !bin.downloadedAt || bin.downloadOwnerId !== ownerId)) {
        throw new ConflictException('Download the assigned rack on this device before scanning.');
      }
      await tx.locationAuditBin.updateMany({
        where: { id: { in: bins.map((bin) => bin.id) }, startedAt: null },
        data: { startedAt: new Date(input.startedAt) },
      });
    });
    return { message: 'Rack start time saved.' };
  }

  async submitRack(
    id: number,
    operatorId: number,
    ownerId: string | null,
    input: { masterBarcode: string; submissionId: string; codes: string[]; manualCodes?: string[]; startedAt?: string | null },
  ) {
    const codes = [...new Set(input.codes.map((code) => code.trim().toUpperCase()))].sort();
    const manualCodes = normalizedManualCodes(codes, input.manualCodes);
    const data = await this.prisma.$transaction(async (tx) => {
      const audit = await this.lockAudit(tx, id);
      const bins = await tx.locationAuditBin.findMany({
        where: { auditId: id, operatorId, masterBarcode: {
        equals: input.masterBarcode.replace(/[\\%_]/g, '\\$&'),
        mode: 'insensitive'
        }, },
        orderBy: { id: 'asc' },
        include: { expectedOrders: { orderBy: { rowNumber: 'asc' } } },
      });
      if (!bins.length) throw new ForbiddenException('This rack is not assigned to you in this audit.');
      for (const bin of bins) assertAuditDownloadOwner(bin.downloadOwnerId, ownerId);

      const submitted = bins.filter((bin) => bin.uploadedAt && bin.submissionId === input.submissionId);
      if (submitted.length) {
        const saved = submitted[0].scanResult as { rackSubmissionCodes?: string[]; manualCodes?: string[] } | null;
        if (JSON.stringify(saved?.rackSubmissionCodes) !== JSON.stringify(codes) ||
            JSON.stringify(saved?.manualCodes ?? []) !== JSON.stringify(manualCodes)) {
          throw new ConflictException('This submission ID has already been used.');
        }
        return {
          binResults: submitted.map((bin) => ({ binId: bin.id, scanResult: bin.scanResult })),
          uploadedAt: submitted[0].uploadedAt!,
          auditStatus: audit.status,
        };
      }

      const pending = bins.filter((bin) => !bin.uploadedAt);
      if (!pending.length) throw new ConflictException('This rack has already been submitted.');
      if (audit.status !== AUDIT_STATUS.IN_PROGRESS || pending.some((bin) => !bin.downloadedAt)) {
        throw new ConflictException('Download the assigned rack before submitting.');
      }

      const result = classifyLocationReads(bins.flatMap((bin) => bin.expectedOrders), codes, audit.rfidTagLength, manualCodes);
      const missing = new Set(result.missingOrderIds);
      const readsByOrder = new Map<number, typeof result.reads>();
      const unknown: typeof result.reads = [];
      for (const read of result.reads) {
        if (read.expectedOrderId === null) {
          unknown.push(read);
        } else {
          const reads = readsByOrder.get(read.expectedOrderId) ?? [];
          reads.push(read);
          readsByOrder.set(read.expectedOrderId, reads);
        }
      }
      const uploadedAt = new Date();
      const binResults: { binId: number; scanResult: typeof result }[] = [];
      for (const bin of pending) {
        const reads = bin.expectedOrders.flatMap((order) => readsByOrder.get(order.id) ?? []);
        // Keep unknowns once under the first submitted bin and retain the input there for retry validation.
        const first = bin.id === pending[0].id;
        const scanResult = {
          reads: first ? [...reads, ...unknown] : reads,
          missingOrderIds: bin.expectedOrders.filter((order) => missing.has(order.id)).map((order) => order.id),
        };
        await tx.locationAuditBin.update({
          where: { id: bin.id },
          data: {
            uploadedAt,
            startedAt: bin.startedAt ?? (input.startedAt ? new Date(input.startedAt) : null),
            submissionId: input.submissionId,
            scanResult: {
              ...scanResult,
              ...(first ? { rackSubmissionCodes: codes, manualCodes } : {}),
            },
          },
        });
        binResults.push({ binId: bin.id, scanResult });
      }
      const remaining = await tx.locationAuditBin.count({ where: { auditId: id, uploadedAt: null } });
      const auditStatus = remaining ? AUDIT_STATUS.IN_PROGRESS : AUDIT_STATUS.RECONCILIATION_PENDING;
      if (!remaining) await tx.locationAudit.update({ where: { id }, data: { status: auditStatus } });
      return { binResults, uploadedAt, auditStatus };
    });
    return { message: 'Location Audit rack submitted.', data };
  }

  async submit(
    id: number,
    binId: number,
    operatorId: number,
    ownerId: string | null,
    input: { masterBarcode: string; submissionId: string; codes: string[]; manualCodes?: string[]; startedAt?: string | null },
  ) {
    const codes = [...new Set(input.codes.map((code) => code.trim().toUpperCase()))];
    const manualCodes = normalizedManualCodes(codes, input.manualCodes);
    const data = await this.prisma.$transaction(async (tx) => {
      const audit = await this.lockAudit(tx, id);
      const bin = await tx.locationAuditBin.findFirst({
        where: { id: binId, auditId: id },
        include: { expectedOrders: { orderBy: { rowNumber: 'asc' } } },
      });
      if (!bin) throw new NotFoundException('Location Audit bin was not found.');
      if (bin.operatorId !== operatorId) throw new ForbiddenException('This bin is not assigned to you.');
      assertAuditDownloadOwner(bin.downloadOwnerId, ownerId);
      if (bin.masterBarcode !== input.masterBarcode) throw new BadRequestException('Master barcode does not match this bin.');
      const result = classifyLocationReads(bin.expectedOrders, codes, audit.rfidTagLength, manualCodes);

      if (bin.uploadedAt) {
          const saved = bin.scanResult as { reads?: { code: string }[]; manualCodes?: string[] } | null;
        if (bin.submissionId !== input.submissionId ||
             JSON.stringify(saved?.reads?.map((read) => read.code)) !== JSON.stringify(codes) ||
             JSON.stringify(saved?.manualCodes ?? []) !== JSON.stringify(manualCodes)) {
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
        data: { uploadedAt, startedAt: bin.startedAt ?? (input.startedAt ? new Date(input.startedAt) : null), submissionId: input.submissionId, scanResult: { ...result, manualCodes } },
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
    const [audit] = await tx.$queryRaw<{ status: string; rfidTagLength: number }[]>`
      SELECT "status", "rfidTagLength" FROM "LocationAudit" WHERE "id" = ${id} FOR UPDATE
    `;
    if (!audit) throw new NotFoundException('Location Audit was not found.');
    return audit;
  }
}
