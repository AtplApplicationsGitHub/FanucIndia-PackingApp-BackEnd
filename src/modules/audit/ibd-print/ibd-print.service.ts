import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { IbdPrintQueryDto, IbdPrintUploadQueryDto } from './ibd-print.dto';
import {
  IBD_PRINT_DEFAULT_HEADERS,
  IBD_PRINT_FIELDS,
  IBD_PRINT_HEADER_KEYS,
  readIbdPrintWorkbook,
} from './ibd-print.excel';

function searchTerm(search?: string) {
  return search?.trim().replace(/[\\%_]/g, '\\$&');
}

function pagination(page: number, limit: number, total: number) {
  return { page, limit, total, totalPages: Math.ceil(total / limit) };
}
export type IbdPrintLog = {
  jobId: string;
  printedById: number;
  printedBy: string;
  attemptedAt: string;
  printedAt: string | null;
  mode: 'ALL' | 'SELECTED';
  printerId: number;
  quantity: number;
  status: 'PENDING' | 'SENT' | 'FAILED' | 'UNKNOWN';
  completedAt?: string;
  error?: string;
};

type FilePrintStatus = 'NOT_PRINTED' | 'PENDING' | 'SENT' | 'UNKNOWN';
const SENT_FILE_LOG = [{ mode: 'ALL', status: 'SENT' }];

const SENT_ROW_LOG = [{ status: 'SENT' }];
// Require at least one row: an empty upload is never considered printed.
const ALL_ROWS_SENT: Prisma.IbdPrintUploadWhereInput = {
  rows: {
    some: {},
    every: { printLogs: { array_contains: SENT_ROW_LOG } },
  },
};
function logs(value: Prisma.JsonValue): IbdPrintLog[] {
  return Array.isArray(value) ? (value as unknown as IbdPrintLog[]) : [];
}

function latestPrint(value: Prisma.JsonValue) {
  const sent = logs(value).filter(
    (entry) => entry.status === 'SENT' && entry.printedAt,
  );

  const latest = sent.reduce<IbdPrintLog | undefined>(
    (best, entry) =>
      !best || entry.printedAt! >= best.printedAt! ? entry : best,
    undefined,
  );

  return {
    printedBy: latest?.printedBy ?? null,
    printedAt: latest?.printedAt ?? null,
  };
}

function filePrintStatus(value: Prisma.JsonValue): FilePrintStatus {
  const all = logs(value).filter((entry) => entry.mode === 'ALL');

  if (all.some((entry) => entry.status === 'SENT')) return 'SENT';

  if (all.some((entry) => entry.status === 'UNKNOWN')) return 'UNKNOWN';

  if (all.some((entry) => entry.status === 'PENDING')) return 'PENDING';

  return 'NOT_PRINTED';
}

function uploadSummary<
  T extends {
    printLogs: Prisma.JsonValue;
    rowCount: number;
  },
>(upload: T, rowCompletion?: ReturnType<typeof latestPrint>) {
  const { printLogs, ...metadata } = upload;
  const bulkStatus = filePrintStatus(printLogs);
  const printStatus = rowCompletion ? 'SENT' : bulkStatus;
  const printed =
    bulkStatus === 'SENT'
      ? latestPrint(printLogs)
      : (rowCompletion ?? latestPrint(printLogs));

  const historyDate = (entry: IbdPrintLog) =>
    entry.printedAt ?? entry.completedAt ?? entry.attemptedAt;

  const printHistory = logs(printLogs)
    .filter((entry) => entry.mode === 'ALL')
    .sort((a, b) => historyDate(b).localeCompare(historyDate(a)))
    .map((entry) => ({
      status: entry.status,
      error: entry.error ?? null,
      printedBy: entry.printedBy,
      printedAt: entry.printedAt,
      attemptedAt: entry.attemptedAt,
      completedAt: entry.completedAt ?? null,
    }));

  return {
    ...metadata,
    ...printed,
    printStatus,
    canPrint: metadata.rowCount > 0 && printStatus === 'NOT_PRINTED',
    printHistory,
  };
}

function rowSummary<T extends { printLogs: Prisma.JsonValue }>(
  row: T,
  filePrintLogs: Prisma.JsonValue,
) {
  const { printLogs, ...data } = row;

  const combinedLogs = [
    ...logs(filePrintLogs).filter((entry) => entry.mode === 'ALL'),
    ...logs(printLogs),
  ];

  const uniqueLogs = [
    ...new Map(combinedLogs.map((entry) => [entry.jobId, entry])).values(),
  ];

  const historyDate = (entry: IbdPrintLog) =>
    entry.printedAt ?? entry.completedAt ?? entry.attemptedAt;

  const printHistory = uniqueLogs
    .sort((a, b) => historyDate(b).localeCompare(historyDate(a)))
    .map((entry) => ({
      status: entry.status,
      error: entry.error ?? null,
      printedBy: entry.printedBy,
      printedAt: entry.printedAt,
      attemptedAt: entry.attemptedAt,
      completedAt: entry.completedAt ?? null,
    }));

  return {
    ...data,
    ...latestPrint(uniqueLogs as unknown as Prisma.JsonValue),
    printHistory,
  };
}

