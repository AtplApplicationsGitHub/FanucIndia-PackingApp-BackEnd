import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../../../prisma.service';
import {
  RECON_ERROR,
  RECON_LINES_DEFAULT_LIMIT,
} from '../bom-completeness/bom-reconciliation.service';
import { AUDIT_STATUS, AUDIT_STATUS_LABELS, AUDIT_TIME_ZONE, AUDIT_TYPE, type AuditStatus } from '../shared/audit.constants';
import { reconDecisionLabel, reconSapActionLabel } from '../shared/reconciliation-options';
import type { QueryReconciliationLinesDto } from './dto/query-reconciliation-lines.dto';
import { locationEvidence, type LocationReview } from './location-audit-reconciliation-evidence';

const RECONCILIATION_INCLUDE = {
  bins: { orderBy: { id: 'asc' }, include: { expectedOrders: true } },
} satisfies Prisma.LocationAuditInclude;

type Audit = Prisma.LocationAuditGetPayload<{ include: typeof RECONCILIATION_INCLUDE }>;
type ReviewInput = Pick<LocationReview, 'decision' | 'sapAction' | 'remarks'>;
type Line = ReturnType<typeof locationEvidence>[number] & { id: number };
type UnknownBinRackSummary = {
  masterBarcode: string;
  extra: number;
  ambiguous: number;
  totalReads: number;
  openVariances: number;
  resolvedVariances: number;
};

const REPORT_CATEGORY_STYLES: Record<Line['issueType'], { label: string; fill: string; font: string }> = {
  VALID: { label: 'Found', fill: 'FFC6EFCE', font: 'FF006100' },
  MISSING: { label: 'Missing', fill: 'FFFFC7CE', font: 'FF9C0006' },
  EXTRA: { label: 'Extra', fill: 'FFE4DFEC', font: 'FF5B2C83' },
  DUPLICATE: { label: 'Duplicate', fill: 'FFDDEBF7', font: 'FF1F4E79' },
  AMBIGUOUS: { label: 'Ambiguous', fill: 'FFFFEB9C', font: 'FF9C5700' },
};

const reportTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: AUDIT_TIME_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

const formatReportTime = (value: Date | string | null | undefined) =>
  value ? reportTime.format(typeof value === 'string' ? new Date(value) : value).replace(',', '') : '—';

const reportFill = (argb: string): ExcelJS.Fill =>
  ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });

@Injectable()
export class LocationAuditReconciliationService {
  constructor(private readonly prisma: PrismaService) {}

  private async load(db: Prisma.TransactionClient, id: number) {
    const audit = await db.locationAudit.findUnique({
      where: { id }, include: RECONCILIATION_INCLUDE,
    });
    if (!audit) {
      throw new NotFoundException({ code: RECON_ERROR.AUDIT_NOT_FOUND, message: 'Location Audit was not found.' });
    }
    let nextId = 1;
    const byBin = new Map<number, Line[]>();
    // Rack-wide submissions keep manual read metadata on the first bin only.
    const manualBySubmission = new Map<string, Set<string>>();
    for (const bin of audit.bins) {
      const scan = bin.scanResult as { rackSubmissionCodes?: string[]; manualCodes?: string[] } | null;
      if (bin.submissionId && Array.isArray(scan?.rackSubmissionCodes) && Array.isArray(scan?.manualCodes)) {
        manualBySubmission.set(bin.submissionId, new Set(scan.manualCodes));
      }
    }
    for (const bin of audit.bins) {
      try {
        // IDs address the complete evidence list, before pagination or filtering. In-progress IDs are read-only.
        byBin.set(bin.id, locationEvidence(bin, audit.rfidTagLength, bin.submissionId ? manualBySubmission.get(bin.submissionId) : undefined).map((line) => ({ ...line, id: nextId++ })));
      } catch {
        throw new ConflictException(`Saved scan evidence is incomplete for storage bin ${bin.storageBin}.`);
      }
    }
    return { audit, byBin };
  }

