import { CycleCountAuditService } from './cycle-count/cycle-count-audit.service';
import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, NotImplementedException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma.service';
import { getIstTimestampRange } from '../../common/utils/date-only.util';
import { AuditOperatorsService } from './shared/audit-operators.service';
import { auditModuleAccessSelect, grantedAuditModules } from './shared/audit-module-access';
import {
  AUDIT_EDITABLE_STATUSES,
  AUDIT_OPERATOR_OPEN_STATUSES,
  AUDIT_STATUS,
  AUDIT_STATUS_LABELS,
  AUDIT_STATUS_VALUES,
  AUDIT_TYPE,
  AUDIT_TYPE_LABELS,
  AUDIT_TYPE_VALUES,
  AuditStatus,
  AuditType,
} from './shared/audit.constants';
import { QueryAuditStatusCountsDto } from './dto/query-audit-status-counts.dto';
import { QueryAuditListDto } from './dto/query-audit-list.dto';
import { BomAuditService } from './bom-completeness/bom-audit.service';
import { fourthAxisVisibility } from './fourth-axis/fourth-axis-mobile.service';
import { FourthAxisService } from './fourth-axis/fourth-axis.service';
import { LocationAuditService } from './location-audit/location-audit.service';
import { foreignLocationAuditBin } from './location-audit/location-audit-mobile.service';

type AuditCountWhere = {
  status: AuditStatus;
  createdAt?: { gte?: Date; lt?: Date };
  operatorId?: number;
};

type StatusCounts = Record<AuditStatus, number>;

type AuditListFilters = {
  search?: string;
  status?: string;
  fromDate?: string;
  toDate?: string;
  page: number;
  limit: number;
};

type AuditListBin = { sequenceNo: number; storageBin: string };

type AuditListSourceRow = {
  id: number;
  auditNo: string;
  auditName: string;
  status: string;
  operatorId: number | null;
  operatorName: string;
  canReassign?: boolean;
  createdByName: string;
  createdAt: Date;
  storageBinCount: number;
  storageBins: AuditListBin[];
};

const REPORT_READY_STATUSES: string[] = [AUDIT_STATUS.RECONCILIATION_PENDING, AUDIT_STATUS.CLOSED];
const DELETABLE_AUDIT_TYPES: AuditType[] = [
  AUDIT_TYPE.BOM_COMPLETENESS,
  AUDIT_TYPE.CYCLE_COUNT,
  AUDIT_TYPE.LOCATION_AUDIT,
];

@Injectable()
export class AuditService {
  private readonly counters: Record<AuditType, ((where: AuditCountWhere) => Promise<number>) | null>;

  constructor(
    private readonly operators: AuditOperatorsService,
    private readonly prisma: PrismaService,
    private readonly bomAudits: BomAuditService,
    private readonly cycleCountAudits: CycleCountAuditService,
    private readonly locationAudits: LocationAuditService,
    private readonly fourthAxisAudits: FourthAxisService,
  ) {
    this.counters = {
      [AUDIT_TYPE.BOM_COMPLETENESS]: (where) => this.prisma.bomAudit.count({ where }),
      [AUDIT_TYPE.CYCLE_COUNT]: (where) => this.prisma.cycleCountAudit.count({ where }),
      [AUDIT_TYPE.LOCATION_AUDIT]: null,
      [AUDIT_TYPE.FREE_STOCK]: (where) => this.prisma.fourthAxisAudit.count({ where }),
    };
  }

  getOperators(auditType?: string, includeIneligible = false, search?: string) {
    if (auditType !== undefined && !AUDIT_TYPE_VALUES.some((type) => type === auditType)) {
      throw new BadRequestException('Invalid audit type.');
    }
    return this.operators.getOperators(auditType as AuditType | undefined, includeIneligible, search);
  }

  getStatuses() {
    return {
      message: 'Audit statuses fetched successfully.',
      data: AUDIT_STATUS_VALUES.map((value) => ({
        value,
        label: AUDIT_STATUS_LABELS[value],
        canReassign: AUDIT_EDITABLE_STATUSES.includes(value),
        canDelete: AUDIT_EDITABLE_STATUSES.includes(value),
      })),
    };
  }

