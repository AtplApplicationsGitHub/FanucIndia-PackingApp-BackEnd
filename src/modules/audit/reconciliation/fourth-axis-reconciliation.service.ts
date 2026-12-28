import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../../../prisma.service';
import { AUDIT_STATUS, AUDIT_STATUS_LABELS, AUDIT_TIME_ZONE, AUDIT_TYPE, type AuditStatus } from '../shared/audit.constants';
import { reconDecisionLabel, reconSapActionLabel } from '../shared/reconciliation-options';
import { RECON_ERROR, RECON_LINES_DEFAULT_LIMIT } from '../bom-completeness/bom-reconciliation.service';
import type { QueryReconciliationLinesDto } from './dto/query-reconciliation-lines.dto';
import { displayRfidCode } from '../shared/rfid-display-code';
import { softDeleteLockedRfidRows } from '../rfid-tag-print/rfid-tag-print-delete';
import { FOURTH_AXIS_TAG_ID_LENGTH, classifyFourthAxisCatalogReads, type FourthAxisScanResult } from '../fourth-axis/fourth-axis-scan';

const include = { lines: { orderBy: { rowNumber: 'asc' } } } satisfies Prisma.FourthAxisAuditInclude;
type Audit = Prisma.FourthAxisAuditGetPayload<{ include: typeof include }>;
type ReviewInput = { decision: string; sapAction: string; remarks: string };
type Review = ReviewInput & { resolvedAt: string; resolvedByName: string };
type ScanResult = FourthAxisScanResult;
type Issue = 'VALID' | 'MISSING' | 'UNKNOWN';
type Evidence = {
  key: string; expectedLineId: number | null; rowNumber: number | null;
  tagNumber: string; tagId: string | null; catalogTagNumber: string | null; classification: string | null; scannedCodes: string[];
  rawScannedCodes: string[];
  issueType: Issue | null;
};

function invalidEvidence(): never {
  throw new ConflictException('Saved 4th Axis scan evidence is incomplete or inconsistent.');
}

