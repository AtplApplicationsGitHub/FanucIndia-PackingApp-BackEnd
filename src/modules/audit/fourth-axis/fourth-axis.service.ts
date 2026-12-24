import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { AuditOperatorsService } from '../shared/audit-operators.service';
import { AUDIT_NO_REGISTRY, AUDIT_STATUS, AUDIT_STATUS_VALUES, AUDIT_TYPE, toStatusFilter } from '../shared/audit.constants';
import { nextAuditNo } from '../shared/audit-number.util';
import { FOURTH_AXIS_TAG_ID_LENGTH } from './fourth-axis-scan';
import { ReleaseFourthAxisDto } from './fourth-axis.dto';
import { readFourthAxisWorkbook } from './fourth-axis.excel';

const BATCH_SIZE = 500;

type ListFilters = {
  search?: string;
  status?: string;
  createdAt?: Prisma.DateTimeFilter;
  page: number;
  limit: number;
};

@Injectable()
export class FourthAxisService {
  private readonly logger = new Logger(FourthAxisService.name);

  constructor(private readonly prisma: PrismaService, private readonly operators: AuditOperatorsService) {}

  async preview(file?: Express.Multer.File, tagColumn?: number) {
    const upload = await readFourthAxisWorkbook(file, tagColumn);
    if (upload.selectedColumn === null) return { data: upload };

    // Apply the same validation again before release in case the master changes.
    await this.classify(this.prisma, upload.rows);
    return { data: upload };
  }

  async release(file: Express.Multer.File | undefined, dto: ReleaseFourthAxisDto, userId: number, userName: string) {
    const upload = await readFourthAxisWorkbook(file, dto.tagColumn);
    if (upload.selectedColumn === null) throw new BadRequestException('Choose the Tag Number / Tag ID column.');

    const data = await this.prisma.$transaction(async (tx) => {
      const { valid } = await this.operators.checkOperatorIds([dto.operatorId], AUDIT_TYPE.FREE_STOCK, tx);
      const operator = valid.get(dto.operatorId);
      if (!operator) {
        throw new BadRequestException('Select a Terminal Operator with 4th Axis module access.');
      }
      const classified = await this.classify(tx, upload.rows);
      const sequence = AUDIT_NO_REGISTRY.FREE_STOCK;
      const auditNo = await nextAuditNo(tx, {
        ...sequence,
        findLastAuditNo: async (startsWith) => (await tx.fourthAxisAudit.findFirst({
          where: { auditNo: { startsWith } },
          orderBy: { auditNo: 'desc' },
          select: { auditNo: true },
        }))?.auditNo ?? null,
      });
      const audit = await tx.fourthAxisAudit.create({
        data: {
          rfidTagLength: FOURTH_AXIS_TAG_ID_LENGTH,
          auditNo, auditName: dto.auditName, fileName: upload.fileName,
          operatorId: operator.id, operatorName: operator.name,
          createdById: userId, createdByName: userName,
        },
      });
      for (let i = 0; i < classified.length; i += BATCH_SIZE) {
        await tx.fourthAxisAuditLine.createMany({
          data: classified.slice(i, i + BATCH_SIZE).map((row) => ({ auditId: audit.id, ...row })),
        });
      }
      const classifications = [...new Set(classified.flatMap((row) => row.classification ? [row.classification] : []))].sort();
      return { ...audit, expectedTagCount: classified.length, classifications };
    }, { timeout: 60000 });
    return { message: '4th Axis audit released successfully.', data };
  }

  private async classify(
    db: Pick<Prisma.TransactionClient, 'materialBarcode' | 'rfidTagIdentity'>,
    rows: { rowNumber: number; tagNumber: string }[],
  ) {
    // A Tag Number can now identify several physical labels. A unique Tag ID
    // disambiguates them without changing the stored audit line/mobile contract.
    const inputs = [...new Set(rows.map(({ tagNumber }) => tagNumber))];
    const byNumber = new Map<string, { tagNumber: string; tagId: string }[]>();
    const byId = new Map<string, { tagNumber: string; tagId: string }>();
    for (let i = 0; i < inputs.length; i += BATCH_SIZE) {
      const batch = inputs.slice(i, i + BATCH_SIZE);
      const identities = await db.rfidTagIdentity.findMany({
        where: {
          OR: [{ tagNumber: { in: batch } }, { tagId: { in: batch } }],
          printRows: { some: { deletedAt: null } },
        },
        select: { tagNumber: true, tagId: true },
      });
      for (const identity of identities) {
        if (byId.has(identity.tagId)) continue;
        byId.set(identity.tagId, identity);
        const matches = byNumber.get(identity.tagNumber) ?? [];
        matches.push(identity);
        byNumber.set(identity.tagNumber, matches);
      }
    }

    // Master classification always uses the original Tag Number, never the EPC.
    const tags = [...new Set([...inputs, ...Array.from(byId.values(), (identity) => identity.tagNumber)])];
    const erp = new Map<string, string | null>();
    const mapping = new Map<string, Set<string | null>>();
    for (let i = 0; i < tags.length; i += BATCH_SIZE) {
      const batch = tags.slice(i, i + BATCH_SIZE);
      const masters = await db.materialBarcode.findMany({
        where: { OR: [{ erpCode: { in: batch } }, { mappingBarcode: { in: batch } }] },
        select: { erpCode: true, mappingBarcode: true, classification: true },
      });
      for (const master of masters) {
        const classification = master.classification?.trim() || null;
        erp.set(master.erpCode, classification);
        if (master.mappingBarcode) {
          const values = mapping.get(master.mappingBarcode) ?? new Set<string | null>();
          values.add(classification);
          mapping.set(master.mappingBarcode, values);
        }
      }
    }
    const errors: { rowNo: number; errors: string[] }[] = [];
    const result = rows.map((row) => {
      const input = row.tagNumber;
      const exact = byId.get(input);
      const candidates = byNumber.get(input) ?? [];
      const rowErrors: string[] = [];
      // Do not guess which physical label a duplicated Tag Number refers to.
      const ambiguousCode = exact && candidates.some((identity) => identity.tagId !== exact.tagId);
      const identity = ambiguousCode ? undefined : exact ?? (candidates.length === 1 ? candidates[0] : undefined);
      const tagNumber = identity?.tagNumber ?? input;
      const tagId = identity?.tagId;
      const matches = mapping.get(tagNumber);
      let classification: string | null = null;
      if (erp.has(tagNumber)) {
        classification = erp.get(tagNumber) ?? null;
      } else if (matches?.size === 1) {
        classification = [...matches][0];
      } else {
        rowErrors.push(matches?.size
          ? `Tag Number "${tagNumber}" matches Mapping Barcodes with different classifications.`
          : `Invalid Tag Number "${tagNumber}". No ERP Code or Mapping Barcode match was found.`);
      }
      if (ambiguousCode || (!exact && candidates.length > 1)) {
        rowErrors.push(`"${input}" matches multiple RFID Tag IDs. Enter the unique 24-digit Tag ID as text in Excel.`);
      } else if (!tagId || tagId.length !== FOURTH_AXIS_TAG_ID_LENGTH || !/^[0-9]{24}$/.test(tagId)) {
        rowErrors.push(`Tag Number "${input}" has no valid active RFID Tag ID. Create its RFID Tag Printing record first.`);
      }
      if (rowErrors.length) errors.push({ rowNo: row.rowNumber, errors: rowErrors });
      return { ...row, tagNumber, classification, tagId: tagId ?? null };
    });
    if (errors.length) {
      throw new BadRequestException({
        message: `${errors.length} Excel row(s) failed Material Barcode Master or RFID Tag ID validation.`,
        errors: errors.slice(0, 50),
      });
    }
    return result;
  }