  async getStatusCounts(query: QueryAuditStatusCountsDto) {
    const createdAt = this.resolveCreatedAtRange(query.fromDate, query.toDate);
    const types = query.auditType
      ? AUDIT_TYPE_VALUES.filter((type) => type === query.auditType)
      : AUDIT_TYPE_VALUES;

    const data = await Promise.all(
      types.map(async (auditType) => {
        const counter = auditType === AUDIT_TYPE.LOCATION_AUDIT
          ? (where: AuditCountWhere) => this.prisma.locationAudit.count({
            where: { status: where.status, createdAt: where.createdAt },
          })
          : this.counters[auditType];
        const values = await Promise.all(
          AUDIT_STATUS_VALUES.map((status) =>
            counter ? counter({ status, ...(createdAt ? { createdAt } : {}) }) : Promise.resolve(0),
          ),
        );
        const counts = this.toStatusCounts(values);
        return {
          auditType,
          label: AUDIT_TYPE_LABELS[auditType],
          available: counter !== null,
          counts,
          total: this.sum(counts),
        };
      }),
    );

    const overallCounts = this.toStatusCounts(
      AUDIT_STATUS_VALUES.map((status) => data.reduce((acc, row) => acc + row.counts[status], 0)),
    );

    return {
      message: 'Audit status counts fetched successfully.',
      data,
      overall: { ...overallCounts, total: this.sum(overallCounts) },
      filters: {
        auditType: query.auditType ?? null,
        fromDate: query.fromDate ?? null,
        toDate: query.toDate ?? null,
      },
    };
  }

  async listAudits(query: QueryAuditListDto) {
    const auditType = (query.auditType ?? AUDIT_TYPE.CYCLE_COUNT) as AuditType;
    const createdAt = this.resolveCreatedAtRange(query.fromDate, query.toDate);

    const filters: AuditListFilters = {
      search: query.search,
      status: query.status,
      fromDate: query.fromDate,
      toDate: query.toDate,
      page: query.page ?? 1,
      limit: query.limit ?? 10,
    };

    let rows: ReturnType<AuditService['toListRow']>[] = [];
    let pagination = { page: filters.page, limit: filters.limit, total: 0, totalPages: 0 };
    let available = true;
    let statusCounts = { ASSIGNED: 0, IN_PROGRESS: 0, RECONCILIATION_PENDING: 0, CLOSED: 0 };

    switch (auditType) {
      case AUDIT_TYPE.BOM_COMPLETENESS: {
        const result = await this.bomAudits.findAll(filters);
        rows = result.data.map((a) => {
          const { id, auditNo, auditName, status, operatorId, operatorName, createdByName, createdAt,
            storageBinCount, storageBins, ...details } = a;
          return this.toListRow(auditType, {
            id, auditNo, auditName, status, operatorId, operatorName, createdByName, createdAt,
            storageBinCount, storageBins,
          }, details);
        });
        pagination = result.pagination;
        statusCounts = result.statusCounts;
        break;
      }
      case AUDIT_TYPE.CYCLE_COUNT: {
        const result = await this.cycleCountAudits.findAll(filters);
        rows = result.data.map((a) => {
          const { id, auditNo, auditName, status, operatorId, operatorName, createdByName, createdAt,
            storageBinCount, storageBins, ...details } = a;
          return {
            ...this.toListRow(auditType, {
              id, auditNo, auditName, status, operatorId, operatorName, createdByName, createdAt,
              storageBinCount, storageBins,
            }, details),
            issueFromDate: a.issueFromDate,
            issueToDate: a.issueToDate,
          };
        });
        pagination = result.pagination;
        statusCounts = result.statusCounts;
        break;
      }
      case AUDIT_TYPE.LOCATION_AUDIT: {
        const result = await this.locationAudits.findAll({ ...filters, createdAt });
        rows = result.data.map((audit) => this.toListRow(auditType, audit, {
          fileName: audit.fileName,
          plantCode: audit.plantCode,
          expectedOrderCount: audit.expectedOrderCount,
        }));
        pagination = result.pagination;
        statusCounts = result.statusCounts;
        break;
      }
      case AUDIT_TYPE.FREE_STOCK: {
        const result = await this.fourthAxisAudits.findAll({ ...filters, createdAt });
        rows = result.data.map((audit) => this.toListRow(auditType, {
          ...audit, storageBinCount: 0, storageBins: [],
          canReassign: !audit.downloadedAt && !audit.downloadOwnerId && !audit.uploadedAt && !audit.submissionId,
        }, { fileName: audit.fileName, expectedTagCount: audit._count.lines }));
        pagination = result.pagination;
        statusCounts = result.statusCounts;
        break;
      }
      default:
        available = false;
    }

    return {
      message: `${AUDIT_TYPE_LABELS[auditType]} audits fetched successfully.`,
      auditType,
      label: AUDIT_TYPE_LABELS[auditType],
      available,
      data: rows,
      statusCounts,
      pagination,
    };
  }