// Use the original submission, not current master data or a new scan matching pass.
function evidence(audit: Audit): Evidence[] {
  const submitted = audit.uploadedAt !== null;
  const matches = new Map<number, string[]>();
  const unknown: { code: string; catalogTagNumber: string | null }[] = [];
  if (submitted) {
    const result = audit.scanResult as ScanResult | null;
    if (!result || !Array.isArray(result.codes) || !Array.isArray(result.reads) ||
        !Array.isArray(result.missingLineIds)) invalidEvidence();
    const expected = new Set(audit.lines.map(({ id }) => id));
    const codes = new Set(result.codes);
    const seen = new Set<string>();
    const scoped = result.catalogReads !== undefined;
    if (scoped) {
      // Validate saved scope and matches against the immutable release snapshot.
      // Compare values, not JSON object key order (PostgreSQL JSONB reorders keys).
      try {
        const rebuilt = classifyFourthAxisCatalogReads(audit.lines, result.catalogReads!, audit.rfidTagLength);
        const readKey = (read: ScanResult['reads'][number]) => [read.catalogTagNumber, read.code, read.status, read.matchedLineIds];
        if (JSON.stringify(rebuilt.codes) !== JSON.stringify(result.codes) ||
            JSON.stringify(rebuilt.reads.map(readKey)) !== JSON.stringify(result.reads.map(readKey)) ||
            JSON.stringify(rebuilt.missingLineIds) !== JSON.stringify(result.missingLineIds)) invalidEvidence();
      } catch { invalidEvidence(); }
    }
    if (codes.size !== result.codes.length || (!scoped && result.reads.length !== codes.size)) invalidEvidence();
    for (const read of result.reads) {
      if (!read || typeof read.code !== 'string' || !read.code || !codes.has(read.code) ||
          !Array.isArray(read.matchedLineIds)) invalidEvidence();
      const readKey = scoped ? JSON.stringify([read.catalogTagNumber, read.code]) : read.code;
      if (seen.has(readKey)) invalidEvidence();
      seen.add(readKey);
      if (read.status === 'UNKNOWN' && read.matchedLineIds.length === 0) {
        unknown.push({ code: read.code, catalogTagNumber: scoped ? read.catalogTagNumber! : null });
      } else if (read.status === 'FOUND' && read.matchedLineIds.length > 0) {
        const ids = new Set(read.matchedLineIds);
        if (ids.size !== read.matchedLineIds.length) invalidEvidence();
        for (const id of ids) {
          if (!expected.has(id)) invalidEvidence();
          const list = matches.get(id) ?? [];
          list.push(read.code);
          matches.set(id, list);
        }
      } else invalidEvidence();
    }
    const missing = new Set(result.missingLineIds);
    if (missing.size !== result.missingLineIds.length ||
        missing.size + matches.size !== expected.size ||
        [...missing].some((id) => !expected.has(id) || matches.has(id))) invalidEvidence();
  } else if (audit.status === AUDIT_STATUS.RECONCILIATION_PENDING || audit.status === AUDIT_STATUS.CLOSED) {
    invalidEvidence();
  }

  const numericIds = audit.lines.some((line) => line.tagId != null);
  const length = numericIds ? FOURTH_AXIS_TAG_ID_LENGTH : audit.rfidTagLength;
  const rows: Evidence[] = audit.lines.map((line) => ({
    key: `line:${line.id}`, expectedLineId: line.id, rowNumber: line.rowNumber,
    tagNumber: line.tagNumber, tagId: line.tagId ?? null, catalogTagNumber: null, classification: line.classification?.trim() || null,
    rawScannedCodes: matches.get(line.id) ?? [],
    scannedCodes: (matches.get(line.id) ?? []).map((code) =>
      // Numeric IDs are exact identities, not padded original Tag Numbers.
      numericIds ? code : displayRfidCode(code, length, [line.tagNumber]),
    ),
    issueType: !submitted ? null : matches.has(line.id) ? 'VALID' : 'MISSING',
  }));
  const classificationByCatalog = new Map(audit.lines.map((line) => [line.tagNumber, line.classification?.trim() || null]));
  for (const { code, catalogTagNumber } of unknown) {
    const displayed = catalogTagNumber !== null ? code : displayRfidCode(code, length);
    rows.push({
      key: catalogTagNumber === null ? `read:${code}` : `catalog-read:${JSON.stringify([catalogTagNumber, code])}`,
      expectedLineId: null, rowNumber: null,
      tagNumber: catalogTagNumber ?? displayed, tagId: null, catalogTagNumber, classification: catalogTagNumber === null ? null : classificationByCatalog.get(catalogTagNumber) ?? null, scannedCodes: [displayed], rawScannedCodes: [code], issueType: 'UNKNOWN',
    });
  }
  return rows;
}

function linesFor(audit: Audit) {
  const reviews = audit.reconciliationReviews as Record<string, Review>;
  return evidence(audit).map((line, index) => {
    const discrepancy = line.issueType === 'MISSING' || line.issueType === 'UNKNOWN';
    const review = discrepancy ? reviews[line.key] : undefined;
    return {
      ...line, id: index + 1, operatorName: audit.operatorName,
      pending: line.issueType === null, scannedCode: line.scannedCodes[0] ?? null,
      expectedQty: line.expectedLineId === null ? 0 : 1,
      scannedQty: line.issueType === null ? null : line.issueType === 'MISSING' ? 0 : 1,
      status: discrepancy ? (review ? 'RESOLVED' : 'OPEN') : null,
      decision: review?.decision ?? null, sapAction: review?.sapAction ?? null,
      remarks: review?.remarks ?? null, resolvedAt: review?.resolvedAt ?? null,
      resolvedByName: review?.resolvedByName ?? null,
    };
  });
}

type Line = ReturnType<typeof linesFor>[number];
// Use only exact EPC identities from the immutable audit snapshot. Legacy
// audits without a recorded Tag ID cannot safely identify a physical print row.
function missingTagIds(lines: Line[]): string[] {
  const matched = new Set(lines.filter((line) => line.issueType === 'VALID').map((line) => line.tagId));
  return [...new Set(lines.flatMap((line) =>
    line.issueType === 'MISSING' && line.tagId && /^[0-9]{24}$/.test(line.tagId) && !matched.has(line.tagId)
      ? [line.tagId] : [],
  ))].sort();
}

type ClassificationSummary = {
  classification: string | null; expected: number; found: number; missing: number | null;
  pending: number; openVariances: number; resolvedVariances: number;
};