  private summarize(audit: Audit, byBin: Map<number, Line[]>) {
    const unknownByRack = new Map<string, UnknownBinRackSummary>();
    const locations = audit.bins.map((bin, index) => {
      const lines: Line[] = [];
      for (const line of byBin.get(bin.id) ?? []) {
        if (!line.rackOnly) {
          lines.push(line);
          continue;
        }

        // Rack submissions store unmatched scans in one bin record, without identifying a bin.
        const key = line.masterBarcode.toUpperCase();
        let rack = unknownByRack.get(key);
        if (!rack) {
          rack = {
            masterBarcode: line.masterBarcode,
            extra: 0, ambiguous: 0, totalReads: 0, openVariances: 0, resolvedVariances: 0,
          };
          unknownByRack.set(key, rack);
        }
        if (line.issueType === 'EXTRA') rack.extra++;
        if (line.issueType === 'AMBIGUOUS') rack.ambiguous++;
        rack.totalReads++;
        if (line.status === 'OPEN') rack.openVariances++;
        if (line.status === 'RESOLVED') rack.resolvedVariances++;
      }
      const count = (type: Line['issueType']) => lines.filter((line) => line.issueType === type).length;
      const valid = count('VALID');
      const totalVariances = lines.length - valid;
      const resolvedVariances = lines.filter((line) => line.status === 'RESOLVED').length;
      return {
        sequenceNo: index + 1,
        storageBin: bin.storageBin,
        masterBarcode: bin.masterBarcode,
        uploaded: bin.uploadedAt !== null,
        uploadedAt: bin.uploadedAt,
        completedAt: bin.uploadedAt,
        expectedMaterials: bin.expectedOrders.length,
        valid,
        missing: count('MISSING'),
        unexpected: count('EXTRA'),
        duplicate: count('DUPLICATE'),
        ambiguous: count('AMBIGUOUS'),
        mismatch: 0,
        totalVariances,
        resolvedVariances,
        openVariances: totalVariances - resolvedVariances,
        scanned: lines.length - count('MISSING'),
      };
    });
    const uploaded = locations.filter((bin) => bin.uploaded);
    const sum = (key: 'expectedMaterials' | 'scanned' | 'valid' | 'totalVariances' | 'resolvedVariances') =>
      uploaded.reduce((total, bin) => total + bin[key], 0);
    const matched = sum('valid');
    const unknownBinReadsByRack = [...unknownByRack.values()]
      .sort((a, b) => a.masterBarcode.localeCompare(b.masterBarcode));
    const unknownReads = unknownBinReadsByRack.reduce((count, rack) => count + rack.totalReads, 0);
    const unknownResolved = unknownBinReadsByRack.reduce((count, rack) => count + rack.resolvedVariances, 0);
    const totalVariances = sum('totalVariances') + unknownReads;
    const resolvedVariances = sum('resolvedVariances') + unknownResolved;
    const openVariances = totalVariances - resolvedVariances;
    const canReview = audit.status === AUDIT_STATUS.RECONCILIATION_PENDING &&
      uploaded.length > 0 && uploaded.length === locations.length;
    const reviewStatus = audit.status === AUDIT_STATUS.CLOSED ? 'CLOSED'
      : !canReview ? 'AWAITING_UPLOAD'
      : openVariances === 0 ? 'ALL_REVIEWED'
      : resolvedVariances > 0 ? 'REVIEWING' : 'NOT_STARTED';
    const submittedAt = uploaded.length > 0 && uploaded.length === locations.length
      ? new Date(uploaded.reduce((latest, bin) => Math.max(latest, bin.uploadedAt!.getTime()), 0))
      : null;
    const operators = new Map(audit.bins.map((bin) => [bin.operatorId ?? bin.operatorName, bin]));

    return {
      id: audit.id, auditNo: audit.auditNo, auditName: audit.auditName,
      auditType: AUDIT_TYPE.LOCATION_AUDIT, status: audit.status, reviewStatus,
      plantCode: audit.plantCode,
      partial: audit.status === AUDIT_STATUS.IN_PROGRESS,
      canReview, canClose: canReview && openVariances === 0,
      operatorId: operators.size === 1 ? audit.bins[0].operatorId : null,
      operatorName: [...operators.values()].map((bin) => bin.operatorName).join(', '),
      fileName: audit.fileName, createdAt: audit.createdAt, submittedAt,
      totalLocations: locations.length, uploadedLocations: uploaded.length,
      auditExpectedComponents: locations.reduce((total, bin) => total + bin.expectedMaterials, 0),
      expectedComponents: sum('expectedMaterials'), scannedComponents: sum('scanned') + unknownReads,
      matchedComponents: matched,
      accuracy: matched + totalVariances > 0 ? 100 * matched / (matched + totalVariances) : null,
      qtyAccuracy: null,
      totalVariances, openVariances, resolvedVariances, locations, unknownBinReadsByRack,
      closedAt: audit.closedAt, closedByName: audit.closedByName,
    };
  }