  async reassign(id: number, operatorId: number, actor: { userId: number; name: string }) {
    const result = await this.prisma.$transaction(async (tx) => {
      // Serialize with the mobile download's conditional update and submission.
      const [locked] = await tx.$queryRaw<{ id: number }[]>`
        SELECT "id" FROM "FourthAxisAudit" WHERE "id" = ${id} FOR UPDATE
      `;
      if (!locked) throw new NotFoundException('4th Axis Audit was not found.');
      const audit = await tx.fourthAxisAudit.findUniqueOrThrow({
        where: { id },
        select: { id: true, auditNo: true, status: true, operatorId: true, operatorName: true,
          downloadedAt: true, downloadOwnerId: true, uploadedAt: true, submissionId: true },
      });
      if (audit.status !== AUDIT_STATUS.ASSIGNED || audit.downloadedAt || audit.downloadOwnerId ||
          audit.uploadedAt || audit.submissionId) {
        throw new ConflictException({
          code: 'FOURTH_AXIS_AUDIT_NOT_REASSIGNABLE',
          message: 'Only ASSIGNED 4th Axis Audits that have not been downloaded can be reassigned.',
        });
      }
      const operator = await this.operators.getOperatorOrThrow(operatorId, AUDIT_TYPE.FREE_STOCK, tx);
      const changed = audit.operatorId !== operator.id || audit.operatorName !== operator.name;
      if (changed) {
        await tx.fourthAxisAudit.update({
          where: { id }, data: { operatorId: operator.id, operatorName: operator.name },
        });
      }
      return {
        changed, previousOperator: `${audit.operatorName} (${audit.operatorId})`,
        data: { id: audit.id, auditNo: audit.auditNo, status: audit.status,
          operatorId: operator.id, operatorName: operator.name },
      };
    });
    if (result.changed) {
      this.logger.log(`4th Axis Audit ${result.data.auditNo} re-assigned by ${actor.name} (${actor.userId}): ${result.previousOperator} -> ${result.data.operatorName} (${result.data.operatorId})`);
    }
    return {
      message: result.changed
        ? `4th Axis Audit re-assigned to ${result.data.operatorName}.`
        : `4th Axis Audit is already assigned to ${result.data.operatorName}.`,
      data: result.data,
    };
  }

  async findAll({ search, status, createdAt, page, limit }: ListFilters) {
    const contains = search?.trim().replace(/[\\%_]/g, '\\$&');
    const scoped: Prisma.FourthAxisAuditWhereInput = { createdAt };
    if (contains) {
      const match = { contains, mode: 'insensitive' as const };
      scoped.OR = [
        { auditNo: match }, { auditName: match }, { operatorName: match }, { fileName: match },
        { lines: { some: { tagNumber: match } } },
      ];
    }
    const where = { ...scoped, status: toStatusFilter(status) };
    const groupCounts = this.prisma.fourthAxisAudit.groupBy({ by: ['status'], where: scoped, _count: { _all: true } });
    const [data, total, grouped] = await this.prisma.$transaction([
      this.prisma.fourthAxisAudit.findMany({
        where, skip: (page - 1) * limit, take: limit, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: { _count: { select: { lines: true } } },
      }),
      this.prisma.fourthAxisAudit.count({ where }),
      groupCounts,
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const statusCounts = {
      ASSIGNED: 0, IN_PROGRESS: 0, RECONCILIATION_PENDING: 0, CLOSED: 0,
    };
    for (const group of grouped) {
      const status = AUDIT_STATUS_VALUES.find((value) => value === group.status);
      if (status) statusCounts[status] = group._count._all;
    }
    return { data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }, statusCounts };
  }
}