const REPORT_CATEGORY_STYLES: Record<Issue, { label: string; fill: string; font: string }> = {
  VALID: { label: 'Found', fill: 'FFC6EFCE', font: 'FF006100' },
  MISSING: { label: 'Missing', fill: 'FFFFC7CE', font: 'FF9C0006' },
  UNKNOWN: { label: 'Unknown', fill: 'FFE4DFEC', font: 'FF5B2C83' },
};

const reportTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: AUDIT_TIME_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

const formatReportTime = (value: Date | string | null | undefined) =>
  value ? reportTime.format(typeof value === 'string' ? new Date(value) : value).replace(',', '') : '-';

const reportFill = (argb: string): ExcelJS.Fill =>
  ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });

@Injectable()
export class FourthAxisReconciliationService {
  constructor(private readonly prisma: PrismaService) {}

  private async load(db: Prisma.TransactionClient, id: number) {
    const audit = await db.fourthAxisAudit.findUnique({ where: { id }, include });
    if (!audit) throw new NotFoundException({
      code: RECON_ERROR.AUDIT_NOT_FOUND, message: '4th Axis Audit was not found.',
    });
    return { audit, lines: linesFor(audit) };
  }

  private summarize(audit: Audit, lines: Line[]) {
    const classifications = new Map<string | null, ClassificationSummary>();
    let found = 0, missing = 0, unknown = 0, pending = 0, open = 0, resolved = 0;
    const submitted = audit.uploadedAt !== null;
    for (const line of lines) {
      if (line.issueType === 'VALID') found++;
      if (line.issueType === 'MISSING') missing++;
      if (line.issueType === 'UNKNOWN') unknown++;
      if (line.pending) pending++;
      if (line.status === 'OPEN') open++;
      if (line.status === 'RESOLVED') resolved++;
      if (line.expectedLineId === null && line.catalogTagNumber === null) continue;
      let group = classifications.get(line.classification);
      if (!group) {
        group = { classification: line.classification, expected: 0, found: 0,
          missing: submitted ? 0 : null, pending: 0, openVariances: 0, resolvedVariances: 0 };
        classifications.set(line.classification, group);
      }
      if (line.expectedLineId !== null) group.expected++;
      if (line.issueType === 'VALID') group.found++;
      if (line.issueType === 'MISSING') group.missing = (group.missing ?? 0) + 1;
      if (line.pending) group.pending++;
      if (line.status === 'OPEN') group.openVariances++;
      if (line.status === 'RESOLVED') group.resolvedVariances++;
    }
    const classificationSummary = [...classifications.values()].sort((a, b) =>
      a.classification === null ? 1 : b.classification === null ? -1 : a.classification.localeCompare(b.classification));
    const canReview = submitted && audit.status === AUDIT_STATUS.RECONCILIATION_PENDING;
    const expected = audit.lines.length;
    return {
      id: audit.id, auditNo: audit.auditNo, auditName: audit.auditName, auditType: AUDIT_TYPE.FREE_STOCK,
      status: audit.status, partial: audit.status === AUDIT_STATUS.IN_PROGRESS,
      reviewStatus: audit.status === AUDIT_STATUS.CLOSED ? 'CLOSED' : !canReview ? 'AWAITING_UPLOAD'
        : open === 0 ? 'ALL_REVIEWED' : resolved > 0 ? 'REVIEWING' : 'NOT_STARTED',
      canReview, canClose: canReview && open === 0,
      operatorId: audit.operatorId, operatorName: audit.operatorName, fileName: audit.fileName,
      createdAt: audit.createdAt, createdByName: audit.createdByName,
      downloadedAt: audit.downloadedAt, startedAt: audit.startedAt, submittedAt: audit.uploadedAt,
      closedAt: audit.closedAt, closedByName: audit.closedByName,
      catalogWise: submitted && (audit.scanResult as ScanResult).catalogReads !== undefined,
      expectedTagCount: expected, foundTagCount: found, missingTagCount: submitted ? missing : null,
      unknownTagCount: unknown, pendingTagCount: pending, scannedTagCount: found + unknown,
      distinctReadCount: submitted ? (audit.scanResult as ScanResult).codes.length : 0,
      auditExpectedComponents: expected, expectedComponents: submitted ? expected : 0,
      scannedComponents: found + unknown, matchedComponents: found,
      accuracy: submitted && expected + unknown > 0 ? 100 * found / (expected + unknown) : null,
      totalVariances: open + resolved, openVariances: open, resolvedVariances: resolved,
      classifications: classificationSummary.flatMap((group) => group.classification === null ? [] : [group.classification]),
      hasEmptyClassification: classifications.has(null), classificationSummary,
    };
  }