  async detail(id: number) {
    const { audit, byBin } = await this.load(this.prisma, id);
    return { message: 'Location Audit reconciliation fetched successfully.', data: this.summarize(audit, byBin) };
  }

  async lines(id: number, query: QueryReconciliationLinesDto) {
    const { byBin } = await this.load(this.prisma, id);
    const search = query.search?.toLowerCase();
    const storageBin = query.storageBin?.toLowerCase();
    const rows = [...byBin.values()].flat().filter((line) =>
      (!storageBin || (!line.rackOnly && line.storageBin.toLowerCase() === storageBin)) &&
      (!query.status || query.status === 'ALL' || line.status === query.status) &&
      (!search || [line.rackOnly ? null : line.storageBin, line.masterBarcode, line.soNumber,
        line.ydNumber, line.scannedCode, line.rawScannedCode, line.operatorName].some((value) => value?.toLowerCase().includes(search))),
    );
    const categoryCounts = {
      ALL: rows.length, ALL_EXCEPT_VALID: 0, VALID: 0, EXCESS: 0, MISSING: 0,
      QUANTITY_MISMATCH: 0, EXTRA: 0, DUPLICATE: 0, AMBIGUOUS: 0,
    };
    for (const line of rows) {
      categoryCounts[line.issueType]++;
      if (line.issueType !== 'VALID') categoryCounts.ALL_EXCEPT_VALID++;
    }
    const category = query.category ?? 'ALL';
    const filtered = category === 'ALL' ? rows : rows.filter((line) =>
      category === 'ALL_EXCEPT_VALID' ? line.issueType !== 'VALID' : line.issueType === category,
    );
    const page = query.page ?? 1;
    const limit = query.limit ?? RECON_LINES_DEFAULT_LIMIT;
    const offset = (page - 1) * limit;
    return {
      message: 'Location Audit reconciliation lines fetched successfully.',
      categoryCounts,
      data: filtered.slice(offset, offset + limit).map(({ binId, evidenceKey, ...line }) => line),
      pagination: { page, limit, total: filtered.length, totalPages: Math.ceil(filtered.length / limit) },
    };
  }

  private async lockPending(tx: Prisma.TransactionClient, id: number) {
    // The mobile uploader and the planning delete action take this same audit row lock.
    const [locked] = await tx.$queryRaw<{ id: number }[]>`
      SELECT "id" FROM "LocationAudit" WHERE "id" = ${id} FOR UPDATE
    `;
    if (!locked) throw new NotFoundException({ code: RECON_ERROR.AUDIT_NOT_FOUND, message: 'Location Audit was not found.' });
    const snapshot = await this.load(tx, id);
    if (snapshot.audit.status !== AUDIT_STATUS.RECONCILIATION_PENDING ||
        !snapshot.audit.bins.length || snapshot.audit.bins.some((bin) => !bin.uploadedAt)) {
      throw new ConflictException({
        code: RECON_ERROR.AUDIT_NOT_PENDING,
        message: 'Location Audit must be pending reconciliation with every bin uploaded.',
      });
    }
    return snapshot;
  }

  review(id: number, varianceId: number, input: ReviewInput, userName: string) {
    return this.bulkReview(id, [varianceId], input, userName);
  }

  async bulkReview(id: number, varianceIds: number[], input: ReviewInput, userName: string) {
    const remarks = input.remarks.trim();
    if (!remarks) {
      throw new BadRequestException({ code: RECON_ERROR.REMARKS_REQUIRED, message: 'Remarks are required.' });
    }
    await this.prisma.$transaction(async (tx) => {
      const { audit, byBin } = await this.lockPending(tx, id);
      const selectedIds = new Set(varianceIds);
      const selected = [...byBin.values()].flat().filter((line) => selectedIds.has(line.id) && line.status !== null);
      if (selected.length !== varianceIds.length) {
        throw new NotFoundException({ code: RECON_ERROR.DISCREPANCY_NOT_FOUND, message: 'One or more discrepancies were not found.' });
      }
      const review: LocationReview = {
        ...input, remarks, resolvedAt: new Date().toISOString(), resolvedByName: userName,
      };
      const updates = new Map<number, Record<string, LocationReview>>();
      const bins = new Map(audit.bins.map((bin) => [bin.id, bin]));
      for (const line of selected) {
        const reviews = updates.get(line.binId) ??
          { ...(bins.get(line.binId)!.reconciliationReviews as Record<string, LocationReview>) };
        reviews[line.evidenceKey] = review;
        updates.set(line.binId, reviews);
      }
      for (const [binId, reconciliationReviews] of updates) {
        await tx.locationAuditBin.update({ where: { id: binId }, data: { reconciliationReviews } });
      }
    }, { timeout: 30000 });
    return this.detail(id);
  }

