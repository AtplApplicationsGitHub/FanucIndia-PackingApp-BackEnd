import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { AUDIT_OPERATOR_OPEN_STATUSES, AUDIT_STATUS } from '../shared/audit.constants';
import { assertAuditDownloadOwner } from '../shared/audit-download-owner';
import { CatalogReads, classifyFourthAxisCatalogReads, classifyFourthAxisReads, normalizeFourthAxisCode } from './fourth-axis-scan';

export function fourthAxisVisibility(operatorId: number, ownerId: string | null): Prisma.FourthAxisAuditWhereInput {
  return {
    operatorId,
    status: { in: AUDIT_OPERATOR_OPEN_STATUSES },
    OR: [{ downloadOwnerId: null }, ...(ownerId ? [{ downloadOwnerId: ownerId }] : [])],
  };
}

@Injectable()
export class FourthAxisMobileService {
  constructor(private readonly prisma: PrismaService) {}

  async myTasks(operatorId: number, ownerId: string | null) {
    const tasks = await this.prisma.fourthAxisAudit.findMany({
      where: fourthAxisVisibility(operatorId, ownerId),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true, auditNo: true, auditName: true, status: true, createdAt: true,
        _count: { select: { lines: true } },
      },
    });
    return { data: tasks.map(({ _count, ...audit }) => ({ ...audit, expectedTagCount: _count.lines })) };
  }

  async download(id: number, operatorId: number, ownerId: string | null) {
    const device = this.requireDevice(ownerId);
    const data = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.fourthAxisAudit.updateMany({
        where: { id, operatorId, status: AUDIT_STATUS.ASSIGNED, downloadOwnerId: null },
        data: { status: AUDIT_STATUS.IN_PROGRESS, downloadOwnerId: device, downloadedAt: new Date() },
      });
      const audit = await tx.fourthAxisAudit.findFirst({
        where: { id, operatorId },
        include: { lines: { orderBy: { rowNumber: 'asc' }, select: { id: true, rowNumber: true, tagNumber: true, tagId: true, classification: true } } },
      });
      if (!audit) throw new NotFoundException('This 4th Axis audit is not assigned to you.');
      assertAuditDownloadOwner(audit.downloadOwnerId, device);
      if (audit.status !== AUDIT_STATUS.IN_PROGRESS || (!claimed.count && audit.downloadOwnerId !== device)) {
        throw new ConflictException('This audit is no longer available for scanning.');
      }
      const { auditNo, auditName, status, createdAt, lines } = audit;
      const classifications = [...new Set(lines.flatMap(({ classification }) => classification ? [classification] : []))].sort();
      return { id, auditNo, auditName, status, createdAt, lines, classifications, rfidTagLength: audit.rfidTagLength };
    });
    return { data };
  }

  async start(id: number, operatorId: number, ownerId: string | null, startedAt: string) {
    const device = this.requireDevice(ownerId);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "FourthAxisAudit" WHERE id = ${id} AND "operatorId" = ${operatorId} FOR UPDATE`;
      const audit = await tx.fourthAxisAudit.findFirst({ where: { id, operatorId } });
      if (!audit) throw new NotFoundException('This 4th Axis audit is not assigned to you.');
      assertAuditDownloadOwner(audit.downloadOwnerId, device);
      if (audit.status !== AUDIT_STATUS.IN_PROGRESS || audit.downloadOwnerId !== device || !audit.downloadedAt) {
        throw new ConflictException('Download the audit on this device before scanning.');
      }
      if (!audit.startedAt) await tx.fourthAxisAudit.update({ where: { id }, data: { startedAt: new Date(startedAt) } });
    });
    return { message: 'Audit start time saved.' };
  }

  async submit(id: number, operatorId: number, ownerId: string | null, submissionId: string, codes: string[], startedAt?: string | null, catalogReads?: CatalogReads[]) {
    const device = this.requireDevice(ownerId);
    const data = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "FourthAxisAudit" WHERE id = ${id} AND "operatorId" = ${operatorId} FOR UPDATE`;
      const audit = await tx.fourthAxisAudit.findFirst({
        where: { id, operatorId },
        include: { lines: { select: { id: true, tagNumber: true, tagId: true }, orderBy: { rowNumber: 'asc' } } },
      });
      if (!audit) throw new NotFoundException('This 4th Axis audit is not assigned to you.');
      assertAuditDownloadOwner(audit.downloadOwnerId, device);
      if (audit.downloadOwnerId !== device) throw new ConflictException('Download the audit on this device before syncing.');

      const result = (() => {
        if (catalogReads == null) return classifyFourthAxisReads(audit.lines, codes, audit.rfidTagLength);
        try {
          const scoped = classifyFourthAxisCatalogReads(audit.lines, catalogReads, audit.rfidTagLength);
          const flat = [...new Set(codes.map(normalizeFourthAxisCode))].sort();
          if (JSON.stringify(flat) !== JSON.stringify(scoped.codes)) throw new Error('Catalog reads do not match the submitted RFID codes.');
          return scoped;
        } catch (error) {
          throw new BadRequestException(error instanceof Error ? error.message : 'Invalid catalog reads.');
        }
      })();
      if (audit.submissionId === submissionId && audit.uploadedAt && audit.scanResult) {
        const prior = audit.scanResult as { codes?: string[]; catalogReads?: CatalogReads[] };
        const scopeKey = (entries?: CatalogReads[]) => entries?.map(({ tagNumber, codes }) => [tagNumber, codes]);
        if (JSON.stringify(prior.codes) !== JSON.stringify(result.codes) ||
            JSON.stringify(scopeKey(prior.catalogReads)) !== JSON.stringify(scopeKey(result.catalogReads))) {
          throw new ConflictException('This submission ID was already used with a different set of scans.');
        }
        return { id, status: audit.status, uploadedAt: audit.uploadedAt };
      }
      if (audit.status !== AUDIT_STATUS.IN_PROGRESS || audit.submissionId) {
        throw new ConflictException('This audit has already been submitted or is no longer available.');
      }

      return tx.fourthAxisAudit.update({
        where: { id },
        data: {
          status: AUDIT_STATUS.RECONCILIATION_PENDING,
          uploadedAt: new Date(),
          startedAt: audit.startedAt ?? (startedAt ? new Date(startedAt) : null),
          submissionId,
          scanResult: result,
        },
        select: { id: true, status: true, uploadedAt: true },
      });
    });
    return { message: 'Audit sent for Reconciliation.', data };
  }

  private requireDevice(owner: string | null) {
    if (!owner) throw new BadRequestException('X-Audit-Device-Id is required.');
    return owner;
  }
}