  async detail(id: number) {
    const { audit, lines } = await this.load(this.prisma, id);
    const summary = this.summarize(audit, lines);
    const ids = summary.canReview ? missingTagIds(lines) : [];
    let deletableMissingTagCount = 0;
    if (ids.length) {
      // One JSON parameter avoids PostgreSQL's bind-variable limit on large audits.
      const [row] = await this.prisma.$queryRaw<{ count: number }[]>`
        SELECT COUNT(*)::int AS count FROM "RfidTagPrintRow"
        WHERE "deletedAt" IS NULL
          AND "tagId" IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
      `;
      deletableMissingTagCount = row?.count ?? 0;
    }
    return {
      message: '4th Axis Audit reconciliation fetched successfully.',
      data: { ...summary, deletableMissingTagCount },
    };
  }

  async lines(id: number, query: QueryReconciliationLinesDto) {
    if (query.classification && query.emptyClassification) {
      throw new BadRequestException('Select a classification or Empty, not both.');
    }
    if (query.storageBin || (query.category && !['ALL', 'ALL_EXCEPT_VALID', 'VALID', 'MISSING', 'UNKNOWN'].includes(query.category))) {
      throw new BadRequestException('This filter does not apply to 4th Axis Audit.');
    }
    const snapshot = await this.load(this.prisma, id);
    const search = query.search?.toLowerCase();
    const rows = snapshot.lines.filter((line) =>
      (!query.classification || line.classification === query.classification) &&
      (!query.emptyClassification || ((line.expectedLineId !== null || line.catalogTagNumber !== null) && line.classification === null)) &&
      (!query.status || query.status === 'ALL' || line.status === query.status) &&
      (!search || [line.tagNumber, line.tagId, line.classification, ...line.scannedCodes, ...line.rawScannedCodes].some((value) => value?.toLowerCase().includes(search))),
    );
    const categoryCounts = { ALL: rows.length, ALL_EXCEPT_VALID: 0, VALID: 0, MISSING: 0, UNKNOWN: 0 };
    for (const line of rows) {
      if (line.issueType) categoryCounts[line.issueType]++;
      if (line.status !== null) categoryCounts.ALL_EXCEPT_VALID++;
    }
    const category = query.category ?? 'ALL';
    const filtered = category === 'ALL' ? rows : rows.filter((line) =>
      category === 'ALL_EXCEPT_VALID' ? line.status !== null : line.issueType === category);
    const page = query.page ?? 1;
    const limit = query.limit ?? RECON_LINES_DEFAULT_LIMIT;
    const offset = (page - 1) * limit;
    return {
      message: '4th Axis Audit reconciliation lines fetched successfully.', categoryCounts,
      data: filtered.slice(offset, offset + limit).map(({ key, ...line }) => line),
      pagination: { page, limit, total: filtered.length, totalPages: Math.ceil(filtered.length / limit) },
    };
  }

  private async lockPending(tx: Prisma.TransactionClient, id: number) {
    // Serialize reconciliation with submissions and other reviews of this audit.
    const [locked] = await tx.$queryRaw<{ id: number }[]>`
      SELECT "id" FROM "FourthAxisAudit" WHERE "id" = ${id} FOR UPDATE
    `;
    if (!locked) throw new NotFoundException({ code: RECON_ERROR.AUDIT_NOT_FOUND, message: '4th Axis Audit was not found.' });
    const snapshot = await this.load(tx, id);
    if (snapshot.audit.status !== AUDIT_STATUS.RECONCILIATION_PENDING || !snapshot.audit.uploadedAt) {
      throw new ConflictException({ code: RECON_ERROR.AUDIT_NOT_PENDING, message: '4th Axis Audit must be pending reconciliation.' });
    }
    return snapshot;
  }

