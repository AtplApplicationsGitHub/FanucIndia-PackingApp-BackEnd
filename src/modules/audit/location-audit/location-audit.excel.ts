import { BadRequestException } from '@nestjs/common';
import { Workbook } from 'exceljs';
import { cellToText, decodeUploadFileName, normaliseHeader } from '../shared/audit-excel.util';

const HEADERS = ['SO No', 'Bin Location', 'YD Number', 'Operator ID'] as const;
const REQUIRED_HEADERS = HEADERS.slice(0, 3);

export interface LocationAuditUploadRow {
  rowNumber: number;
  storageBin: string;
  soNo: string;
  ydNumber: string | null;
  operatorId: number | null;
  errors: string[];
}

export function isOperatorId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

export async function readLocationAuditUpload(file?: Express.Multer.File) {
  if (!file?.buffer?.length) {
    throw new BadRequestException('Upload a Location Audit workbook in the file field.');
  }
  if (!/\.xlsx$/i.test(file.originalname)) {
    throw new BadRequestException('Only .xlsx workbooks are supported.');
  }
  const fileName = decodeUploadFileName(file.originalname);
  if (fileName.includes('\0')) throw new BadRequestException('Invalid workbook filename.');

  const workbook = new Workbook();
  try {
    await workbook.xlsx.load(Uint8Array.from(file.buffer).buffer);
  } catch {
    throw new BadRequestException('The uploaded file could not be read as an .xlsx workbook.');
  }
  const sheet = workbook.getWorksheet('Location Audit') ?? workbook.worksheets[0];
  if (!sheet) throw new BadRequestException('The workbook must contain a worksheet.');

  const headerByKey = new Map(HEADERS.map((header) => [normaliseHeader(header), header]));
  const columns = new Map<(typeof HEADERS)[number], number>();
  sheet.getRow(1).eachCell((cell, column) => {
    const header = headerByKey.get(normaliseHeader(cell.text));
    if (!header) return;
    if (columns.has(header)) throw new BadRequestException(`Duplicate Excel header: ${header}.`);
    columns.set(header, column);
  });
  const missing = REQUIRED_HEADERS.filter((header) => !columns.has(header));
  if (missing.length) throw new BadRequestException(`Missing Excel columns: ${missing.join(', ')}.`);

  const rows: LocationAuditUploadRow[] = [];
  const firstRows = new Map<string, number>();
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const errors: string[] = [];
    const read = (header: (typeof HEADERS)[number]) => {
      const column = columns.get(header);
      if (column === undefined) return '';
      const value = row.getCell(column).value;
      if (value == null) return '';
      if (typeof value !== 'string' &&
          !(typeof value === 'number' && Number.isSafeInteger(value)) &&
          !(typeof value === 'object' && 'richText' in value)) {
        errors.push(`${header} must contain text or a whole number.`);
        return '';
      }
      const text = cellToText(value);
      if (text.length > 255 || /[\x00-\x1F\x7F]/.test(text)) {
        errors.push(`${header} contains invalid characters or exceeds 255 characters.`);
        return '';
      }
      return text;
    };

    const soNo = read('SO No');
    const storageBin = read('Bin Location');
    const ydNumber = read('YD Number') || null;
    const operatorValue = read('Operator ID');
    if (!soNo && !storageBin && !ydNumber && !operatorValue && !errors.length) return;
    if (!soNo) errors.push('SO No is required.');
    if (!storageBin) errors.push('Bin Location is required.');
    const operatorId = /^\d+$/.test(operatorValue) ? Number(operatorValue) : null;
    if (operatorValue && !isOperatorId(operatorId)) errors.push('Operator ID must be a valid positive integer.');
    if (soNo && storageBin) {
      const key = JSON.stringify([storageBin.toUpperCase(), soNo.toUpperCase(), ydNumber?.toUpperCase()]);
      const firstRow = firstRows.get(key);
      if (firstRow !== undefined) errors.push(`Duplicate of Excel row ${firstRow} (bin, SO and YD).`);
      else firstRows.set(key, rowNumber);
    }
    rows.push({ rowNumber, storageBin, soNo, ydNumber, operatorId: isOperatorId(operatorId) ? operatorId : null, errors });
  });
  if (!rows.length) throw new BadRequestException('The workbook contains no audit rows.');
  return { fileName, rows };
}
