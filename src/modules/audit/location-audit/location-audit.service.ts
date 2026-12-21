import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { nextAuditNo } from '../shared/audit-number.util';
import { getRfidTagLength } from '../shared/rfid-tag-length';
import { AuditOperatorsService } from '../shared/audit-operators.service';
import { AUDIT_NO_REGISTRY, AUDIT_STATUS, AUDIT_STATUS_VALUES, AUDIT_TYPE, AuditStatus } from '../shared/audit.constants';
import { CreateLocationAuditDto, PreviewLocationAuditDto } from './location-audit.dto';
import { isOperatorId, LocationAuditUploadRow, readLocationAuditUpload } from './location-audit.excel';

const INSERT_SIZE = 500;

const auditDetail = {
  bins: {
    orderBy: { storageBin: 'asc' },
    include: { expectedOrders: { orderBy: { rowNumber: 'asc' } } },
  },
} satisfies Prisma.LocationAuditInclude;

interface ListFilters {
  search?: string;
  status?: string;
  createdAt?: Prisma.DateTimeFilter;
  page: number;
  limit: number;
}

function readBinOperators(raw: string | undefined, rows: LocationAuditUploadRow[]) {
  const operators = new Map<string, number>();
  if (!raw?.trim()) return operators;

  const invalid = () => new BadRequestException({
    code: 'INVALID_BIN_OPERATORS',
    message: 'Send one valid operator per workbook bin in binOperators JSON.',
  });
  let values: unknown;
  try {
    values = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(values)) throw invalid();
  const bins = new Set(rows.map((row) => row.storageBin.toUpperCase()));
  for (const value of values) {
    const storageBin = typeof value?.storageBin === 'string' ? value.storageBin.trim().toUpperCase() : '';
    if (!storageBin || !bins.has(storageBin) || operators.has(storageBin) || !isOperatorId(value?.operatorId)) {
      throw invalid();
    }
    operators.set(storageBin, value.operatorId);
  }
  return operators;
}

@Injectable()
export class LocationAuditService {
  private readonly logger = new Logger(LocationAuditService.name);

  constructor(private readonly prisma: PrismaService, private readonly operators: AuditOperatorsService) {}

  private searchTerm(search: string) {
    const term = typeof search === 'string' ? search.trim() : '';
    return term.length < 3 ? '' : term.replace(/[\\%_]/g, '\\$&');
  }

  async searchPlants(search?: string) {
    const term = typeof search === 'string' ? search.trim() : '';
    const contains = term.replace(/[\\%_]/g, '\\$&');
    const plants = await this.prisma.locationRack.findMany({
      where: contains ? { plantCode: { contains, mode: 'insensitive' } } : undefined,
      distinct: ['plantCode'],
      select: { plantCode: true },
      orderBy: { plantCode: 'asc' },
    });
    return { data: plants.map(({ plantCode }) => plantCode) };
  }

