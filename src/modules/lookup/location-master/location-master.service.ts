import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import {
  DeleteLocationQueryDto,
  LocationMasterQueryDto,
} from './location-master.dto';
import {
  createLocationWorkbook,
  LocationUploadRow,
} from './location-master.excel';

const BATCH_SIZE = 500;

type LocationMatch = {
  rowNumber: number;
  plantKey: string;
  rackKey: string;
  savedPlantCode: string | null;
  savedBarcode: string | null;
  savedRackNumber: string | null;
};

type RackAssignment = {
  masterBarcode: string;
  plantCode: string;
  plantKey: string;
};

function locationKey({ plantKey, rackKey }: LocationMatch): string {
  return JSON.stringify([plantKey, rackKey]);
}

function batch<T>(items: T[], start: number): T[] {
  return items.slice(start, start + BATCH_SIZE);
}

function addToGroup<T>(groups: Map<string, T[]>, key: string, item: T): void {
  const existing = groups.get(key);
  if (existing) existing.push(item);
  else groups.set(key, [item]);
}

function validateRowFormat(rows: LocationUploadRow[]): LocationUploadRow[] {
  const validRows: LocationUploadRow[] = [];
  for (const row of rows) {
    if (row.errors.length) continue;
    const { plantCode, masterBarcode, rackNumber, errors } = row;
    if (!plantCode) errors.push('Plant Code is required.');
    if (!/^[\x21-\x7E]+$/.test(masterBarcode)) {
      errors.push(
        'Master Barcode is required and must not contain spaces or control characters.',
      );
    }
    if (!rackNumber) errors.push('Rack Number is required.');

    if (!errors.length) validRows.push(row);
  }
  return validRows;
}

@Injectable()
export class LocationMasterService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: LocationMasterQueryDto) {
    const { page, limit } = query;
    const search = (query.search ?? '').trim().replace(/[\\%_]/g, '\\$&');
    const matches = { contains: search, mode: 'insensitive' as const };
    const where: Prisma.LocationRackWhereInput = search
      ? {
          OR: [
            { plantCode: matches },
            { masterBarcode: matches },
            { levels: { some: { rackNumber: matches } } },
          ],
        }
      : {};