  async close(id: number, userName: string) {
    await this.prisma.$transaction(async (tx) => {
      const { byBin } = await this.lockPending(tx, id);
      if ([...byBin.values()].some((lines) => lines.some((line) => line.status === 'OPEN'))) {
        throw new ConflictException({
          code: RECON_ERROR.UNRESOLVED_REMAINING, message: 'Resolve all discrepancies before closing the audit.',
        });
      }
      await tx.locationAudit.update({
        where: { id },
        data: { status: AUDIT_STATUS.CLOSED, closedAt: new Date(), closedByName: userName },
      });
    });
    return this.detail(id);
  }

  async report(id: number) {
    const { audit, byBin } = await this.load(this.prisma, id);
    const summary = this.summarize(audit, byBin);
    if (!summary.submittedAt) {
      throw new ConflictException('Reports are available once every bin is uploaded.');
    }
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'DIMS';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('Location Audit');
    const columns = [
      ['S/No', 7], ['Storage Bin', 16], ['Master Barcode', 22],
      ['Expected SO', 31], ['Expected YD', 25], ['Scanned Code', 34],
      ['Operator', 20], ['Category', 15], ['Review Status', 16], ['Uploaded On (IST)', 23],
      ['Decision', 36], ['SAP Action', 25], ['Remarks', 40],
      ['Resolved By', 22], ['Resolved On (IST)', 23],
    ] as const;
    columns.forEach(([, width], i) => { sheet.getColumn(i + 1).width = width; });

    const thin = { style: 'thin' as const, color: { argb: 'FFBFBFBF' } };
    const border = { top: thin, bottom: thin, left: thin, right: thin };
    const labelFill = reportFill('FFF2F2F2');
    const headerFill = reportFill('FFFFD966');
    const sectionTitle = (row: number, title: string, size: number) => {
      sheet.mergeCells(row, 1, row, columns.length);
      const cell = sheet.getCell(row, 1);
      cell.value = title;
      cell.font = { bold: true, size };
      sheet.getRow(row).height = 22;
    };
    const writeRow = (rowNumber: number, values: ExcelJS.CellValue[], column = 1, header = false) => {
      const row = sheet.getRow(rowNumber);
      values.forEach((value, index) => {
        const cell = row.getCell(column + index);
        cell.value = value;
        cell.border = border;
        cell.alignment = {
          vertical: 'middle',
          horizontal: typeof value === 'number' ? 'center' : 'left',
          ...(header ? { wrapText: true } : {}),
        };
        if (header) {
          cell.font = { bold: true };
          cell.fill = headerFill;
        }
      });
      if (header) row.height = 30;
      return row;
    };

    sectionTitle(1, 'Location Audit Report', 14);
    // The earliest actual scan across all operators and bins is the audit start.
    const firstStart = audit.bins.reduce<Date | null>((earliest, bin) =>
      bin.startedAt && (!earliest || bin.startedAt < earliest) ? bin.startedAt : earliest,
    null);
    const details: [string, ExcelJS.CellValue, string, ExcelJS.CellValue][] = [
      ['Audit No', summary.auditNo, 'Audit Name', summary.auditName],
      ['Plant Code', summary.plantCode, 'Status', AUDIT_STATUS_LABELS[summary.status as AuditStatus] ?? summary.status],
      ['Operator', summary.operatorName, 'Uploaded File', summary.fileName],
      ['Created By', audit.createdByName, 'Created On (IST)', formatReportTime(summary.createdAt)],
      ['Started On (IST)', formatReportTime(firstStart), 'Submitted On (IST)', formatReportTime(summary.submittedAt)],
      ['Closed By', summary.closedByName ?? '—', 'Closed On (IST)', formatReportTime(summary.closedAt)],
      ['Expected Orders', summary.expectedComponents, 'Scanned Codes', summary.scannedComponents],
      ['Open Discrepancies', summary.openVariances, 'Resolved Discrepancies', summary.resolvedVariances],
      ['Accuracy', summary.accuracy === null ? '—' : `${Math.round(summary.accuracy)}%`, 'Report Generated (IST)', formatReportTime(workbook.created)],
    ];
    let rowNumber = 3;
    for (const [leftLabel, leftValue, rightLabel, rightValue] of details) {
      const fields = [
        { from: 1, to: 2, value: leftLabel, label: true },
        { from: 3, to: 5, value: leftValue, label: false },
        { from: 6, to: 7, value: rightLabel, label: true },
        { from: 8, to: 10, value: rightValue, label: false },
      ];
      for (const { from, to, value, label } of fields) {
        sheet.mergeCells(rowNumber, from, rowNumber, to);
        const cell = sheet.getCell(rowNumber, from);
        cell.value = value;
        cell.border = border;
        if (label) {
          cell.font = { bold: true };
          cell.fill = labelFill;
        }
      }
      rowNumber++;
    }

    sectionTitle(++rowNumber, 'Location-wise Summary', 12);
    writeRow(++rowNumber, [
      'Seq', 'Storage Bin', 'Master Barcode', 'Expected Orders', 'Found', 'Missing',
      'Extra', 'Duplicate', 'Ambiguous', 'Open', 'Resolved', 'Uploaded On (IST)',
    ], 1, true);
    for (const bin of summary.locations) {
      const row = writeRow(++rowNumber, [
        bin.sequenceNo, bin.storageBin, bin.masterBarcode, bin.expectedMaterials, bin.valid, bin.missing,
        bin.unexpected, bin.duplicate, bin.ambiguous, bin.openVariances,
        bin.resolvedVariances, formatReportTime(bin.uploadedAt),
      ]);
      row.getCell(3).numFmt = '@';
    }

    if (summary.unknownBinReadsByRack.length > 0) {
      rowNumber += 2;
      sectionTitle(rowNumber, 'Unknown Bin Reads by Master Barcode', 12);
      writeRow(++rowNumber, [
        'Master Barcode', 'Extra', 'Ambiguous', 'Total Reads', 'Open', 'Resolved',
      ], 3, true);
      for (const rack of summary.unknownBinReadsByRack) {
        const row = writeRow(++rowNumber, [
          rack.masterBarcode, rack.extra, rack.ambiguous, rack.totalReads,
          rack.openVariances, rack.resolvedVariances,
        ], 3);
        row.getCell(3).numFmt = '@';
      }
    }

    rowNumber += 2;
    sectionTitle(rowNumber, 'Scan and Reconciliation Details', 12);
    const headerRow = ++rowNumber;
    writeRow(headerRow, columns.map(([header]) => header), 1, true);
    let serial = 0;
    for (const line of [...byBin.values()].flat()) {
      const category = REPORT_CATEGORY_STYLES[line.issueType];
      const row = writeRow(++rowNumber, [
        ++serial, line.rackOnly ? 'Unknown' : line.storageBin, line.masterBarcode, line.soNumber,
        line.ydNumber, line.scannedCode, line.operatorName, category.label,
        line.status === 'OPEN' ? 'Open' : line.status === 'RESOLVED' ? 'Resolved' : '—',
        formatReportTime(line.locationCompletedAt), reconDecisionLabel(line.decision),
        line.status ? reconSapActionLabel(line.sapAction) : '', line.remarks, line.resolvedByName,
        formatReportTime(line.resolvedAt),
      ]);
      for (const index of [2, 3, 4, 5, 6]) row.getCell(index).numFmt = '@';
      for (const index of [6, 11, 12, 13]) row.getCell(index).alignment = { vertical: 'top', wrapText: true };
      const categoryCell = row.getCell(8);
      categoryCell.fill = reportFill(category.fill);
      categoryCell.font = { bold: true, color: { argb: category.font } };
    }
    // Keep the evidence header visible on small audits without freezing the screen on large ones.
    sheet.views = [{ state: 'frozen', ySplit: headerRow <= 20 ? headerRow : 1 }];
    sheet.autoFilter = {
      from: { row: headerRow, column: 1 },
      to: { row: Math.max(rowNumber, headerRow + 1), column: columns.length },
    };
    sheet.pageSetup = {
      paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0,
      printTitlesRow: `${headerRow}:${headerRow}`,
    };
    return {
      buffer: Buffer.from(await workbook.xlsx.writeBuffer()),
      fileName: `${audit.auditNo.replace(/[^A-Za-z0-9_-]/g, '_')}_Report.xlsx`,
    };
  }
}