  async deleteMissingTags(id: number, userName: string) {
    const result = await this.prisma.$transaction(async (tx) => {
      const { lines } = await this.lockPending(tx, id);
      const ids = missingTagIds(lines);
      if (!ids.length) return { deletedCount: 0 };

      // The audit lock serializes deletion with review/close. Lock print rows
      // in the same order as manual deletion and print job creation.
      // Already deleted rows are intentionally ignored, so retries are safe.
      const rows = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM "RfidTagPrintRow"
        WHERE "deletedAt" IS NULL
          AND "tagId" IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
        ORDER BY id FOR UPDATE
      `;
      return softDeleteLockedRfidRows(tx, rows.map(({ id }) => id), userName);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 60000 });
    return {
      message: result.deletedCount ? 'Missing RFID tags deleted successfully.' : 'No active missing RFID tags to delete.',
      data: result,
    };
  }

  review(id: number, varianceId: number, input: ReviewInput, userName: string) {
    return this.bulkReview(id, [varianceId], input, userName);
  }

  async bulkReview(id: number, varianceIds: number[], input: ReviewInput, userName: string) {
    const remarks = input.remarks.trim();
    if (!remarks) throw new BadRequestException({ code: RECON_ERROR.REMARKS_REQUIRED, message: 'Remarks are required.' });
    await this.prisma.$transaction(async (tx) => {
      const { audit, lines } = await this.lockPending(tx, id);
      const ids = new Set(varianceIds);
      const selected = lines.filter((line) => ids.has(line.id) && line.status !== null);
      if (selected.length !== varianceIds.length) throw new NotFoundException({
        code: RECON_ERROR.DISCREPANCY_NOT_FOUND, message: 'One or more discrepancies were not found.',
      });
      const review: Review = { ...input, remarks, resolvedAt: new Date().toISOString(), resolvedByName: userName };
      const reconciliationReviews = { ...(audit.reconciliationReviews as Record<string, Review>) };
      for (const line of selected) reconciliationReviews[line.key] = review;
      await tx.fourthAxisAudit.update({ where: { id }, data: { reconciliationReviews } });
    }, { timeout: 30000 });
    return this.detail(id);
  }

  async close(id: number, userName: string) {
    await this.prisma.$transaction(async (tx) => {
      const { lines } = await this.lockPending(tx, id);
      if (lines.some((line) => line.status === 'OPEN')) throw new ConflictException({
        code: RECON_ERROR.UNRESOLVED_REMAINING, message: 'Resolve all discrepancies before closing the audit.',
      });
      await tx.fourthAxisAudit.update({ where: { id }, data: {
        status: AUDIT_STATUS.CLOSED, closedAt: new Date(), closedByName: userName,
      } });
    }, { timeout: 30000 });
    return this.detail(id);
  }

  async report(id: number) {
    const { audit, lines } = await this.load(this.prisma, id);
    const summary = this.summarize(audit, lines);
    if (!summary.submittedAt) {
      throw new ConflictException('Reports are available once the audit is submitted for reconciliation.');
    }

    // Match the single-sheet Location Audit report layout and use the same saved evidence
    // as the reconciliation table, without applying table filters or pagination.
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'DIMS';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('4th Axis Audit');
    const columns = [
      ['S/No', 8], [summary.catalogWise ? 'Cat.No.' : 'Tag Number', 30], ['Classification', 22], ['Scanned Code(s)', 38],
      ['Operator', 22], ['Category', 15], ['Review Status', 18], ['Submitted On (IST)', 23],
      ['Decision', 36], ['SAP Action', 25], ['Remarks', 40],
      ['Resolved By', 22], ['Resolved On (IST)', 23], ['Expected Tag ID', 28],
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
    const writeRow = (rowNumber: number, values: ExcelJS.CellValue[], header = false) => {
      const row = sheet.getRow(rowNumber);
      let maxLines = 1;
      values.forEach((value, index) => {
        const cell = row.getCell(index + 1);
        cell.value = value;
        cell.border = border;
        cell.alignment = {
          vertical: 'middle', horizontal: typeof value === 'number' ? 'center' : 'left', wrapText: true,
        };
        if (typeof value === 'string') {
          const width = Math.max(1, (sheet.getColumn(index + 1).width ?? 10) - 3);
          const lineCount = value.split('\n').reduce((total, part) =>
            total + Math.max(1, Math.ceil(part.length / width)), 0);
          maxLines = Math.max(maxLines, lineCount);
        }
        if (header) {
          cell.font = { bold: true };
          cell.fill = headerFill;
        }
      });
      row.height = Math.min(409, Math.max(header ? 30 : 20, maxLines * 16));
      return row;
    };

    sectionTitle(1, '4th Axis Audit Report', 14);
    const details: [string, ExcelJS.CellValue, string, ExcelJS.CellValue][] = [
      ['Audit No', summary.auditNo, 'Audit Name', summary.auditName],
      ['Operator', summary.operatorName, 'Status', AUDIT_STATUS_LABELS[summary.status as AuditStatus] ?? summary.status],
      ['Created By', summary.createdByName, 'Uploaded File', summary.fileName],
      ['Created On (IST)', formatReportTime(summary.createdAt), 'Started On (IST)', formatReportTime(summary.startedAt)],
      ['Submitted On (IST)', formatReportTime(summary.submittedAt), 'Report Generated (IST)', formatReportTime(workbook.created)],
      ['Closed By', summary.closedByName ?? '-', 'Closed On (IST)', formatReportTime(summary.closedAt)],
      ['Expected Tags', summary.expectedTagCount, 'Scanned Tags', summary.scannedTagCount],
      [summary.catalogWise ? 'Matched' : 'Found', summary.foundTagCount, 'Missing', summary.missingTagCount],
      [summary.catalogWise ? 'Mismatch' : 'Unknown', summary.unknownTagCount, 'Distinct RFID Reads', summary.distinctReadCount],
      ['Open Discrepancies', summary.openVariances, 'Resolved Discrepancies', summary.resolvedVariances],
      ['Accuracy', summary.accuracy === null ? '-' : `${Math.round(summary.accuracy * 100) / 100}%`, 'Total Discrepancies', summary.totalVariances],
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
        cell.alignment = { vertical: 'middle', wrapText: true };
        cell.border = border;
        if (label) {
          cell.font = { bold: true };
          cell.fill = labelFill;
        }
      }
      const longest = Math.max(String(leftValue ?? '').length, String(rightValue ?? '').length);
      sheet.getRow(rowNumber).height = Math.min(409, Math.max(22, Math.ceil(longest / 65) * 16));
      rowNumber++;
    }

    sectionTitle(++rowNumber, 'Classification-wise Summary (Expected Tags)', 12);
    writeRow(++rowNumber, [
      'Seq', 'Classification', 'Expected', 'Found', 'Missing', 'Open', 'Resolved',
    ], true);
    for (const [index, group] of summary.classificationSummary.entries()) {
      writeRow(++rowNumber, [
        index + 1, group.classification ?? 'Empty', group.expected, group.found,
        group.missing, group.openVariances, group.resolvedVariances,
      ]);
    }

    rowNumber += 2;
    sectionTitle(rowNumber, 'Scan and Reconciliation Details', 12);
    const headerRow = ++rowNumber;
    writeRow(headerRow, columns.map(([header]) => header), true);
    for (const line of lines) {
      const category = REPORT_CATEGORY_STYLES[line.issueType!];
      const row = writeRow(++rowNumber, [
        line.id, line.tagNumber,
        line.expectedLineId === null && line.catalogTagNumber === null ? '-' : line.classification ?? 'Empty',
        line.scannedCodes.join('\n'), line.operatorName, line.catalogTagNumber !== null ? 'Mismatch' : summary.catalogWise && line.issueType === 'VALID' ? 'Matched' : category.label,
        line.status === 'OPEN' ? 'Open' : line.status === 'RESOLVED' ? 'Resolved' : '-',
        formatReportTime(summary.submittedAt), reconDecisionLabel(line.decision),
        line.status ? reconSapActionLabel(line.sapAction) : '', line.remarks,
        line.resolvedByName, formatReportTime(line.resolvedAt), line.tagId ?? '-',
      ]);
      for (const index of [2, 3, 4, 14]) row.getCell(index).numFmt = '@';
      const categoryCell = row.getCell(6);
      categoryCell.fill = reportFill(category.fill);
      categoryCell.font = { bold: true, color: { argb: category.font } };
    }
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