    const [racks, total] = await this.prisma.$transaction(
      [
        this.prisma.locationRack.findMany({
          where,
          orderBy: { id: 'asc' },
          skip: (page - 1) * limit,
          take: limit,
          select: {
            id: true,
            plantCode: true,
            masterBarcode: true,
            createdAt: true,
            createdBy: true,
            levels: {
              orderBy: { rackNumber: 'asc' },
              select: { rackNumber: true, createdAt: true, createdBy: true },
            },
          },
        }),
        this.prisma.locationRack.count({ where }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const data = racks.map((rack) => ({
      ...rack,
      rackNumbers: rack.levels.map((level) => level.rackNumber),
    }));
    return {
      data,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async downloadWorkbook() {
    const entries = await this.prisma.location.findMany({
      orderBy: [
        { plantCode: 'asc' },
        { masterBarcode: 'asc' },
        { rackNumber: 'asc' },
      ],
    });
    return createLocationWorkbook(entries);
  }

  async deleteLevel({
    plantCode,
    rackNumber,
    masterBarcode,
  }: DeleteLocationQueryDto): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // Keep the lookup and delete atomic, including the legacy two-field request.
      await tx.$executeRaw`LOCK TABLE "Location" IN SHARE ROW EXCLUSIVE MODE`;
      const barcodeFilter = masterBarcode
        ? Prisma.sql`AND lower("masterBarcode" COLLATE "C") = lower(${masterBarcode}::text COLLATE "C")`
        : Prisma.empty;
      const matches = await tx.$queryRaw<
        Pick<LocationUploadRow, 'plantCode' | 'masterBarcode' | 'rackNumber'>[]
      >`
        SELECT "plantCode", "masterBarcode", "rackNumber"
        FROM "Location"
        WHERE lower("plantCode") = lower(${plantCode})
          AND lower("rackNumber") = lower(${rackNumber})
          ${barcodeFilter}
        LIMIT 2
      `;
      if (!matches.length)
        throw new NotFoundException('Rack level was not found.');
      if (matches.length > 1) {
        throw new ConflictException({
          code: 'LOCATION_MASTER_BARCODE_REQUIRED',
          message:
            'This rack number has multiple mappings in the plant. Send masterBarcode to select the one to delete.',
        });
      }
      await tx.location.delete({
        where: { plantCode_masterBarcode_rackNumber: matches[0] },
      });
    });
  }

  async preview(rows: LocationUploadRow[]) {
    const { preview } = await this.prisma.$transaction(
      (tx) => this.validate(tx, rows),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    return preview;
  }

  async import(rows: LocationUploadRow[], createdBy: string) {
    return this.prisma.$transaction(
      async (tx) => {
        // Wait for any other import before taking the validation snapshot.
        await tx.$executeRaw`LOCK TABLE "LocationRack", "Location" IN SHARE ROW EXCLUSIVE MODE`;

        const { preview, additions, newRacks } = await this.validate(tx, rows);
        if (!preview.canImport) {
          throw new BadRequestException({
            code: 'LOCATION_UPLOAD_INVALID',
            message: 'Correct the invalid rows before importing.',
            details: preview,
          });
        }

        for (let i = 0; i < newRacks.length; i += BATCH_SIZE) {
          await tx.locationRack.createMany({
            data: batch(newRacks, i).map((rack) => ({
              ...rack,
              createdBy,
              updatedAt: null,
            })),
          });
        }

        for (let i = 0; i < additions.length; i += BATCH_SIZE) {
          await tx.location.createMany({
            data: batch(additions, i).map((level) => ({
              ...level,
              createdBy,
              updatedAt: null,
            })),
          });
        }
        return { counts: preview.counts };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  private async validate(
    tx: Prisma.TransactionClient,
    inputRows: LocationUploadRow[],
  ) {
    const rows = inputRows.map((row) => ({ ...row, errors: [...row.errors] }));
    const validRows = validateRowFormat(rows);
    const byLocation = new Map<string, LocationUploadRow[]>();
    const byBarcode = new Map<string, LocationUploadRow[]>();
    const matchesByRow = new Map<number, LocationMatch>();

    for (let i = 0; i < validRows.length; i += BATCH_SIZE) {
      // Use the same case folding as the database indexes for both imported and stored values.
      const values = batch(validRows, i).map(
        ({ rowNumber, plantCode, rackNumber }) =>
          Prisma.sql`(${rowNumber}::int, lower(${plantCode}), lower(${rackNumber}))`,
      );
      const matches = await tx.$queryRaw<LocationMatch[]>`
        SELECT input."rowNumber", input."plantKey", input."rackKey",
          level."plantCode" AS "savedPlantCode", level."masterBarcode" AS "savedBarcode",
          level."rackNumber" AS "savedRackNumber"
        FROM (VALUES ${Prisma.join(values)}) AS input("rowNumber", "plantKey", "rackKey")
        LEFT JOIN "Location" AS level
          ON lower(level."plantCode") = input."plantKey"
          AND lower(level."rackNumber") = input."rackKey"
      `;
      for (const match of matches) matchesByRow.set(match.rowNumber, match);
    }
    for (const row of validRows) {
      addToGroup(
        byLocation,
        locationKey(matchesByRow.get(row.rowNumber)!),
        row,
      );
      addToGroup(byBarcode, row.masterBarcode.toLowerCase(), row);
    }
    for (const group of byLocation.values()) {
      if (group.length < 2) continue;
      // Keep the saved row from a downloaded workbook, even if a duplicate comes before it.
      const original = group.find((row) => {
        const match = matchesByRow.get(row.rowNumber)!;
        return (
          row.plantCode === match.savedPlantCode &&
          row.masterBarcode === match.savedBarcode &&
          row.rackNumber === match.savedRackNumber
        );
      });
      for (const row of group) {
        if (row === original) continue;
        row.errors.push(
          `Rack Number ${row.rackNumber} in plant ${row.plantCode} appears more than once in the workbook.`,
        );
      }
    }

    const barcodes = [...byBarcode.keys()];
    const savedRacks = new Map<string, RackAssignment>();
    for (let i = 0; i < barcodes.length; i += BATCH_SIZE) {
      const racks = await tx.$queryRaw<RackAssignment[]>`
        SELECT "masterBarcode", "plantCode", lower("plantCode") AS "plantKey"
        FROM "LocationRack"
        WHERE lower("masterBarcode" COLLATE "C") IN (${Prisma.join(batch(barcodes, i))})
      `;
      for (const rack of racks)
        savedRacks.set(rack.masterBarcode.toLowerCase(), rack);
    }

    const rackAssignments = new Map<
      string,
      Pick<LocationUploadRow, 'plantCode' | 'masterBarcode'>
    >();
    const newRacks: Prisma.LocationRackCreateManyInput[] = [];
    for (const [barcodeKey, group] of byBarcode) {
      const savedRack = savedRacks.get(barcodeKey);
      if (savedRack) {
        rackAssignments.set(barcodeKey, {
          plantCode: savedRack.plantCode,
          masterBarcode: savedRack.masterBarcode,
        });
        for (const row of group) {
          if (
            matchesByRow.get(row.rowNumber)!.plantKey !== savedRack.plantKey
          ) {
            row.errors.push(
              `Master Barcode ${savedRack.masterBarcode} is already assigned to plant ${savedRack.plantCode}.`,
            );
          }
        }
      } else if (
        new Set(group.map((row) => matchesByRow.get(row.rowNumber)!.plantKey))
          .size > 1
      ) {
        for (const row of group)
          row.errors.push(
            `Master Barcode ${row.masterBarcode} is used in multiple plants in this workbook.`,
          );
      } else if (group.some((row) => !row.errors.length)) {
        const { plantCode, masterBarcode } = group[0];
        const rack = { plantCode, masterBarcode };
        rackAssignments.set(barcodeKey, rack);
        newRacks.push(rack);
      }
    }

    const additions: Prisma.LocationCreateManyInput[] = [];
    const counts = { added: 0, unchanged: 0, invalid: 0, total: rows.length };
    const previewRows = rows.map((row) => {
      const barcodeKey = row.masterBarcode.toLowerCase();
      const savedBarcode = matchesByRow.get(row.rowNumber)?.savedBarcode;
      if (
        savedBarcode &&
        savedBarcode.toLowerCase() !== barcodeKey &&
        !row.errors.length
      ) {
        row.errors.push(
          `Rack Number ${row.rackNumber} in plant ${row.plantCode} is already assigned to Master Barcode ${savedBarcode}.`,
        );
      }
      if (row.errors.length) {
        counts.invalid++;
        return { ...row, status: 'INVALID' as const };
      }
      if (savedBarcode) {
        counts.unchanged++;
        return { ...row, status: 'UNCHANGED' as const };
      }

      additions.push({
        ...rackAssignments.get(barcodeKey)!,
        rackNumber: row.rackNumber,
      });
      counts.added++;
      return { ...row, status: 'NEW' as const };
    });
    return {
      preview: { canImport: counts.invalid === 0, counts, rows: previewRows },
      additions,
      newRacks,
    };
  }
}