  private toListRow(auditType: AuditType, row: AuditListSourceRow, details: Record<string, unknown>) {
    const editable = AUDIT_EDITABLE_STATUSES.includes(row.status as AuditStatus);
    return {
      auditType,
      id: row.id,
      auditNo: row.auditNo,
      auditName: row.auditName,
      status: row.status,
      statusLabel: AUDIT_STATUS_LABELS[row.status as AuditStatus] ?? row.status,
      operatorId: row.operatorId,
      operatorName: row.operatorName,
      storageBinCount: row.storageBinCount,
      storageBins: row.storageBins,
      createdByName: row.createdByName,
      createdAt: row.createdAt,
      actions: {
        canReassign: editable && row.canReassign !== false,
        canDelete: DELETABLE_AUDIT_TYPES.includes(auditType) && editable,
        canDownloadReport:
          (auditType === AUDIT_TYPE.BOM_COMPLETENESS || auditType === AUDIT_TYPE.CYCLE_COUNT) && REPORT_READY_STATUSES.includes(row.status),
      },
      details,
    };
  }

  async removeAudit(auditType: AuditType, id: number, actor: { userId: number; name: string }) {
    if (!DELETABLE_AUDIT_TYPES.includes(auditType)) {
      throw new NotImplementedException('Audit deletion is unavailable for this audit type.');
    }
    if (auditType === AUDIT_TYPE.BOM_COMPLETENESS) return this.bomAudits.remove(id, actor);

    const query = { where: { id }, select: { id: true, auditNo: true, status: true } };
    const isLocation = auditType === AUDIT_TYPE.LOCATION_AUDIT;
    const readAudit = () => isLocation
      ? this.prisma.locationAudit.findUnique(query)
      : this.prisma.cycleCountAudit.findUnique(query);
    const notFound = () => new NotFoundException({
      code: 'AUDIT_NOT_FOUND',
      message: `${AUDIT_TYPE_LABELS[auditType]} with ID ${id} was not found.`,
    });
    const notDeletable = (status: string) => new ConflictException({
      code: 'AUDIT_NOT_DELETABLE',
      message: `Only ASSIGNED audits can be deleted. This audit is ${status}.`,
    });

    const audit = await readAudit();
    if (!audit) throw notFound();
    if (audit.status !== AUDIT_STATUS.ASSIGNED) throw notDeletable(audit.status);

    // A simultaneous handheld download can change the status after the first read.
    const args = { where: { id, status: AUDIT_STATUS.ASSIGNED } };
    const deleted = isLocation
      ? await this.prisma.locationAudit.deleteMany(args)
      : await this.prisma.cycleCountAudit.deleteMany(args);
    if (!deleted.count) {
      const latest = await readAudit();
      if (!latest) throw notFound();
      throw notDeletable(latest.status);
    }
    return {
      message: `${AUDIT_TYPE_LABELS[auditType]} ${audit.auditNo} deleted permanently.`,
      data: { id: audit.id, auditNo: audit.auditNo },
    };
  }

