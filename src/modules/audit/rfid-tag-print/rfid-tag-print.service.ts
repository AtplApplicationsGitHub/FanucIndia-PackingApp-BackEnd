import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomInt } from 'node:crypto';
import { PrismaService } from '../../../prisma.service';
import { CreateRfidTagDto, RfidTagImportDto, RfidTagPageDto, RfidTagQueryDto } from './rfid-tag-print.dto';
import { readRfidWorkbook, RFID_DEFAULT_HEADERS, RFID_HEADER_KEYS } from './rfid-tag-print.excel';
import { getRfidTagLength, paddedRfidValue } from '../shared/rfid-tag-length';

const tableFields = {
  id: true, displayText: true, tagNumber: true, tagId: true, printedBy: true, printedAt: true,
} satisfies Prisma.RfidTagPrintRowSelect;
const ONE_DAY_MS = 86400000;
const ID_BATCH_SIZE = 500;
const ID_GENERATION_ATTEMPTS = 5;

// Keep the identity as a string: 24 digits exceed JavaScript safe integer precision.
function newTagId(): string {
  return String(randomInt(100_000_000_000, 1_000_000_000_000)) +
    String(randomInt(0, 1_000_000_000_000)).padStart(12, '0');
}

@Injectable()
export class RfidTagPrintService {
  constructor(private readonly prisma: PrismaService) {}