  async searchOperators(search: string) {
    const contains = this.searchTerm(search);
    if (!contains) return { data: [] };
    const match = { contains, mode: 'insensitive' as const };
    const data = await this.prisma.user.findMany({
      where: { role: 'USER', OR: [{ name: match }, { email: match }] },
      select: { id: true, name: true, email: true, accessLocationAudit: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return { data };
  }

  async preview(file: Express.Multer.File | undefined, dto: PreviewLocationAuditDto) {
    const upload = await readLocationAuditUpload(file);
    const result = await this.validate(this.prisma, dto.plantCode, upload.rows, new Map());
    return { message: 'Location Audit workbook checked.', data: { fileName: upload.fileName, ...result } };
  }

  async create(
    file: Express.Multer.File | undefined,
    dto: CreateLocationAuditDto,
    actor: { id: number; name: string },
  ) {
    const { fileName, rows } = await readLocationAuditUpload(file);
    const overrides = readBinOperators(dto.binOperators, rows);
    const data = await this.prisma.$transaction(async (tx) => {
      const preview = await this.validate(tx, dto.plantCode, rows, overrides);
      if (!preview.canRelease) {
        throw new BadRequestException({
          code: 'LOCATION_AUDIT_INVALID',
          message: 'Correct the reported errors and assign an operator to every bin.',
          details: { fileName, ...preview },
        });
      }
      const auditNo = await nextAuditNo(tx, {
        ...AUDIT_NO_REGISTRY.LOCATION_AUDIT,
        findLastAuditNo: async (startsWith) => (await tx.locationAudit.findFirst({
          where: { auditNo: { startsWith } },
          orderBy: { auditNo: 'desc' },
          select: { auditNo: true },
        }))?.auditNo ?? null,
      });
      const audit = await tx.locationAudit.create({
        data: {
          rfidTagLength: await getRfidTagLength(tx),
          auditNo,
          auditName: dto.auditName,
          plantCode: dto.plantCode,
          fileName,
          status: AUDIT_STATUS.ASSIGNED,
          createdById: actor.id,
          createdByName: actor.name,
        },
      });
      const bins = preview.bins.map((bin) => ({
        auditId: audit.id,
        storageBin: bin.storageBin,
        masterBarcode: bin.masterBarcode!,
        operatorId: bin.operatorId!,
        operatorName: bin.operatorName!,
      }));
      for (let offset = 0; offset < bins.length; offset += INSERT_SIZE) {
        await tx.locationAuditBin.createMany({ data: bins.slice(offset, offset + INSERT_SIZE) });
      }
      const savedBins = await tx.locationAuditBin.findMany({
        where: { auditId: audit.id },
        select: { id: true, storageBin: true },
      });
      const idsByBin = new Map(savedBins.map((bin) => [bin.storageBin, bin.id]));
      const orders = preview.bins.flatMap((bin) =>
        bin.expectedOrders.map((order) => ({ ...order, binId: idsByBin.get(bin.storageBin)! })),
      );
      for (let offset = 0; offset < orders.length; offset += INSERT_SIZE) {
        await tx.locationAuditExpectedOrder.createMany({ data: orders.slice(offset, offset + INSERT_SIZE) });
      }
      return { ...audit, storageBinCount: bins.length, expectedOrderCount: orders.length };
    });
    return { message: 'Location Audit released successfully.', data };
  }

  private async validate(
    db: Prisma.TransactionClient,
    plantCode: string,
    rows: LocationAuditUploadRow[],
    overrides: Map<string, number>,
  ) {
    const groups = new Map<string, LocationAuditUploadRow[]>();
    for (const row of rows) {
      if (!row.storageBin) continue;
      const key = row.storageBin.toUpperCase();
      const binRows = groups.get(key);
      if (binRows) binRows.push(row);
      else groups.set(key, [row]);
    }
    const binKeys = [...groups.keys()];
    const masterByBin = new Map<string, { rackNumber: string; masterBarcode: string }[]>();
    for (let offset = 0; offset < binKeys.length; offset += INSERT_SIZE) {
      const locations = await db.location.findMany({
        where: {
          plantCode: { in: [plantCode], mode: 'insensitive' },
          rackNumber: { in: binKeys.slice(offset, offset + INSERT_SIZE), mode: 'insensitive' },
        },
        select: { rackNumber: true, masterBarcode: true },
      });
      for (const location of locations) {
        const key = location.rackNumber.toUpperCase();
        const matches = masterByBin.get(key);
        if (matches) matches.push(location);
        else masterByBin.set(key, [location]);
      }
    }

    const ids = rows.flatMap((row) => row.operatorId === null ? [] : [row.operatorId]);
    const { valid, notGranted } = await this.operators.checkOperatorIds([...ids, ...overrides.values()], AUDIT_TYPE.LOCATION_AUDIT, db);
    const denied = new Set(notGranted.map((operator) => operator.id));
    const errors = rows.filter((row) => row.errors.length).map(({ rowNumber, storageBin, errors }) => ({
      rowNumber,
      storageBin,
      errors,
    }));
    const bins = [...groups].map(([key, binRows]) => {
      const issues: string[] = [];
      const masters = masterByBin.get(key) ?? [];
      const master = masters.length === 1 ? masters[0] : null;
      if (masters.length === 0) issues.push('Bin is missing from Location Master for this plant.');
      if (masters.length > 1) issues.push('Bin matches multiple Location Master entries for this plant.');

      const excelIds = [...new Set(binRows.flatMap((row) => row.operatorId === null ? [] : [row.operatorId]))];
      const override = overrides.get(key);
      const operatorId = override ?? (excelIds.length === 1 ? excelIds[0] : null);
      const operator = operatorId === null ? undefined : valid.get(operatorId);
      if (override === undefined && excelIds.length > 1) {
        issues.push('Conflicting Operator IDs in Excel. Select one operator for this bin.');
      } else if (operatorId === null) {
        issues.push('Assign an operator to this bin.');
      } else if (!operator) {
        issues.push(denied.has(operatorId)
          ? `Operator ID ${operatorId} does not have access to Location Audit.`
          : `Operator ID ${operatorId} is not a valid Terminal Operator.`);
      }

      return {
        storageBin: master?.rackNumber ?? binRows[0].storageBin,
        masterBarcode: master?.masterBarcode ?? null,
        operatorId,
        operatorName: operator?.name ?? null,
        expectedOrders: binRows.filter((row) => row.soNo && !row.errors.length)
          .map(({ rowNumber, soNo, ydNumber }) => ({ rowNumber, soNo, ydNumber })),
        issues,
      };
    });
    const canAssign = bins.length > 0 && errors.length === 0 &&
      binKeys.every((key) => masterByBin.get(key)?.length === 1);
    return {
      plantCode,
      uploadedRows: rows.length,
      storageBinCount: bins.length,
      expectedOrderCount: bins.reduce((count, bin) => count + bin.expectedOrders.length, 0),
      canAssign,
      canRelease: canAssign && bins.every((bin) => bin.issues.length === 0),
      errors,
      bins,
    };
  }

  async findOne(id: number) {
    const data = await this.prisma.locationAudit.findUnique({ where: { id }, include: auditDetail });
    if (!data) throw new NotFoundException('Location Audit was not found.');
    return { message: 'Location Audit fetched successfully.', data };
  }

  async reassign(id: number, operatorId: number, actor: { userId: number; name: string }) {
    const result = await this.prisma.$transaction(async (tx) => {
      // Use the same parent-row lock as the handheld download and submission paths.
      // Reassignment and download cannot both succeed with different operators.
      const [locked] = await tx.$queryRaw<{ id: number }[]>`
        SELECT "id" FROM "LocationAudit" WHERE "id" = ${id} FOR UPDATE
      `;
      if (!locked) throw new NotFoundException('Location Audit was not found.');
      const audit = await tx.locationAudit.findUniqueOrThrow({
        where: { id },
        select: {
          id: true, auditNo: true, status: true,
          bins: { select: { operatorId: true, operatorName: true, downloadedAt: true,
            downloadOwnerId: true, uploadedAt: true, submissionId: true } },
        },
      });
      if (audit.status !== AUDIT_STATUS.ASSIGNED ||
          audit.bins.some((bin) => bin.downloadedAt || bin.downloadOwnerId || bin.uploadedAt || bin.submissionId)) {
        throw new ConflictException({
          code: 'LOCATION_AUDIT_NOT_REASSIGNABLE',
          message: 'Only ASSIGNED Location Audits that have not been downloaded can be reassigned.',
        });
      }
      if (!audit.bins.length) throw new ConflictException('This Location Audit has no bins to reassign.');
      const operator = await this.operators.getOperatorOrThrow(operatorId, AUDIT_TYPE.LOCATION_AUDIT, tx);
      const changed = audit.bins.some((bin) => bin.operatorId !== operator.id || bin.operatorName !== operator.name);
      if (changed) {
        // Location Audit stores the operator on every bin, not on the parent audit.
        await tx.locationAuditBin.updateMany({
          where: { auditId: id },
          data: { operatorId: operator.id, operatorName: operator.name },
        });
      }
      return {
        changed, previousOperators: [...new Set(audit.bins.map((bin) => `${bin.operatorName} (${bin.operatorId})`))],
        data: { id: audit.id, auditNo: audit.auditNo, status: audit.status,
          operatorId: operator.id, operatorName: operator.name, storageBinCount: audit.bins.length },
      };
    });
    if (result.changed) {
      this.logger.log(`Location Audit ${result.data.auditNo} re-assigned by ${actor.name} (${actor.userId}): ${result.previousOperators.join(', ')} -> ${result.data.operatorName} (${result.data.operatorId})`);
    }
    return {
      message: result.changed
        ? `All ${result.data.storageBinCount} bin(s) re-assigned to ${result.data.operatorName}.`
        : `All bins are already assigned to ${result.data.operatorName}.`,
      data: result.data,
    };
  }

  async findAll({ page, limit, search, status, createdAt }: ListFilters) {
    const term = search?.trim().replace(/[\\%_]/g, '\\$&');
    const matches = { contains: term, mode: 'insensitive' as const };
    const base: Prisma.LocationAuditWhereInput = {
      createdAt,
      ...(term ? {
        OR: [
          { auditNo: matches }, { auditName: matches }, { fileName: matches }, { plantCode: matches },
          { bins: { some: { OR: [{ storageBin: matches }, { operatorName: matches }] } } },
        ],
      } : {}),
    };
    const where = { ...base, status };
    const groupCounts = this.prisma.locationAudit.groupBy({
      by: ['status'],
      where: base,
      _count: { _all: true },
    });
    const [records, total, grouped] = await this.prisma.$transaction([
      this.prisma.locationAudit.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: {
          bins: {
            orderBy: { storageBin: 'asc' },
            select: { storageBin: true, operatorId: true, operatorName: true, downloadedAt: true,
              downloadOwnerId: true, uploadedAt: true, submissionId: true,
              _count: { select: { expectedOrders: true } } },
          },
        },
      }),
      this.prisma.locationAudit.count({ where }),
      groupCounts,
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const counts = new Map(grouped.map((row) => [row.status, row._count._all]));
    const statusCounts = Object.fromEntries(AUDIT_STATUS_VALUES.map((key) => [key, counts.get(key) ?? 0])) as Record<AuditStatus, number>;
    return {
      data: records.map(({ bins, createdById: _creator, ...audit }) => {
        const assigned = new Map(bins.map((bin) => [bin.operatorId ?? bin.operatorName, bin]));
        return {
          ...audit,
          operatorId: assigned.size === 1 ? bins[0].operatorId : null,
          canReassign: bins.length > 0 && bins.every((bin) =>
            !bin.downloadedAt && !bin.downloadOwnerId && !bin.uploadedAt && !bin.submissionId),
          operatorName: [...assigned.values()].map((bin) => bin.operatorName).join(', '),
          storageBinCount: bins.length,
          storageBins: bins.map((bin, index) => ({ sequenceNo: index + 1, storageBin: bin.storageBin })),
          expectedOrderCount: bins.reduce((count, bin) => count + bin._count.expectedOrders, 0),
        };
      }),
      statusCounts,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }
}
