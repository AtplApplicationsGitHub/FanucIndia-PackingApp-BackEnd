import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto';
import * as ExcelJS from 'exceljs';
import { createReadStream } from 'fs';
import { PrismaService } from '../../../prisma.service';
import type {
  ConfirmSelectedFreeStockDto,
  FreeStockPageDto,
  FreeStockQueryDto,
  ReserveFreeStockDto,
  SelectedFreeStockDto,
  TransferExpectedOwnerDto,
} from './free-stock.dto';
import {
  normalizeReservationLines,
  parseReservationFile,
  parseStockFile,
  type ReservationInput,
} from './free-stock-excel';
import { FreeStockColumnConfigService } from './free-stock-column-config.service';
import { planStockSnapshot } from './free-stock-snapshot';
import {
  allocateStock,
  type StockAllocationRequest,
} from './free-stock-allocation';

import { FreeStockPreviewActivityService } from './free-stock-preview-activity.service';

const STOCK_INCLUDE = {
  reservations: {
    where: { releasedAt: null },
    orderBy: { id: 'desc' },
  },
} satisfies Prisma.FreeStockItemInclude;

const ACTIVE_STOCK_INCLUDE = {
  reservations: {
    where: {
      releasedAt: null,
      closedAt: null,
    },
    orderBy: {
      id: 'desc',
    },
  },
} satisfies Prisma.FreeStockItemInclude;
type StockRecord = Prisma.FreeStockItemGetPayload<{
  include: typeof STOCK_INCLUDE;
}>;
type Actor = Prisma.UserGetPayload<{ include: { salesZone: true } }>;

@Injectable()
export class FreeStockService {
  private readonly logger = new Logger(FreeStockService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly columnConfig: FreeStockColumnConfigService,
    private readonly previewActivity: FreeStockPreviewActivityService,
  ) {}

