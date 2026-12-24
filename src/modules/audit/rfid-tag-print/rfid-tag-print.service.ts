import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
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
    const where: Prisma.RfidTagPrintRowWhereInput = { deletedAt: null };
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
      const [tagId] = await this.allocateTagIds(tx, [fields.tagNumber]);
      return tx.rfidTagPrintRow.create({
        data: {
          displayText: dto.displayText?.trim().replaceAll('\0', '') || null,
          ...fields,
          tagId,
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
      const tagIds = await this.allocateTagIds(tx, data.map(({ tagNumber }) => tagNumber));
      return tx.rfidTagPrintRow.createManyAndReturn({
        data: data.map((row, index) => ({ ...row, tagId: tagIds[index] })),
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

  async remove(rowIds: number[], deletedBy: string) {
    const ids = [...new Set(rowIds)].sort((a, b) => a - b);
    if (!ids.length) throw new BadRequestException('Select at least one RFID tag to delete.');

    return this.prisma.$transaction(async (tx) => {
      // Lock active rows in a stable order, also used when starting a print job.
      const rows = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM "RfidTagPrintRow"
        WHERE id IN (${Prisma.join(ids)}) AND "deletedAt" IS NULL
        ORDER BY id FOR UPDATE
      `;
      if (rows.length !== ids.length) {
        throw new NotFoundException('One or more RFID tag records were not found or were already deleted.');
      }
      const pending = await tx.rfidTagPrintLog.findFirst({
        where: { rowId: { in: ids }, status: 'PENDING' },
        select: { id: true },
      });
      if (pending) {
        throw new ConflictException('A selected RFID tag has a pending print job. Verify the print status before deleting.');
      }
      const { count } = await tx.rfidTagPrintRow.updateMany({
        where: { id: { in: ids }, deletedAt: null },
        data: { deletedAt: new Date(), deletedBy },
      });
      return { deletedCount: count };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 60000 });
  }

  // Allocate one distinct identity per input row, including repeated Tag Numbers.
  // A primary key on tagId prevents collisions even during concurrent imports.
  private async allocateTagIds(tx: Prisma.TransactionClient, tagNumbers: string[]): Promise<string[]> {
    const tagIds: string[] = [];
    for (let offset = 0; offset < tagNumbers.length; offset += ID_BATCH_SIZE) {
      let pending = tagNumbers.slice(offset, offset + ID_BATCH_SIZE).map((tagNumber, index) => ({
        tagNumber, index: offset + index,
      }));
      for (let attempt = 0; pending.length && attempt < ID_GENERATION_ATTEMPTS; attempt++) {
        const used = new Set<string>();
        const candidates = pending.map((row) => {
          let tagId = newTagId();
          while (used.has(tagId)) tagId = newTagId();
          used.add(tagId);
          return { ...row, tagId };
        });
        const inserted = await tx.rfidTagIdentity.createManyAndReturn({
          data: candidates.map(({ tagNumber, tagId }) => ({ tagNumber, tagId })),
          select: { tagId: true },
          skipDuplicates: true,
        });
        const insertedIds = new Set(inserted.map(({ tagId }) => tagId));
        pending = [];
        for (const { index, tagNumber, tagId } of candidates) {
          if (insertedIds.has(tagId)) tagIds[index] = tagId;
          else pending.push({ index, tagNumber });
        }
      }
      if (pending.length) {
        throw new ServiceUnavailableException('Could not assign a unique RFID Tag ID. Please retry.');
      }
    }
    return tagIds;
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