  async getMyTaskCounts(operatorId: number, ownerId: string | null = null) {
    const operator = await this.prisma.user.findUnique({
      where: { id: operatorId },
      select: { role: true, ...auditModuleAccessSelect },
    });
    if (operator?.role !== 'USER') throw new ForbiddenException('This account is not a Terminal Operator.');
    const auditModules = grantedAuditModules(operator);
    const data = await Promise.all(
      AUDIT_TYPE_VALUES.map(async (auditType) => {
        if (!auditModules.includes(auditType)) {
          return {
            auditType, label: AUDIT_TYPE_LABELS[auditType], available: false,
            assigned: 0, inProgress: 0, total: 0,
          };
        }
        if (auditType === AUDIT_TYPE.LOCATION_AUDIT) {
          const pendingBin = { operatorId, uploadedAt: null };
          const downloadedBin = { ...pendingBin, downloadedAt: { not: null } };
          const foreignBin = foreignLocationAuditBin(operatorId, ownerId);
          const [assigned, inProgress] = await Promise.all([
            this.prisma.locationAudit.count({
              where: {
                status: { in: AUDIT_OPERATOR_OPEN_STATUSES },
                bins: { some: pendingBin, none: { OR: [foreignBin, downloadedBin] } },
              },
            }),
            this.prisma.locationAudit.count({
              where: {
                status: { in: AUDIT_OPERATOR_OPEN_STATUSES },
                bins: { some: downloadedBin, none: foreignBin },
              },
            }),
          ]);
          return { auditType, label: AUDIT_TYPE_LABELS[auditType], available: true, assigned, inProgress, total: assigned + inProgress };
        }
        if (auditType === AUDIT_TYPE.FREE_STOCK) {
          const scope = fourthAxisVisibility(operatorId, ownerId);
          const [assigned, inProgress] = await Promise.all([
            this.prisma.fourthAxisAudit.count({ where: { ...scope, status: AUDIT_STATUS.ASSIGNED } }),
            this.prisma.fourthAxisAudit.count({ where: { ...scope, status: AUDIT_STATUS.IN_PROGRESS } }),
          ]);
          return { auditType, label: AUDIT_TYPE_LABELS[auditType], available: true, assigned, inProgress, total: assigned + inProgress };
        }
        const counter = this.counters[auditType];
        const [assigned, inProgress] = counter
          ? await Promise.all([
              counter({ status: AUDIT_STATUS.ASSIGNED, operatorId }),
              counter({ status: AUDIT_STATUS.IN_PROGRESS, operatorId }),
            ])
          : [0, 0];
        return {
          auditType,
          label: AUDIT_TYPE_LABELS[auditType],
          available: counter !== null,
          assigned,
          inProgress,
          total: assigned + inProgress,
        };
      }),
    );

    return {
      message: 'My audit task counts fetched successfully.',
      data,
      auditModules,
      countedStatuses: AUDIT_OPERATOR_OPEN_STATUSES,
      total: data.reduce((acc, row) => acc + row.total, 0),
    };
  }

  private resolveCreatedAtRange(fromDate?: string, toDate?: string) {
    if (!fromDate && !toDate) return undefined;

    if ((fromDate && !this.isRealDate(fromDate)) || (toDate && !this.isRealDate(toDate))) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'fromDate / toDate must be a valid date (YYYY-MM-DD).',
      });
    }

    const from = fromDate ? getIstTimestampRange(fromDate) : undefined;
    const to = toDate ? getIstTimestampRange(toDate) : undefined;

    if ((fromDate && !from) || (toDate && !to)) {
      throw new BadRequestException({
        code: 'INVALID_DATE',
        message: 'fromDate / toDate must be a valid date (YYYY-MM-DD).',
      });
    }
    if (from && to && from.startOfDay >= to.endOfDay) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: 'fromDate must be on or before toDate.',
      });
    }

    return {
      ...(from ? { gte: from.startOfDay } : {}),
      ...(to ? { lt: to.endOfDay } : {}),
    };
  }

  private isRealDate(value: string): boolean {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return false;
    const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
  }

  private toStatusCounts(values: number[]): StatusCounts {
    return AUDIT_STATUS_VALUES.reduce((acc, status, index) => {
      acc[status] = values[index] ?? 0;
      return acc;
    }, {} as StatusCounts);
  }

  private sum(counts: StatusCounts): number {
    return AUDIT_STATUS_VALUES.reduce((acc, status) => acc + counts[status], 0);
  }
}