  private async actor(
    userId: number,
    roles = ['ADMIN', 'SALES'],
  ): Promise<Actor> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { salesZone: true },
    });
    if (!user || !roles.includes(user.role))
      throw new ForbiddenException(
        'This action is not permitted for your account.',
      );
    return user;
  }

  private async locked<T>(
    action: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(74020005::bigint)::text`;
        return action(tx);
      },
      { maxWait: 10000, timeout: 180000 },
    );
  }

  async reservationRecipients(userId: number, search?: string) {
    await this.actor(userId, ['ADMIN']);

    const term = search?.trim();

    if (search !== undefined && (!term || term.length < 3)) {
      return { data: [] };
    }

    const users = await this.prisma.user.findMany({
      where: {
        id: { not: userId },

        OR: [{ role: 'ADMIN' }, { role: 'SALES', salesZoneId: { not: null } }],

        ...(term
          ? {
              AND: [
                {
                  OR: [
                    {
                      name: {
                        contains: term,
                        mode: 'insensitive' as const,
                      },
                    },
                    {
                      email: {
                        contains: term,
                        mode: 'insensitive' as const,
                      },
                    },
                  ],
                },
              ],
            }
          : {}),
      },

      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        salesZone: {
          select: { name: true },
        },
      },

      orderBy: [{ name: 'asc' }, { id: 'asc' }],

      ...(term ? { take: 20 } : {}),
    });

    return { data: users };
  }

  private async reservationOwner(
    actor: Actor,
    ownerId?: number,
  ): Promise<Actor> {
    if (ownerId != null && ownerId !== actor.id && actor.role !== 'ADMIN') {
      throw new ForbiddenException(
        'Only an Admin can reserve for another user.',
      );
    }
    const owner =
      ownerId == null || ownerId === actor.id
        ? actor
        : await this.actor(ownerId, ['SALES']);
    this.requireSalesZone(owner);
    return owner;
  }

  private requireSalesZone(user: Actor) {
    if (user.role === 'SALES' && !user.salesZone) {
      throw new BadRequestException(
        'The Sales reservation owner must have a Sales Zone.',
      );
    }
  }

  private ownerFields(owner: Actor) {
    return {
      reservedById: owner.id,
      reservedByName: owner.name,
      reservedZoneId: owner.salesZone?.id ?? null,
      reservedZoneName: owner.salesZone?.name ?? 'No Sales Zone',
    };
  }

  private async stockFileHash(path: string): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
  }

  private signStockPreview(actorId: number, fileHash: string): string {
    const payload = Buffer.from(
      JSON.stringify({
        actorId,
        fileHash,
        expiresAt: Date.now() + 30 * 60 * 1000,
      }),
    ).toString('base64url');
    const signature = createHmac('sha256', this.bulkPreviewKey())
      .update('free-stock-snapshot:' + payload)
      .digest('base64url');
    return `${payload}.${signature}`;
  }

  private checkStockPreview(
    token: string | undefined,
    actorId: number,
    fileHash: string,
  ) {
    const invalid = () =>
      new ConflictException(
        'The stock preview has changed or expired. Review the file again before importing.',
      );
    if (!token) throw invalid();
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra) throw invalid();
    const expected = createHmac('sha256', this.bulkPreviewKey())
      .update('free-stock-snapshot:' + payload)
      .digest();
    const received = Buffer.from(signature, 'base64url');
    if (
      received.length !== expected.length ||
      !timingSafeEqual(received, expected)
    )
      throw invalid();
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
      if (
        data.actorId !== actorId ||
        data.fileHash !== fileHash ||
        typeof data.expiresAt !== 'number' ||
        data.expiresAt <= Date.now()
      )
        throw invalid();
    } catch {
      throw invalid();
    }
  }

  async previewStock(path: string, userId: number) {
    const actor = await this.actor(userId, ['ADMIN']);
    const [parsed, fileHash] = await Promise.all([
      this.readStock(path),
      this.stockFileHash(path),
    ]);
    const existing = await this.prisma.freeStockItem.findMany({
      where: { status: { not: 'CLOSED' } },
      orderBy: { id: 'asc' },
    });
    const plan = planStockSnapshot(parsed, existing);
    return {
      message: 'Stock preview only. No data was changed.',
      data: {
        totalRows: parsed.totalRows,
        validRows: parsed.rows.length,
        skippedRows: parsed.issues.length,
        insertedRows: plan.insertedRows,
        updatedRows: plan.updatedRows,
        wouldCloseRows: plan.missingRows,
        protectedRows: plan.protectedIds.length,
        issues: parsed.issues,
        sample: parsed.rows.slice(0, 25),
        requiresFullSnapshot: true,
        canImport: parsed.rows.length > 0,
        previewToken: this.signStockPreview(
          actor.id,
          this.stockPreviewHash(fileHash, parsed),
        ),
      },
    };
  }

  async uploadStock(
    path: string,
    fileName: string,
    userId: number,
    options: { skipInvalidRows?: boolean; previewToken?: string } = {},
  ) {
    const actor = await this.actor(userId, ['ADMIN']);
    const [parsed, fileHash] = await Promise.all([
      this.readStock(path),
      this.stockFileHash(path),
    ]);
    this.checkStockPreview(
      options.previewToken,
      actor.id,
      this.stockPreviewHash(fileHash, parsed),
    );
    if (!parsed.rows.length)
      throw new BadRequestException(
        'No valid stock rows are available to import. Nothing was saved.',
      );
    if (parsed.issues.length && !options.skipInvalidRows) {
      throw new BadRequestException(
        'The file contains invalid rows. Review them and choose Upload valid rows only, or cancel. Nothing was saved.',
      );
    }
    const upload = await this.prisma.freeStockUpload.create({
      data: { fileName, uploadedById: actor.id, uploadedByName: actor.name },
    });
    try {
      const result = await this.locked(async (tx) => {
        const live = await tx.freeStockItem.findMany({
          where: { status: { not: 'CLOSED' } },
          orderBy: { id: 'asc' },
        });
        const plan = planStockSnapshot(parsed, live);
        for (let offset = 0; offset < parsed.rows.length; offset += 500) {
          await this.saveStockOccurrences(
            tx,
            upload.id,
            plan.rows.slice(offset, offset + 500),
          );
        }
        // Invalid source rows are present in SAP: mark their existing records as seen,
        // preserving stock values, status, ownership and the original reservation.
        // Incomplete identities protect every potentially matching existing row.
        for (let offset = 0; offset < plan.protectedIds.length; offset += 500) {
          await tx.freeStockItem.updateMany({
            where: {
              id: { in: plan.protectedIds.slice(offset, offset + 500) },
              status: { not: 'CLOSED' },
            },
            data: { lastSeenUploadId: upload.id },
          });
        }
        const now = new Date();
        // This complete snapshot supersedes stock omitted from the file.
        const missing: Prisma.FreeStockItemWhereInput = {
          status: { not: 'CLOSED' },
          lastSeenUploadId: { not: upload.id },
        };
        await tx.freeStockReservation.updateMany({
          where: {
            releasedAt: null,
            closedAt: null,
            stockItem: { is: missing },
          },
          data: { closedAt: now },
        });
        const closed = await tx.freeStockItem.updateMany({
          where: missing,
          data: {
            status: 'CLOSED',
            closedAt: now,
            closedByUploadId: upload.id,
          },
        });
        const saved = await tx.freeStockUpload.update({
          where: { id: upload.id },
          data: {
            status: 'COMPLETED',
            totalRows: parsed.totalRows,
            insertedRows: plan.insertedRows,
            updatedRows: plan.updatedRows,
            closedRows: closed.count,
            completedAt: now,
          },
        });
        return {
          ...saved,
          validRows: parsed.rows.length,
          skippedRows: parsed.issues.length,
          protectedRows: plan.protectedIds.length,
        };
      });
      return {
        message: parsed.issues.length
          ? `${parsed.rows.length} valid stock rows imported. ${parsed.issues.length} invalid rows skipped; existing matching stock and reservations were preserved.`
          : 'SAP stock file imported successfully.',
        data: result,
      };
    } catch (error) {
      try {
        await this.prisma.freeStockUpload.update({
          where: { id: upload.id },
          data: {
            status: 'FAILED',
            completedAt: new Date(),
            errorMessage: (error instanceof Error
              ? error.message
              : 'Import failed.'
            ).slice(0, 5000),
          },
        });
      } catch {
        this.logger.error(
          `Could not record failure for Free Stock upload ${upload.id}.`,
        );
      }
      throw error;
    }
  }

  private async readStock(path: string) {
    return parseStockFile(path, await this.columnConfig.stock());
  }

  private stockPreviewHash(fileHash: string, parsed: unknown) {
    return createHash('sha256')
      .update(fileHash)
      .update(JSON.stringify(parsed))
      .digest('hex');
  }

  private async readReservations(path: string) {
    return parseReservationFile(path, await this.columnConfig.reservations());
  }

  private async saveStockOccurrences(
    tx: Prisma.TransactionClient,
    uploadId: number,
    rows: ReturnType<typeof planStockSnapshot>['rows'],
  ) {
    const inserted = rows.filter((entry) => entry.id === null);
    if (inserted.length)
      await tx.freeStockItem.createMany({
        data: inserted.map(({ row }) => ({
          ...row,
          lastSeenUploadId: uploadId,
        })),
      });
    const updated = rows.filter((entry) => entry.id !== null);
    if (!updated.length) return;
    await tx.$executeRaw`
      UPDATE "FreeStockItem" AS item
      SET "storageType"=v."storageType", "storageBin"=v."storageBin", "materialCode"=v."materialCode",
          "plant"=v."plant", "storageLocation"=v."storageLocation", "availableQty"=v."availableQty",
          "batch"=v."batch", "stockQty"=v."stockQty", "certificateNo"=v."certificateNo",
          "grDate"=v."grDate", "grNumber"=v."grNumber", "delivery"=v."delivery",
          "lastMovementDate"=v."lastMovementDate", "lastChanger"=v."lastChanger",
          "lastSeenUploadId"=${uploadId}::int, "updatedAt"=NOW()
      FROM (VALUES ${Prisma.join(
        updated.map(
          ({ id, row: r }) => Prisma.sql`(
        ${id}::int, ${r.storageType}::varchar, ${r.storageBin}::varchar, ${r.materialCode}::varchar,
        ${r.plant}::varchar, ${r.storageLocation}::varchar, ${r.availableQty}::decimal,
        ${r.batch}::varchar, ${r.stockQty}::decimal, ${r.certificateNo}::varchar,
        ${r.grDate}::date, ${r.grNumber}::varchar, ${r.delivery}::varchar,
        ${r.lastMovementDate}::date, ${r.lastChanger}::varchar
      )`,
        ),
      )}) AS v("id","storageType","storageBin","materialCode","plant","storageLocation","availableQty",
        "batch","stockQty","certificateNo","grDate","grNumber","delivery","lastMovementDate","lastChanger")
      WHERE item."id"=v."id" AND item."status" <> 'CLOSED'`;
  }

  async list(query: FreeStockQueryDto, userId: number) {
    const actor = await this.actor(userId);
    const search = query.search?.trim();
    const contains = search
      ? { contains: search, mode: 'insensitive' as const }
      : undefined;
    const stockSearch: Prisma.FreeStockItemWhereInput[] = contains
      ? [
          { materialCode: contains },
          { batch: contains },
          { storageBin: contains },
          { plant: contains },
          { storageLocation: contains },
          { certificateNo: contains },
        ]
      : [];
    const reservationSearch: Prisma.FreeStockReservationWhereInput[] = contains
      ? [
          { reservedByName: contains },
          { reservedZoneName: contains },
          { soNumber: contains },
        ]
      : [];
    const scope: Prisma.FreeStockReservationWhereInput = { releasedAt: null };
    if (query.zoneId !== undefined) scope.reservedZoneId = query.zoneId;
    if (query.reservedDays && query.reservedDays !== 'ALL') {
      const today = this.istDay(new Date());
      const start = (daysAgo: number) =>
        new Date(today - daysAgo * 86400000 - 19800000);
      scope.reservedAt =
        query.reservedDays === '0_30'
          ? { gte: start(30), lt: start(-1) }
          : query.reservedDays === '31_90'
            ? { gte: start(90), lt: start(30) }
            : { lt: start(90) };
    }
    const scoped =
      query.zoneId !== undefined ||
      Boolean(query.reservedDays && query.reservedDays !== 'ALL');
    const base: Prisma.FreeStockItemWhereInput = {
      ...(scoped ? { reservations: { some: scope } } : {}),
      ...(contains
        ? {
            OR: [
              ...stockSearch,
              { reservations: { some: { ...scope, OR: reservationSearch } } },
            ],
          }
        : {}),
    };
    const reservationWhere: Prisma.FreeStockReservationWhereInput = {
      ...scope,
      closedAt: null,
      stockItem: { is: { status: 'RESERVED' } },
      ...(contains
        ? {
            OR: [
              ...reservationSearch,
              { stockItem: { is: { OR: stockSearch } } },
            ],
          }
        : {}),
    };
    const groupBySo = query.status === 'RESERVED' || query.mine === true;
    return this.prisma.$transaction(
      async (tx) => {
        // Read a narrow stock projection once; calculate availability before pagination.
        // Include every active reservation, not only those matching the user filters.
        const physical = await tx.freeStockItem.findMany({
          where: base,
          orderBy: { id: 'asc' },
          select: {
            id: true,
            status: true,
            stockQty: true,
            reservations: {
              where: { releasedAt: null, closedAt: null },
              select: { reservedQty: true },
            },
          },
        });
        const zero = () => new Prisma.Decimal(0);
        const available = (item: (typeof physical)[number]) =>
          item.status === 'CLOSED'
            ? zero()
            : Prisma.Decimal.max(
                0,
                item.stockQty.minus(
                  item.reservations.reduce(
                    (sum, r) => sum.plus(r.reservedQty),
                    zero(),
                  ),
                ),
              );
        const open = physical.filter((item) => available(item).greaterThan(0));
        const closed = physical.filter((item) => item.status === 'CLOSED');
        const summarize = (
          items: typeof physical,
          qty: (item: (typeof physical)[number]) => Prisma.Decimal,
        ) => ({
          count: items.length,
          stockQty: items
            .reduce((sum, item) => sum.plus(qty(item)), zero())
            .toFixed(),
        });
        const reserved = await tx.freeStockReservation.aggregate({
          where: reservationWhere,
          _count: { _all: true },
          _sum: { reservedQty: true },
        });
        const mine = await tx.freeStockReservation.aggregate({
          where: { ...reservationWhere, reservedById: actor.id },
          _count: { _all: true },
          _sum: { reservedQty: true },
        });
        const statusSummary = {
          ALL: summarize(physical, (item) => item.stockQty),
          OPEN: summarize(open, available),
          RESERVED: {
            count: reserved._count._all,
            stockQty: (reserved._sum.reservedQty ?? zero()).toFixed(),
          },
          CLOSED: summarize(closed, (item) => item.stockQty),
        };
        const skip = (query.page - 1) * query.limit;
        let total: number;
        let data:
          | ReturnType<FreeStockService['display']>[]
          | {
              soNumber: string | null;
              rowCount: number;
              stockQty: string;
              reservedQty: string;
              items: ReturnType<FreeStockService['display']>[];
            }[];
        if (groupBySo) {
          const where = {
            ...reservationWhere,
            ...(query.mine ? { reservedById: actor.id } : {}),
          };
          total = await tx.freeStockReservation.count({ where });
          const page = await tx.freeStockReservation.findMany({
            where,
            orderBy: [{ soNumber: 'asc' }, { id: 'asc' }],
            skip,
            take: query.limit,
            include: { stockItem: { include: ACTIVE_STOCK_INCLUDE } },
          });
          const groups = new Map<string | null, typeof page>();
          for (const row of page) {
            const group = groups.get(row.soNumber) ?? [];
            group.push(row);
            groups.set(row.soNumber, group);
          }
          data = [...groups].map(([soNumber, rows]) => ({
            soNumber,
            rowCount: rows.length,
            stockQty: [
              ...new Map(
                rows.map((r) => [r.stockItemId, r.stockItem.stockQty]),
              ).values(),
            ]
              .reduce((sum, qty) => sum.plus(qty), zero())
              .toFixed(),
            reservedQty: rows
              .reduce((sum, r) => sum.plus(r.reservedQty), zero())
              .toFixed(),
            items: rows.map((r) => this.display(r.stockItem, actor, r)),
          }));
        } else {
          const matched =
            query.status === 'OPEN'
              ? open
              : query.status === 'CLOSED'
                ? closed
                : physical;
          total = matched.length;
          const ids = matched
            .slice(skip, skip + query.limit)
            .map((item) => item.id);
          const rows = await tx.freeStockItem.findMany({
            where: { id: { in: ids } },
            include: STOCK_INCLUDE,
            orderBy: { id: 'asc' },
          });
          data = rows.map((row) =>
            this.display(
              row,
              actor,
              query.status === 'OPEN' ? null : undefined,
            ),
          );
        }
        const zones = await tx.salesZone.findMany({
          select: { id: true, name: true },
          orderBy: { name: 'asc' },
        });
        return {
          data,
          groupedBy: groupBySo ? 'SO_NUMBER' : null,
          paginationUnit: 'STOCK_ROW',
          statusCounts: {
            OPEN: statusSummary.OPEN.count,
            RESERVED: statusSummary.RESERVED.count,
            CLOSED: statusSummary.CLOSED.count,
          },
          statusSummary,
          filterOptions: { zones },
          myReservations: {
            count: mine._count._all,
            stockQty: (mine._sum.reservedQty ?? zero()).toFixed(),
          },
          pagination: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: Math.ceil(total / query.limit),
          },
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: 30000,
      },
    );
  }

  async distinctSo(query: FreeStockQueryDto, userId: number) {
    const actor = await this.actor(userId);
    const search = query.search?.trim();
    const where: Prisma.FreeStockReservationWhereInput = {
      // Only active reservations
      releasedAt: null,
      closedAt: null,
      soNumber: {
        not: null,
        notIn: [''],
        ...(search ? { contains: search, mode: 'insensitive' as const } : {}),
      },
      stockItem: {
        is: {
          status: 'RESERVED',
        },
      },
      ...(actor.role === 'SALES' ? { reservedById: actor.id } : {}),
    };
    if (query.zoneId !== undefined) {
      where.reservedZoneId = query.zoneId;
    }

    if (query.reservedDays && query.reservedDays !== 'ALL') {
      const today = this.istDay(new Date());

      const start = (daysAgo: number) =>
        new Date(today - daysAgo * 86400000 - 19800000);

      where.reservedAt =
        query.reservedDays === '0_30'
          ? { gte: start(30), lt: start(-1) }
          : query.reservedDays === '31_90'
            ? { gte: start(90), lt: start(30) }
            : { lt: start(90) };
    }
    const { total, totalRequiredQty, pageGroups, latestBySo, stockBySo } =
      await this.prisma.$transaction(
        async (tx) => {
          const groups = await tx.freeStockReservation.groupBy({
            by: ['soNumber'],
            where,
            _count: { _all: true },
            _sum: { reservedQty: true },
            _max: { reservedAt: true },
            orderBy: [{ _max: { reservedAt: 'desc' } }, { soNumber: 'asc' }],
          });

          const start = (query.page - 1) * query.limit;
          const pageGroups = groups.slice(start, start + query.limit);
          const latestRequests = pageGroups.flatMap((group) =>
            group.soNumber && group._max.reservedAt
              ? [
                  {
                    soNumber: group.soNumber,
                    reservedAt: group._max.reservedAt,
                  },
                ]
              : [],
          );
          const latest = latestRequests.length
            ? await tx.freeStockReservation.findMany({
                where: { ...where, OR: latestRequests },
                orderBy: { id: 'desc' },
                distinct: ['soNumber'],
                select: {
                  soNumber: true,
                  reservedByName: true,
                  reservedZoneName: true,
                  reservedAt: true,
                },
              })
            : [];
          const pageSoNumbers = pageGroups.flatMap((group) =>
            group.soNumber ? [group.soNumber] : [],
          );

          const stockRows = await tx.freeStockReservation.findMany({
            where: {
              ...where,
              soNumber: { in: pageSoNumbers },
            },
            select: {
              soNumber: true,
              stockItemId: true,
              stockItem: {
                select: {
                  stockQty: true,
                },
              },
            },
          });

          const stockBySo = new Map<string, Prisma.Decimal>();

          const seenStock = new Map<string, Set<number>>();
          for (const row of stockRows) {
            if (!row.soNumber) continue;
            const seen = seenStock.get(row.soNumber) ?? new Set<number>();
            if (seen.has(row.stockItemId)) continue;
            seen.add(row.stockItemId);
            seenStock.set(row.soNumber, seen);

            const current =
              stockBySo.get(row.soNumber) ?? new Prisma.Decimal(0);

            stockBySo.set(row.soNumber, current.plus(row.stockItem.stockQty));
          }
          return {
            total: groups.length,

            totalRequiredQty: groups
              .reduce(
                (sum, group) => sum.plus(group._sum.reservedQty ?? 0),
                new Prisma.Decimal(0),
              )
              .toFixed(),

            pageGroups,
            latestBySo: new Map(
              latest.map((request) => [request.soNumber, request]),
            ),
            stockBySo,
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );

    return {
      distinctSoCount: total,
      totalRequiredQty,

      data: pageGroups.map((group) => {
        const latest = latestBySo.get(group.soNumber);
        const reservedAt = latest?.reservedAt ?? null;

        return {
          soNumber: group.soNumber,
          reservedBy: latest?.reservedByName ?? null,
          reservedZone: latest?.reservedZoneName ?? null,
          reservedAt,

          reservedDays: reservedAt
            ? Math.max(
                0,
                Math.round(
                  (this.istDay(new Date()) - this.istDay(reservedAt)) /
                    86400000,
                ),
              )
            : null,

          rowCount: group._count._all,

          stockQty: (
            stockBySo.get(group.soNumber ?? '') ?? new Prisma.Decimal(0)
          ).toFixed(),

          reservedQty: (
            group._sum.reservedQty ?? new Prisma.Decimal(0)
          ).toFixed(),

          status: 'RESERVED' as const,
        };
      }),

      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }
  async viewSo(soNumber: string, query: FreeStockPageDto, userId: number) {
    const actor = await this.actor(userId);

    const so = soNumber?.trim();

    if (!so) {
      throw new BadRequestException('SO Number is required.');
    }

    const where: Prisma.FreeStockReservationWhereInput = {
      soNumber: so,
      releasedAt: null,
      closedAt: null,
      stockItem: { is: { status: 'RESERVED' } },
      ...(actor.role === 'SALES' ? { reservedById: actor.id } : {}),
    };
    const [items, total] = await this.prisma.$transaction(
      [
        this.prisma.freeStockReservation.findMany({
          where,
          include: { stockItem: { include: ACTIVE_STOCK_INCLUDE } },
          orderBy: [{ stockItemId: 'asc' }, { id: 'asc' }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
        this.prisma.freeStockReservation.count({ where }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    return {
      data: items.map((item) => this.display(item.stockItem, actor, item)),

      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }
  async exportSo(soNumber: string, userId: number): Promise<Buffer> {
    const actor = await this.actor(userId);
    const so = soNumber?.trim();
    if (!so) throw new BadRequestException('SO Number is required.');

    const reservations = await this.prisma.freeStockReservation.findMany({
      where: {
        soNumber: so,
        releasedAt: null,
        closedAt: null,
        stockItem: { is: { status: 'RESERVED' } },
        ...(actor.role === 'SALES' ? { reservedById: actor.id } : {}),
      },
      include: { stockItem: { include: ACTIVE_STOCK_INCLUDE } },
      orderBy: [{ stockItemId: 'asc' }, { id: 'asc' }],
    });
    if (!reservations.length)
      throw new NotFoundException('No active rows found for this SO Number.');
    const rows = reservations.map((r) => this.display(r.stockItem, actor, r));

    const ist = (d: Date | null) =>
      d
        ? new Date(d.getTime() + 19800000)
            .toISOString()
            .replace('T', ' ')
            .slice(0, 16)
        : '';
    const num = (v: string | null) =>
      v === null || v === undefined ? '' : Number(v);

    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Free Stock');
    sheet.columns = [
      { header: 'Status', key: 'status', width: 12 },
      { header: 'Typ', key: 'storageType', width: 8 },
      { header: 'Storage Bin', key: 'storageBin', width: 16 },
      { header: 'Material', key: 'materialCode', width: 22 },
      { header: 'Plant', key: 'plant', width: 8 },
      { header: 'Location', key: 'storageLocation', width: 10 },
      { header: 'Avail', key: 'availableQty', width: 10 },
      { header: 'Batch', key: 'batch', width: 14 },
      { header: 'Stock', key: 'stockQty', width: 10 },
      { header: 'Cert. No.', key: 'certificateNo', width: 14 },
      { header: 'GR Date', key: 'grDate', width: 12 },
      { header: 'GR Number', key: 'grNumber', width: 14 },
      { header: 'Delivery', key: 'delivery', width: 14 },
      { header: 'Last Movement', key: 'lastMovementDate', width: 14 },
      { header: 'Last Changer', key: 'lastChanger', width: 14 },
      { header: 'Reservation', key: 'reservation', width: 12 },
      { header: 'Reserved Qty', key: 'reservedQty', width: 12 },
      { header: 'Total Reserved Qty', key: 'totalReservedQty', width: 18 },
      { header: 'Unreserved Qty', key: 'unreservedQty', width: 16 },
      { header: 'SO Number', key: 'soNumber', width: 16 },
      { header: 'Reserved By', key: 'name', width: 18 },
      { header: 'Zone', key: 'zone', width: 14 },
      { header: 'Reserved Date', key: 'reservedDate', width: 18 },
      { header: 'Reserved Days', key: 'reservedDays', width: 14 },
      { header: 'Age from GR (Days)', key: 'ageFromGrDays', width: 18 },
      { header: 'Shortage Qty', key: 'shortageQty', width: 12 },
    ];
    for (const r of rows) {
      sheet.addRow({
        ...r,
        availableQty: num(r.availableQty),
        stockQty: num(r.stockQty),
        reservedQty: num(r.reservedQty),
        totalReservedQty: num(r.totalReservedQty),
        unreservedQty: num(r.unreservedQty),
        shortageQty: num(r.shortageQty),
        reservedDate: ist(r.reservedDate),
      });
    }
    // keep codes as text so Excel doesn't drop leading zeros
    for (const key of ['materialCode', 'batch', 'soNumber', 'storageBin'])
      sheet.getColumn(key).numFmt = '@';
    sheet.getRow(1).font = { bold: true };
    sheet.getRow(1).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFFFCC00' },
    };
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    return Buffer.from(await book.xlsx.writeBuffer());
  }

  async detail(id: number, userId: number, reservationId?: number) {
    const actor = await this.actor(userId);
    const item =
      (await this.prisma.freeStockItem.findUnique({
        where: { id },
        include: STOCK_INCLUDE,
      })) ??
      (await this.prisma.freeStockItemArchive.findUnique({
        where: { id },
        include: STOCK_INCLUDE,
      }));
    if (!item) throw new NotFoundException('Stock item not found.');
    const selected =
      reservationId === undefined
        ? undefined
        : item.reservations.find((r) => r.id === reservationId);
    if (reservationId !== undefined && !selected)
      throw new NotFoundException('Reservation not found for this stock item.');
    const today = this.istDay(new Date());
    return {
      data: this.display(item, actor, selected),
      activeReservations:
        item.status === 'CLOSED'
          ? []
          : item.reservations
              .filter((r) => !r.releasedAt && !r.closedAt)
              .map((r) => ({
                id: r.id,
                reservedByName: r.reservedByName,
                reservedZoneName: r.reservedZoneName,
                soNumber: r.soNumber,
                reservedQty: r.reservedQty.toFixed(),
                reservedAt: r.reservedAt,
                reservedDays: Math.max(
                  0,
                  Math.round((today - this.istDay(r.reservedAt)) / 86400000),
                ),
              })),
    };
  }

  private display(
    item: StockRecord,
    actor: Actor,
    selected?: StockRecord['reservations'][number] | null,
  ) {
    const { reservations, ...stock } = item;
    const active = reservations.filter((r) => !r.releasedAt && !r.closedAt);
    const totalReserved = active.reduce(
      (sum, r) => sum.plus(r.reservedQty),
      new Prisma.Decimal(0),
    );
    const unreserved =
      item.status === 'CLOSED'
        ? new Prisma.Decimal(0)
        : Prisma.Decimal.max(0, item.stockQty.minus(totalReserved));
    // Never choose an arbitrary owner for a shared live batch. CLOSED retains legacy display.
    const reservation =
      selected !== undefined
        ? selected
        : item.status === 'CLOSED'
          ? (reservations[0] ?? null)
          : active.length === 1
            ? active[0]
            : null;
    const today = this.istDay(new Date());
    const canViewShortage =
      actor.role === 'ADMIN' ||
      active.some((r) => r.reservedById === actor.id) ||
      reservation?.reservedById === actor.id;
    const shortage = canViewShortage
      ? Prisma.Decimal.max(
          0,
          (item.status === 'CLOSED'
            ? (reservation?.reservedQty ?? new Prisma.Decimal(0))
            : totalReserved
          ).minus(item.stockQty),
        )
      : null;
    return {
      ...stock,
      availableQty: item.availableQty?.toFixed() ?? null,
      stockQty: item.stockQty.toFixed(),
      totalReservedQty: totalReserved.toFixed(),
      unreservedQty: unreserved.toFixed(),
      grDate: item.grDate?.toISOString().slice(0, 10) ?? null,
      lastMovementDate:
        item.lastMovementDate?.toISOString().slice(0, 10) ?? null,
      reservation: reservation || active.length ? 'Yes' : null,
      reservationId: reservation?.id ?? null,
      reservedQty: reservation?.reservedQty.toFixed() ?? null,
      soNumber: reservation?.soNumber ?? null,
      name: reservation?.reservedByName ?? null,
      zone: reservation?.reservedZoneName ?? null,
      reservedById: reservation?.reservedById ?? null,
      reservedDate: reservation?.reservedAt ?? null,
      reservedDays: reservation
        ? Math.max(
            0,
            Math.round(
              (today - this.istDay(reservation.reservedAt)) / 86400000,
            ),
          )
        : null,
      ageFromGrDays: item.grDate
        ? Math.round((today - item.grDate.getTime()) / 86400000)
        : null,
      shortageQty: shortage?.toFixed() ?? null,
      hasShortage: shortage ? shortage.greaterThan(0) : false,
      canReserve:
        Boolean(item.storageBin) &&
        selected == null &&
        item.status !== 'CLOSED' &&
        unreserved.greaterThan(0),
      canRelease:
        item.status === 'RESERVED' &&
        Boolean(
          reservation && !reservation.releasedAt && !reservation.closedAt,
        ) &&
        (actor.role === 'ADMIN' || reservation?.reservedById === actor.id),
      canTransfer:
        actor.role === 'ADMIN' &&
        item.status === 'RESERVED' &&
        !!reservation &&
        !reservation.releasedAt &&
        !reservation.closedAt,
    };
  }

  private istDay(date: Date): number {
    const shifted = new Date(date.getTime() + 19800000);
    return Date.UTC(
      shifted.getUTCFullYear(),
      shifted.getUTCMonth(),
      shifted.getUTCDate(),
    );
  }

  async uploads(query: FreeStockPageDto, userId: number) {
    await this.actor(userId, ['ADMIN']);
    const where: Prisma.FreeStockUploadWhereInput = query.search?.trim()
      ? { fileName: { contains: query.search.trim(), mode: 'insensitive' } }
      : {};
    const [data, total] = await this.prisma.$transaction([
      this.prisma.freeStockUpload.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.freeStockUpload.count({ where }),
    ]);
    return {
      data,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  async uploadDetail(id: number, userId: number) {
    await this.actor(userId, ['ADMIN']);
    const data = await this.prisma.freeStockUpload.findUnique({
      where: { id },
    });
    if (!data) throw new NotFoundException('Stock upload not found.');
    return { data };
  }

  async history(id: number, query: FreeStockPageDto, userId: number) {
    const actor = await this.actor(userId);
    const archived = !(await this.prisma.freeStockItem.findUnique({
      where: { id },
      select: { id: true },
    }));
    if (
      archived &&
      !(await this.prisma.freeStockItemArchive.findUnique({
        where: { id },
        select: { id: true },
      }))
    )
      throw new NotFoundException('Stock item not found.');
    const where = {
      stockItemId: id,
      ...(actor.role === 'ADMIN' ? {} : { reservedById: actor.id }),
    };
    const [data, total] = archived
      ? await this.prisma.$transaction([
          this.prisma.freeStockReservationArchive.findMany({
            where,
            orderBy: { id: 'desc' },
            skip: (query.page - 1) * query.limit,
            take: query.limit,
          }),
          this.prisma.freeStockReservationArchive.count({ where }),
        ])
      : await this.prisma.$transaction([
          this.prisma.freeStockReservation.findMany({
            where,
            orderBy: { id: 'desc' },
            skip: (query.page - 1) * query.limit,
            take: query.limit,
          }),
          this.prisma.freeStockReservation.count({ where }),
        ]);
    return {
      data,
      archived,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  async archives(query: FreeStockPageDto, userId: number) {
    const actor = await this.actor(userId);
    const search = query.search?.trim();
    const contains = { contains: search, mode: 'insensitive' as const };
    const where: Prisma.FreeStockItemArchiveWhereInput = search
      ? {
          OR: [
            { materialCode: contains },
            { batch: contains },
            { storageBin: contains },
            { certificateNo: contains },
            { reservations: { some: { soNumber: contains } } },
          ],
        }
      : {};
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.freeStockItemArchive.findMany({
        where,
        include: STOCK_INCLUDE,
        orderBy: { id: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.freeStockItemArchive.count({ where }),
    ]);
    return {
      data: rows.map((row) => this.display(row, actor)),
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  async reservationFile(
    path: string,
    userId: number,
    commit: boolean,
    fileName: string,
  ) {
    const actor = await this.actor(userId, ['SALES']);
    const lines = await this.readReservations(path);
    return this.processReservation(actor, lines, commit, fileName);
  }

  async reserve(dto: ReserveFreeStockDto, userId: number) {
    const actor = await this.actor(userId, ['SALES']);
    await this.reservationOwner(actor, dto.ownerId);
    return this.processReservation(
      actor,
      normalizeReservationLines(dto.lines),
      true,
      null,
    );
  }

  private async processReservation(
    actor: Actor,
    lines: ReservationInput[],
    commit: boolean,
    sourceFileName: string | null,
  ) {
    if (!actor.salesZone)
      throw new BadRequestException(
        'Your account must have a Sales Zone before reserving stock.',
      );
    if (commit)
      return this.confirmAllocation(actor, lines, null, sourceFileName);
    return this.previewAllocations(actor.id, lines, { sourceFileName });
  }

  async previewBulkReservation(
    path: string,
    userId: number,
    sourceFileName: string,
    ownerId?: number,
  ) {
    const actor = await this.actor(userId);
    const owner = await this.reservationOwner(actor, ownerId);
    const lines = await this.readReservations(path);
    return this.previewAllocations(
      actor.id,
      lines,
      { sourceFileName },
      owner.id,
    );
  }

  private selectedReservationLines(
    dto: SelectedFreeStockDto,
  ): StockAllocationRequest[] {
    return normalizeReservationLines(dto.lines).map((line, index) => {
      const { stockItemId } = dto.lines[index];
      if (
        !Number.isInteger(stockItemId) ||
        stockItemId < 1 ||
        stockItemId > 2147483647
      ) {
        throw new BadRequestException(
          'Select a valid stock row for each manual reservation.',
        );
      }
      return { ...line, stockItemId };
    });
  }

  async previewSelectedReservation(dto: SelectedFreeStockDto, userId: number) {
    const actor = await this.actor(userId);
    const owner = await this.reservationOwner(actor, dto.ownerId);
    const lines = this.selectedReservationLines(dto);
    return this.previewAllocations(actor.id, lines, undefined, owner.id);
  }

  private async previewAllocations(
    userId: number,
    lines: StockAllocationRequest[],
    options?: { sourceFileName: string | null },
    ownerId = userId,
  ) {
    const preview = await this.locked((tx) => this.buildAllocation(tx, lines));
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    const previewToken = this.signBulkPreview(
      userId,
      preview.fingerprint,
      expiresAt,
      ownerId,
    );
    // Track the advisory badge after the stock transaction has released its lock.
    const previewActivityId = await this.previewActivity.record(
      userId,
      expiresAt,
      preview.allocationLines.flatMap((line) => line.allocations),
    );
    return {
      message: 'Review the proposed allocations. Nothing has been reserved.',
      data: {
        ...preview.data,
        ...options,
        previewToken,
        ...(previewActivityId ? { previewActivityId } : {}),
      },
    };
  }

  async confirmSelectedReservation(
    dto: ConfirmSelectedFreeStockDto,
    userId: number,
  ) {
    const actor = await this.actor(userId);
    const owner = await this.reservationOwner(actor, dto.ownerId);
    const lines = this.selectedReservationLines(dto);
    const approved = this.approvedBulkFingerprint(
      dto.previewToken,
      actor.id,
      owner.id,
    );
    return this.confirmAllocation(actor, lines, approved, null, owner);
  }

  private async buildAllocation(
    tx: Prisma.TransactionClient,
    lines: StockAllocationRequest[],
  ) {
    const ids = [
      ...new Set(
        lines.flatMap(({ stockItemId }) =>
          stockItemId === undefined ? [] : [stockItemId],
        ),
      ),
    ];
    const codes = [...new Set(lines.map((line) => line.materialCode))];
    const items = await tx.freeStockItem.findMany({
      where: {
        ...(ids.length ? { id: { in: ids } } : { materialCode: { in: codes } }),
        status: {
          in: ['OPEN', 'RESERVED'],
        },
        stockQty: {
          gt: 0,
        },
      },
      include: ACTIVE_STOCK_INCLUDE,
    });
    const allocation = allocateStock(lines, items);
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(allocation))
      .digest('hex');
    return {
      fingerprint,
      allocationLines: allocation.lines,
      data: {
        ...allocation,
        lines: allocation.lines.map((line) => ({
          ...line,
          allocations: line.allocations.map(({ version, ...item }) => item),
        })),
      },
    };
  }

  private bulkPreviewKey(): string {
    const secret = process.env.JWT_SECRET;
    if (!secret)
      throw new Error('JWT_SECRET is required for bulk reservation previews.');
    return secret;
  }

  private signBulkPreview(
    actorId: number,
    fingerprint: string,
    expiresAt: Date,
    ownerId: number,
  ): string {
    const payload = Buffer.from(
      JSON.stringify({
        actorId,
        ownerId,
        fingerprint,
        expiresAt: expiresAt.getTime(),
      }),
    ).toString('base64url');
    const signature = createHmac('sha256', this.bulkPreviewKey())
      .update('free-stock-bulk:' + payload)
      .digest('base64url');
    return `${payload}.${signature}`;
  }

  private approvedBulkFingerprint(
    token: string,
    actorId: number,
    ownerId: number,
  ): string {
    const invalid = () =>
      new ConflictException({
        code: 'FREE_STOCK_BULK_PREVIEW_EXPIRED',
        message:
          'This preview is invalid or has expired. Preview the file again before confirming.',
      });
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra) throw invalid();
    const expected = createHmac('sha256', this.bulkPreviewKey())
      .update('free-stock-bulk:' + payload)
      .digest();
    const received = Buffer.from(signature, 'base64url');
    if (
      received.length !== expected.length ||
      !timingSafeEqual(received, expected)
    )
      throw invalid();
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
      if (
        data.actorId !== actorId ||
        (data.ownerId ?? data.actorId) !== ownerId ||
        typeof data.expiresAt !== 'number' ||
        data.expiresAt <= Date.now() ||
        typeof data.fingerprint !== 'string'
      )
        throw invalid();
      return data.fingerprint;
    } catch {
      throw invalid();
    }
  }

  async confirmBulkReservation(
    path: string,
    previewToken: string,
    userId: number,
    sourceFileName: string,
    ownerId?: number,
  ) {
    const actor = await this.actor(userId);
    const owner = await this.reservationOwner(actor, ownerId);
    const approved = this.approvedBulkFingerprint(
      previewToken,
      actor.id,
      owner.id,
    );
    const lines = await this.readReservations(path);
    return this.confirmAllocation(
      actor,
      lines,
      approved,
      sourceFileName,
      owner,
    );
  }

  /** Both Excel and selected-row confirmations share the same atomic allocator. */
  private async confirmAllocation(
    actor: Actor,
    lines: StockAllocationRequest[],
    approved: string | null,
    sourceFileName: string | null,
    owner = actor,
  ) {
    return this.locked(async (tx) => {
      const preview = await this.buildAllocation(tx, lines);
      if (approved !== null && preview.fingerprint !== approved)
        throw new ConflictException({
          code: 'FREE_STOCK_BULK_PREVIEW_CHANGED',
          message:
            'Stock or reservations changed since preview. Nothing was reserved. Preview the file again.',
        });
      const selected = preview.data.lines.flatMap((line) =>
        line.allocations.map((allocation) => ({
          ...allocation,
          soNumber: line.soNumber,
        })),
      );
      if (!selected.length)
        throw new ConflictException(
          'No requested stock is available. Nothing was reserved.',
        );
      const bulkReservationId = randomUUID(),
        reservedAt = new Date();
      for (let offset = 0; offset < selected.length; offset += 500) {
        const chunk = selected.slice(offset, offset + 500);
        await tx.freeStockReservation.createMany({
          data: chunk.map((line) => ({
            bulkReservationId,
            stockItemId: line.stockItemId,
            reservedQty: new Prisma.Decimal(line.allocatedQty),
            soNumber: line.soNumber,
            ...this.ownerFields(owner),
            reservedAt,
            sourceFileName,
          })),
        });
        const stockItemIds = [
          ...new Set(chunk.map((line) => line.stockItemId)),
        ];

        const changed = await tx.freeStockItem.updateMany({
          where: {
            id: {
              in: stockItemIds,
            },
            status: {
              in: ['OPEN', 'RESERVED'],
            },
          },
          data: {
            status: 'RESERVED',
            updatedAt: new Date(),
          },
        });

        if (changed.count !== stockItemIds.length) {
          throw new ConflictException(
            'Stock changed. The entire confirmation was rolled back. Preview again.',
          );
        }
      }
      if (actor.role === 'ADMIN') {
        await tx.freeStockReservationOwnershipEvent.create({
          data: {
            bulkReservationId,
            actorId: actor.id,
            actorName: actor.name,
            ownerId: owner.id,
            ownerName: owner.name,
            metadata: {
              eventType: 'ALLOCATION',
              previousOwners: [],
            },
          },
        });
      }
      return {
        message:
          'Available allocations reserved successfully. Review any pending quantities below.',
        data: {
          ...preview.data,
          bulkReservationId,
          reservedAt,
          reservedRows: selected.length,
          canConfirm: false,
        },
      };
    });
  }

  async transfer(
    ids: number[],
    recipientId: number,
    userId: number,
    expectedOwners?: TransferExpectedOwnerDto[],
  ) {
    const actor = await this.actor(userId, ['ADMIN']);
    const owner = await this.actor(recipientId);

    this.requireSalesZone(owner);

    // Preserve the ownership restriction for older API clients.
    const expectedOwnerMap = new Map(
      expectedOwners
        ? expectedOwners.map((row) => [row.reservationId, row.ownerId] as const)
        : ids.map((id) => [id, actor.id] as const),
    );

    if (
      (expectedOwners && expectedOwners.length !== ids.length) ||
      expectedOwnerMap.size !== ids.length ||
      ids.some((id) => !expectedOwnerMap.has(id))
    ) {
      throw new BadRequestException('Invalid reservation ownership details.');
    }

    return this.locked(async (tx) => {
      for (let offset = 0; offset < ids.length; offset += 500) {
        const chunk = ids.slice(offset, offset + 500);

        const reservations = await tx.freeStockReservation.findMany({
          where: {
            id: { in: chunk },
            releasedAt: null,
            closedAt: null,
            stockItem: { status: 'RESERVED' },
          },
          select: {
            id: true,
            reservedById: true,
            reservedByName: true,
          },
        });

        if (reservations.length !== chunk.length) {
          throw new ConflictException(
            'One or more selected reservations are no longer active. Nothing was transferred.',
          );
        }

        if (
          reservations.some(
            (row) => expectedOwnerMap.get(row.id) !== row.reservedById,
          )
        ) {
          throw new ConflictException(
            'Reservation ownership has changed. Please refresh and try again.',
          );
        }

        if (reservations.some((row) => row.reservedById === owner.id)) {
          throw new BadRequestException(
            'The recipient already owns one or more selected reservations.',
          );
        }

        const changed = await tx.freeStockReservation.updateMany({
          where: {
            id: { in: chunk },
            releasedAt: null,
            closedAt: null,
            stockItem: { status: 'RESERVED' },
            OR: reservations.map((row) => ({
              id: row.id,
              reservedById: row.reservedById,
            })),
          },
          data: this.ownerFields(owner),
        });

        if (changed.count !== chunk.length) {
          throw new ConflictException(
            'Reservations changed during transfer. Nothing was transferred.',
          );
        }

        await tx.freeStockReservationOwnershipEvent.create({
          data: {
            reservationIds: chunk,
            actorId: actor.id,
            actorName: actor.name,
            ownerId: owner.id,
            ownerName: owner.name,
            metadata: {
              eventType: 'TRANSFER',
              previousOwners: reservations.map((row) => ({
                reservationId: row.id,
                previousOwnerId: row.reservedById,
                previousOwnerName: row.reservedByName,
              })),
            },
          },
        });
      }

      return {
        message: `Transferred ${ids.length} reservation(s) to ${owner.name}.`,
        data: {
          transferredRows: ids.length,
        },
      };
    });
  }

  async release(ids: number[], userId: number) {
    const actor = await this.actor(userId);

    return this.locked(async (tx) => {
      const reservations = await tx.freeStockReservation.findMany({
        where: {
          id: { in: ids },
        },
        include: {
          stockItem: true,
        },
      });

      const map = new Map(reservations.map((row) => [row.id, row]));

      const errors = ids.flatMap((id) => {
        const reservation = map.get(id);

        if (
          !reservation ||
          reservation.releasedAt ||
          reservation.closedAt ||
          reservation.stockItem.status !== 'RESERVED'
        ) {
          return [
            {
              reservationId: id,
              message: 'Item is not actively RESERVED.',
            },
          ];
        }

        if (actor.role !== 'ADMIN' && reservation.reservedById !== actor.id) {
          return [
            {
              reservationId: id,
              message: 'Only the owner or ADMIN can release this reservation.',
            },
          ];
        }

        return [];
      });

      if (errors.length) {
        throw new ConflictException({
          code: 'FREE_STOCK_RELEASE_REJECTED',
          message: 'Nothing was released.',
          errors,
        });
      }

      const released = await tx.freeStockReservation.updateMany({
        where: {
          id: { in: ids },
          releasedAt: null,
          closedAt: null,
        },
        data: {
          releasedAt: new Date(),
          releasedById: actor.id,
          releasedByName: actor.name,
        },
      });

      if (released.count !== ids.length) {
        throw new ConflictException(
          'Stock changed. The entire release was rolled back.',
        );
      }

      await this.refreshReleasedStockStatus(
        tx,
        reservations.map((row) => row.stockItemId),
      );

      return {
        message: 'Reservations released successfully.',
        data: {
          releasedRows: released.count,
        },
      };
    });
  }
  private async refreshReleasedStockStatus(
    tx: Prisma.TransactionClient,
    stockItemIds: number[],
  ) {
    const ids = [...new Set(stockItemIds)];

    if (!ids.length) return;

    const now = new Date();

    await tx.freeStockItem.updateMany({
      where: {
        id: { in: ids },
        status: 'RESERVED',
        reservations: {
          none: {
            releasedAt: null,
            closedAt: null,
          },
        },
      },
      data: {
        status: 'OPEN',
        updatedAt: now,
      },
    });

    await tx.freeStockItem.updateMany({
      where: {
        id: { in: ids },
        status: 'RESERVED',
        reservations: {
          some: {
            releasedAt: null,
            closedAt: null,
          },
        },
      },
      data: {
        updatedAt: now,
      },
    });
  }
  async releaseSo(soNumber: string, userId: number) {
    const actor = await this.actor(userId);

    const so = soNumber?.trim();

    if (!so) {
      throw new BadRequestException('SO Number is required.');
    }

    return this.locked(async (tx) => {
      const reservations = await tx.freeStockReservation.findMany({
        where: {
          soNumber: so,
          releasedAt: null,
          closedAt: null,

          stockItem: {
            is: {
              status: 'RESERVED',
            },
          },

          ...(actor.role === 'SALES' ? { reservedById: actor.id } : {}),
        },

        select: {
          id: true,
          stockItemId: true,
        },
      });

      if (!reservations.length) {
        throw new ConflictException(
          'No active reservations found for this SO Number.',
        );
      }

      const reservationIds = reservations.map((row) => row.id);

      const stockItemIds = [
        ...new Set(reservations.map((row) => row.stockItemId)),
      ];

      const released = await tx.freeStockReservation.updateMany({
        where: {
          id: { in: reservationIds },
          releasedAt: null,
          closedAt: null,
        },

        data: {
          releasedAt: new Date(),
          releasedById: actor.id,
          releasedByName: actor.name,
        },
      });

      if (released.count !== reservationIds.length) {
        throw new ConflictException(
          'Stock changed. The entire release was rolled back.',
        );
      }
      await this.refreshReleasedStockStatus(tx, stockItemIds);
      return {
        message: 'SO reservations released successfully.',
        data: {
          releasedRows: released.count,
        },
      };
    });
  }
  async template(userId: number): Promise<Buffer> {
    await this.actor(userId, ['ADMIN', 'SALES']);
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Reservations');
    const aliases = await this.columnConfig.reservations();
    sheet.columns = [
      {
        header: aliases.materialCode[0].toUpperCase(),
        key: 'material',
        width: 28,
      },
      { header: aliases.qty[0].toUpperCase(), key: 'qty', width: 14 },
      { header: aliases.soNumber[0].toUpperCase(), key: 'so', width: 24 },
    ];
    for (const column of [1, 3]) sheet.getColumn(column).numFmt = '@';
    sheet.getRow(1).font = { bold: true };
    sheet.getRow(1).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFFFCC00' },
    };
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    return Buffer.from(await book.xlsx.writeBuffer());
  }
}