  async list({ page, limit, search, fromDate, toDate }: RfidTagQueryDto) {
    if (fromDate && toDate && fromDate > toDate) {
      throw new BadRequestException('From date must be on or before To date.');
    }
    const contains = search?.trim().replace(/[\\%_]/g, '\\$&');
    const where: Prisma.RfidTagPrintRowWhereInput = {};
    if (contains) {
      const match = { contains, mode: 'insensitive' as const };
      where.OR = [{ displayText: match }, { tagNumber: match }, { tagId: { contains } }];
    }
    if (fromDate || toDate) {
      where.createdAt = {
        gte: fromDate ? new Date(fromDate + 'T00:00:00+05:30') : undefined,
        lt: toDate ? new Date(Date.parse(toDate + 'T00:00:00+05:30') + ONE_DAY_MS) : undefined,
      };
    }

    const [data, total] = await this.prisma.$transaction([
      this.prisma.rfidTagPrintRow.findMany({
        where, select: tableFields, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit, take: limit,
      }),
      this.prisma.rfidTagPrintRow.count({ where }),
    ]);
    return { data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  async create(dto: CreateRfidTagDto, createdBy: string) {
    const length = await getRfidTagLength(this.prisma);
    const fields = this.tagFields(dto.tagNumber, length);
    return this.prisma.$transaction(async (tx) => {
      const identities = await this.resolveTagIds(tx, [fields.tagNumber]);
      return tx.rfidTagPrintRow.create({
        data: {
          displayText: dto.displayText?.trim().replaceAll('\0', '') || null,
          ...fields,
          tagId: identities.get(fields.tagNumber)!,
          createdBy,
        },
        select: { ...tableFields, createdBy: true, createdAt: true },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 60000 });
  }

  async previewImport(buffer: Buffer) {
    const [{ columns, rows }, configs] = await Promise.all([
      readRfidWorkbook(buffer),
      this.prisma.systemConfig.findMany({ where: { key: { in: Object.values(RFID_HEADER_KEYS) } } }),
    ]);
    const byKey = new Map(configs.map(({ key, value }) => [key, value.trim()]));
    const defaults = {
      displayText: byKey.get(RFID_HEADER_KEYS.displayText) || RFID_DEFAULT_HEADERS.displayText,
      tagNumber: byKey.get(RFID_HEADER_KEYS.tagNumber) || RFID_DEFAULT_HEADERS.tagNumber,
    };
    const matchingColumn = (header: string) => {
      const matches = columns.filter((column) => column.header.toLowerCase() === header.toLowerCase());
      return matches.length === 1 ? matches[0].index : null;
    };
    const displayTextColumn = matchingColumn(defaults.displayText);
    const tagNumberColumn = matchingColumn(defaults.tagNumber);
    return {
      columns,
      defaults,
      suggestedMapping: displayTextColumn && tagNumberColumn && displayTextColumn !== tagNumberColumn
        ? { displayTextColumn, tagNumberColumn }
        : null,
      rowCount: rows.length,
      sampleRows: rows.slice(0, 10),
    };
  }

  async import(buffer: Buffer, dto: RfidTagImportDto, createdBy: string) {
    if (dto.displayTextColumn === dto.tagNumberColumn) {
      throw new BadRequestException('Map Display Text and Tag Number to different columns.');
    }

    const { rows } = await readRfidWorkbook(buffer);
    const length = await getRfidTagLength(this.prisma);
    const data = rows.map(({ rowNumber, values }) => ({
      displayText: values[dto.displayTextColumn - 1].replaceAll('\0', '') || null,
      ...this.tagFields(values[dto.tagNumberColumn - 1], length, rowNumber),
      createdBy,
    }));
    const inserted = await this.prisma.$transaction(async (tx) => {
      const identities = await this.resolveTagIds(tx, data.map(({ tagNumber }) => tagNumber));
      return tx.rfidTagPrintRow.createManyAndReturn({
        data: data.map((row) => ({ ...row, tagId: identities.get(row.tagNumber)! })),
        select: { id: true },
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 60000 });
    return { importedCount: inserted.length, rowIds: inserted.map(({ id }) => id).sort((a, b) => a - b) };
  }

  async logs(rowId: number, { page, limit }: RfidTagPageDto) {
    const row = await this.prisma.rfidTagPrintRow.findUnique({ where: { id: rowId }, select: { id: true } });
    if (!row) throw new NotFoundException('RFID tag record was not found.');

    const where = { rowId };
    const [data, total] = await this.prisma.$transaction([
      this.prisma.rfidTagPrintLog.findMany({
        where, orderBy: [{ attemptedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit, take: limit,
        select: {
          jobId: true, status: true, error: true, quantity: true, printedAt: true,
          printedBy: true, printerId: true, attemptedAt: true, completedAt: true,
        },
      }),
      this.prisma.rfidTagPrintLog.count({ where }),
    ]);
    return { data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  // A single persistent identity per exact, trimmed Tag Number. Duplicate print
  // rows are allowed. Unique constraints arbitrate concurrent imports/creates.
  private async resolveTagIds(tx: Prisma.TransactionClient, tagNumbers: string[]) {
    const unique = [...new Set(tagNumbers)].sort();
    const identities = new Map<string, string>();
    for (let offset = 0; offset < unique.length; offset += ID_BATCH_SIZE) {
      const batch = unique.slice(offset, offset + ID_BATCH_SIZE);
      const read = async () => {
        const existing = await tx.rfidTagIdentity.findMany({
          where: { tagNumber: { in: batch } },
          select: { tagNumber: true, tagId: true },
        });
        for (const { tagNumber, tagId } of existing) identities.set(tagNumber, tagId);
      };
      await read();
      for (let attempt = 0; attempt < ID_GENERATION_ATTEMPTS; attempt++) {
        const missing = batch.filter((tagNumber) => !identities.has(tagNumber));
        if (!missing.length) break;
        await tx.rfidTagIdentity.createMany({
          data: missing.map((tagNumber) => ({ tagNumber, tagId: newTagId() })),
          skipDuplicates: true,
        });
        // A concurrent request might have created the same Tag Number; a rare
        // generated-ID collision leaves it missing and is retried.
        await read();
      }
      if (batch.some((tagNumber) => !identities.has(tagNumber))) {
        throw new ServiceUnavailableException('Could not assign a unique RFID Tag ID. Please retry.');
      }
    }
    return identities;
  }

  private tagFields(value: string, length: number, rowNumber?: number) {
    const tag = value.trim();
    const location = rowNumber === undefined ? '' : ' on Excel row ' + rowNumber;
    if (!tag) throw new BadRequestException('Tag Number is required' + location + '.');
    const paddedTagNumber = paddedRfidValue(tag, length);
    if (tag.includes('\0') || paddedTagNumber === null) {
      throw new BadRequestException(`Tag Number must fit the ${length}-character RFID field` + location + '.');
    }
    return { tagNumber: tag, paddedTagNumber };
  }
}
