import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { DeleteLocationQueryDto, LocationMasterQueryDto } from './location-master.dto';
import { createLocationWorkbook, LocationUploadRow } from './location-master.excel';

const BATCH_SIZE = 500;

function locationKey({ plantCode, rackNumber }: Pick<LocationUploadRow, 'plantCode' | 'rackNumber'>): string {
  return JSON.stringify([plantCode, rackNumber.toUpperCase()]);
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
    if (!/^[A-Za-z0-9]{15}$/.test(masterBarcode)) {
      errors.push('Master Barcode must contain exactly 15 letters or digits.');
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

    const [racks, total] = await this.prisma.$transaction([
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
    ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

    const data = racks.map((rack) => ({
      ...rack,
      rackNumbers: rack.levels.map((level) => level.rackNumber),
    }));
    return { data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  async downloadWorkbook() {
    const entries = await this.prisma.location.findMany({
      orderBy: [{ plantCode: 'asc' }, { masterBarcode: 'asc' }, { rackNumber: 'asc' }],
    });
    return createLocationWorkbook(entries);
  }

  async deleteLevel({ plantCode, rackNumber, masterBarcode }: DeleteLocationQueryDto): Promise<void> {
    if (masterBarcode) {
      const { count } = await this.prisma.location.deleteMany({ where: { plantCode, masterBarcode, rackNumber } });
      if (!count) throw new NotFoundException('Rack level was not found.');
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      // The legacy two-field request may target only a single mapping.
      await tx.$executeRaw`LOCK TABLE "Location" IN SHARE ROW EXCLUSIVE MODE`;
      const matches = await tx.location.findMany({
        where: { plantCode, rackNumber },
        select: { masterBarcode: true },
        take: 2,
      });
      if (!matches.length) throw new NotFoundException('Rack level was not found.');
      if (matches.length > 1) {
        throw new ConflictException({
          code: 'LOCATION_MASTER_BARCODE_REQUIRED',
          message: 'This rack number has multiple mappings in the plant. Send masterBarcode to select the one to delete.',
        });
      }
      await tx.location.delete({
        where: { plantCode_masterBarcode_rackNumber: { plantCode, rackNumber, masterBarcode: matches[0].masterBarcode } },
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
    return this.prisma.$transaction(async (tx) => {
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
          data: batch(newRacks, i).map((rack) => ({ ...rack, createdBy, updatedAt: null })),
        });
      }

      for (let i = 0; i < additions.length; i += BATCH_SIZE) {
        await tx.location.createMany({
          data: batch(additions, i).map((level) => ({ ...level, createdBy, updatedAt: null })),
        });
      }
      return { counts: preview.counts };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  private async validate(tx: Prisma.TransactionClient, inputRows: LocationUploadRow[]) {
    const rows = inputRows.map((row) => ({ ...row, errors: [...row.errors] }));
    const validRows = validateRowFormat(rows);
    const byLocation = new Map<string, LocationUploadRow[]>();
    const byBarcode = new Map<string, LocationUploadRow[]>();

    for (const row of validRows) {
      addToGroup(byLocation, locationKey(row), row);
      addToGroup(byBarcode, row.masterBarcode, row);
    }
    for (const group of byLocation.values()) {
      if (group.length < 2) continue;
      for (const row of group) {
        row.errors.push(`Rack Number ${row.rackNumber} in plant ${row.plantCode} appears more than once in the workbook.`);
      }
    }

    const barcodes = [...byBarcode.keys()];
    const savedPlants = new Map<string, string>();
    for (let i = 0; i < barcodes.length; i += BATCH_SIZE) {
      const racks = await tx.locationRack.findMany({
        where: { masterBarcode: { in: batch(barcodes, i) } },
        select: { masterBarcode: true, plantCode: true },
      });
      for (const rack of racks) savedPlants.set(rack.masterBarcode, rack.plantCode);
    }

    const newRacks: Prisma.LocationRackCreateManyInput[] = [];
    for (const [masterBarcode, group] of byBarcode) {
      const plant = savedPlants.get(masterBarcode);
      if (plant !== undefined) {
        for (const row of group) {
          if (row.plantCode !== plant) {
            row.errors.push(`Master Barcode ${masterBarcode} is already assigned to plant ${plant}.`);
          }
        }
      } else if (new Set(group.map((row) => row.plantCode)).size > 1) {
        for (const row of group) row.errors.push(`Master Barcode ${masterBarcode} is used in multiple plants in this workbook.`);
      } else if (group.some((row) => !row.errors.length)) {
        newRacks.push({ masterBarcode, plantCode: group[0].plantCode });
      }
    }

    const candidates = validRows.filter((row) => !row.errors.length)
      .map(({ plantCode, rackNumber }) => ({
        plantCode,
        rackNumber: { in: [rackNumber], mode: 'insensitive' as const },
      }));
    const savedBarcodes = new Map<string, string>();
    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
      const levels = await tx.location.findMany({
        where: { OR: batch(candidates, i) },
        select: { plantCode: true, masterBarcode: true, rackNumber: true },
      });
      for (const level of levels) savedBarcodes.set(locationKey(level), level.masterBarcode);
    }

    const additions: Prisma.LocationCreateManyInput[] = [];
    const counts = { added: 0, unchanged: 0, invalid: 0, total: rows.length };
    const previewRows = rows.map((row) => {
      const savedBarcode = savedBarcodes.get(locationKey(row));
      if (savedBarcode && savedBarcode !== row.masterBarcode && !row.errors.length) {
        row.errors.push(`Rack Number ${row.rackNumber} in plant ${row.plantCode} is already assigned to Master Barcode ${savedBarcode}.`);
      }
      if (row.errors.length) {
        counts.invalid++;
        return { ...row, status: 'INVALID' as const };
      }
      if (savedBarcode) {
        counts.unchanged++;
        return { ...row, status: 'UNCHANGED' as const };
      }

      const { plantCode, masterBarcode, rackNumber } = row;
      additions.push({ plantCode, masterBarcode, rackNumber });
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