@Injectable()
export class IbdPrintService {
  constructor(private readonly prisma: PrismaService) {}

  async upload(
    buffer: Buffer,
    fileName: string,
    uploadedById: number,
    uploadedByName: string,
  ) {
    const configured = await this.prisma.systemConfig.findMany({
      where: { key: { in: Object.values(IBD_PRINT_HEADER_KEYS) } },
      select: { key: true, value: true },
    });
    const valuesByKey = new Map(
      configured.map(({ key, value }) => [key, value]),
    );
    const headers = { ...IBD_PRINT_DEFAULT_HEADERS };
    for (const field of IBD_PRINT_FIELDS) {
      headers[field] =
        valuesByKey.get(IBD_PRINT_HEADER_KEYS[field]) ?? headers[field];
    }
    const rows = await readIbdPrintWorkbook(buffer, headers);

    return this.prisma.ibdPrintUpload.create({
      data: {
        fileName,
        uploadedById,
        uploadedByName,
        rowCount: rows.length,
        rows: { createMany: { data: rows } },
      },
    });
  }

  async list({
    page,
    limit,
    search,
    uploadedDate,
    includeInvoiceStatus,
    printFilter,
  }: IbdPrintUploadQueryDto) {
    const term = searchTerm(search);
    const where: Prisma.IbdPrintUploadWhereInput = {};
    if (uploadedDate) {
      const start = new Date(`${uploadedDate}T00:00:00+05:30`);

      const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

      where.uploadedAt = {
        gte: start,
        lt: end,
      };
    }
    if (term) {
      where.OR = [
        { fileName: { contains: term, mode: 'insensitive' } },
        { uploadedByName: { contains: term, mode: 'insensitive' } },
        {
          rows: {
            some: { fjInvoice: { contains: term, mode: 'insensitive' } },
          },
        },
      ];
      const id = Number(search?.trim());
      if (Number.isInteger(id) && id > 0 && id <= 2147483647) {
        where.OR.push({ id });
      }
    }
    if (printFilter === 'PRINTED' || printFilter === 'NOT_PRINTED') {
      const printedWhere: Prisma.IbdPrintUploadWhereInput = {
        OR: [
          {
            printLogs: {
              array_contains: SENT_FILE_LOG,
            },
          },
          ALL_ROWS_SENT,
        ],
      };

      where.AND = [
        printFilter === 'PRINTED' ? printedWhere : { NOT: printedWhere },
      ];
    }

    return this.prisma.$transaction(
      async (tx) => {
        const [uploads, total] = await Promise.all([
          tx.ibdPrintUpload.findMany({
            where,
            skip: (page - 1) * limit,
            take: limit,
            orderBy: [{ uploadedAt: 'desc' }, { id: 'desc' }],
          }),
          tx.ibdPrintUpload.count({ where }),
        ]);
        const invoices = await tx.ibdPrintRow.groupBy({
          by: ['uploadId', 'fjInvoice'],
          where: {
            uploadId: { in: uploads.map(({ id }) => id) },
            fjInvoice: { not: null },
          },
          orderBy: { fjInvoice: 'asc' },
        });
        const invoicesByUpload = new Map<number, Set<string>>();
        for (const { uploadId, fjInvoice } of invoices) {
          const invoice = fjInvoice?.trim();
          if (!invoice) continue;
          const values = invoicesByUpload.get(uploadId) ?? new Set<string>();
          values.add(invoice);
          invoicesByUpload.set(uploadId, values);
        }
        // Optional mobile-only summary. Use row delivery logs, including full-upload
        // jobs, rather than the file-level print flag which ignores selected prints.
        const summariesByUpload = new Map<
          number,
          Map<
            string,
            {
              invoiceNumber: string;
              rowCount: number;
              printedCount: number;
              invoiceValues: string[];
            }
          >
        >();
        if (includeInvoiceStatus === 'true' && uploads.length) {
          const fileSent = new Set(
            uploads
              .filter((upload) =>
                logs(upload.printLogs).some(
                  (entry) =>
                    entry.mode === 'ALL' &&
                    entry.status === 'SENT' &&
                    entry.printedAt,
                ),
              )
              .map((upload) => upload.id),
          );
          const rows = await tx.ibdPrintRow.findMany({
            where: {
              uploadId: { in: uploads.map(({ id }) => id) },
              fjInvoice: { not: null },
            },
            select: { uploadId: true, fjInvoice: true, printLogs: true },
          });
          for (const row of rows) {
            const invoiceNumber = row.fjInvoice?.trim();
            if (!invoiceNumber) continue;
            const group =
              summariesByUpload.get(row.uploadId) ??
              new Map<
                string,
                {
                  invoiceNumber: string;
                  rowCount: number;
                  printedCount: number;
                  invoiceValues: string[];
                }
              >();
            const summary = group.get(invoiceNumber) ?? {
              invoiceNumber,
              rowCount: 0,
              printedCount: 0,
              invoiceValues: [],
            };
            if (
              row.fjInvoice !== null &&
              !summary.invoiceValues.includes(row.fjInvoice)
            )
              summary.invoiceValues.push(row.fjInvoice);
            summary.rowCount++;
            if (
              fileSent.has(row.uploadId) ||
              latestPrint(row.printLogs).printedAt
            )
              summary.printedCount++;
            group.set(invoiceNumber, summary);
            summariesByUpload.set(row.uploadId, group);
          }
        }
        const rowCompletions = await this.rowPrintCompletions(
          tx,
          uploads
            .filter((upload) => filePrintStatus(upload.printLogs) !== 'SENT')
            .map((upload) => upload.id),
        );
        return {
          data: uploads.map((upload) => ({
            ...uploadSummary(upload, rowCompletions.get(upload.id)),
            invoiceNumbers: [...(invoicesByUpload.get(upload.id) ?? [])],
            ...(includeInvoiceStatus === 'true'
              ? {
                  invoiceSummaries: [
                    ...(summariesByUpload.get(upload.id)?.values() ?? []),
                  ],
                }
              : {}),
          })),
          pagination: pagination(page, limit, total),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async detail(
    uploadId: number,
    { page, limit, search, invoiceNumber, printFilter }: IbdPrintQueryDto,
  ) {
    const term = searchTerm(search);
    const where: Prisma.IbdPrintRowWhereInput = { uploadId };
    if (invoiceNumber !== undefined)
      where.fjInvoice = { equals: invoiceNumber };
    if (term) {
      where.OR = IBD_PRINT_FIELDS.map((field) => ({
        [field]: { contains: term, mode: 'insensitive' },
      }));
    }
    if (printFilter === 'PRINTED' || printFilter === 'NOT_PRINTED') {
      const printedWhere: Prisma.IbdPrintRowWhereInput = {
        OR: [
          {
            printLogs: {
              array_contains: SENT_ROW_LOG,
            },
          },
          {
            upload: {
              is: {
                printLogs: {
                  array_contains: SENT_FILE_LOG,
                },
              },
            },
          },
        ],
      };

      where.AND = [
        printFilter === 'PRINTED' ? printedWhere : { NOT: printedWhere },
      ];
    }

    return this.prisma.$transaction(
      async (tx) => {
        const [upload, data, total] = await Promise.all([
          tx.ibdPrintUpload.findUnique({ where: { id: uploadId } }),
          tx.ibdPrintRow.findMany({
            where,
            skip: (page - 1) * limit,
            take: limit,
            orderBy: { rowNumber: 'asc' },
          }),
          tx.ibdPrintRow.count({ where }),
        ]);
        if (!upload)
          throw new NotFoundException('IBD Print upload was not found.');

        const rowCompletions = await this.rowPrintCompletions(
          tx,
          filePrintStatus(upload.printLogs) === 'SENT' ? [] : [upload.id],
        );
        return {
          upload: uploadSummary(upload, rowCompletions.get(upload.id)),
          data: data.map((row) => rowSummary(row, upload.printLogs)),
          pagination: pagination(page, limit, total),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  // Use the same all-rows predicate as the main tabs. Only read row logs
  // for completed uploads that do not already have a successful bulk job.
  private async rowPrintCompletions(
    tx: Prisma.TransactionClient,
    uploadIds: number[],
  ) {
    const completions = new Map<number, ReturnType<typeof latestPrint>>();
    if (!uploadIds.length) return completions;

    const completed = await tx.ibdPrintUpload.findMany({
      where: { id: { in: uploadIds }, ...ALL_ROWS_SENT },
      select: { id: true, rows: { select: { printLogs: true } } },
    });
    for (const upload of completed) {
      let latest: ReturnType<typeof latestPrint> = {
        printedBy: null,
        printedAt: null,
      };
      for (const row of upload.rows) {
        const print = latestPrint(row.printLogs);
        if (
          print.printedAt &&
          (!latest.printedAt || print.printedAt >= latest.printedAt)
        ) {
          latest = print;
        }
      }
      completions.set(upload.id, latest);
    }
    return completions;
  }

  async printData(uploadId: number, rowIds: number[] = []) {
    const ids = [...new Set(rowIds)];
    const upload = await this.prisma.ibdPrintUpload.findUnique({
      where: { id: uploadId },
      include: {
        rows: {
          where: ids.length ? { id: { in: ids } } : undefined,
          orderBy: { rowNumber: 'asc' },
        },
      },
    });
    if (!upload) throw new NotFoundException('IBD Print upload was not found.');
    if (ids.length && upload.rows.length !== ids.length) {
      throw new BadRequestException(
        'Every selected row must belong to this IBD Print upload.',
      );
    }

    const { rows, ...metadata } = upload;
    return { upload: metadata, data: rows };
  }
  async beginPrint(uploadId: number, rowIds: number[], log: IbdPrintLog) {
    if (!rowIds.length) {
      throw new BadRequestException('This upload has no rows to print.');
    }

    await this.prisma.$transaction(
      async (tx) => {
        const upload = await this.lockUpload(tx, uploadId);

        if (
          log.mode === 'ALL' &&
          (filePrintStatus(upload.printLogs) !== 'NOT_PRINTED' ||
            (await tx.ibdPrintUpload.findFirst({
              where: { id: uploadId, ...ALL_ROWS_SENT },
              select: { id: true },
            })) !== null)
        ) {
          throw new ConflictException(
            'Full-file printing is already submitted or requires verification. Use the detail page to reprint rows.',
          );
        }

        const entry = JSON.stringify([log]);

        if (log.mode === 'ALL') {
          const fileEntry = JSON.stringify([
            {
              ...log,
              rowCount: rowIds.length,
              totalLabels: rowIds.length * log.quantity,
            },
          ]);

          await tx.$executeRaw`
  UPDATE "IbdPrintUpload"
  SET "printLogs" = "printLogs" || ${fileEntry}::jsonb
  WHERE id = ${uploadId}
`;

          return;
        }

        for (let offset = 0; offset < rowIds.length; offset += 1000) {
          const ids = rowIds.slice(offset, offset + 1000);

          const count = await tx.$executeRaw`
          UPDATE "IbdPrintRow"
          SET "printLogs" = "printLogs" || ${entry}::jsonb
          WHERE "uploadId" = ${uploadId}
          AND id IN (${Prisma.join(ids)})
        `;

          if (count !== ids.length) {
            throw new BadRequestException(
              'Every selected row must belong to this IBD Print upload.',
            );
          }
        }
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 30000,
      },
    );
  }
  async finishPrint(
    uploadId: number,
    rowIds: number[],
    log: IbdPrintLog,
    status: 'SENT' | 'FAILED' | 'UNKNOWN',
    error?: string,
  ) {
    const completedAt = new Date().toISOString();

    const patch = JSON.stringify({
      status,
      completedAt,
      printedAt: status === 'SENT' ? completedAt : null,
      ...(error ? { error } : {}),
    });

    await this.prisma.$transaction(
      async (tx) => {
        await this.lockUpload(tx, uploadId);

        const updatedLogs = Prisma.sql`
        (
          SELECT COALESCE(
            jsonb_agg(
              CASE
                WHEN item->>'jobId' = ${log.jobId}
                AND item->>'status' = 'PENDING'
                THEN item || ${patch}::jsonb
                ELSE item
              END
              ORDER BY ord
            ),
            '[]'::jsonb
          )
          FROM jsonb_array_elements("printLogs")
          WITH ORDINALITY AS e(item, ord)
        )
      `;

        if (log.mode === 'ALL') {
          await tx.$executeRaw`
    UPDATE "IbdPrintUpload"
    SET "printLogs" = ${updatedLogs}
    WHERE id = ${uploadId}
  `;

          return;
        }

        for (let offset = 0; offset < rowIds.length; offset += 1000) {
          const ids = rowIds.slice(offset, offset + 1000);

          const count = await tx.$executeRaw`
          UPDATE "IbdPrintRow"
          SET "printLogs" = ${updatedLogs}
          WHERE "uploadId" = ${uploadId}
          AND id IN (${Prisma.join(ids)})
        `;

          if (count !== ids.length) {
            throw new NotFoundException('IBD Print rows were not found.');
          }
        }
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 30000,
      },
    );
  }
  private async lockUpload(tx: Prisma.TransactionClient, uploadId: number) {
    const [upload] = await tx.$queryRaw<
      { id: number; printLogs: Prisma.JsonValue }[]
    >`
    SELECT id, "printLogs"
    FROM "IbdPrintUpload"
    WHERE id = ${uploadId}
    FOR UPDATE
  `;

    if (!upload) {
      throw new NotFoundException('IBD Print upload was not found.');
    }

    return upload;
  }
  async remove(uploadId: number): Promise<void> {
    const { count } = await this.prisma.ibdPrintUpload.deleteMany({
      where: { id: uploadId },
    });
    if (!count) throw new NotFoundException('IBD Print upload was not found.');
  }
}
