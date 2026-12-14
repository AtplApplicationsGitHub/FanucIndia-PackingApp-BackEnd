import { BadRequestException } from '@nestjs/common';
import { Workbook } from 'exceljs';
import { cellToText } from '../shared/audit-excel.util';

export const RFID_HEADER_KEYS = {
  displayText: 'RFID_TAG_PRINT_COLUMN_1',
  tagNumber: 'RFID_TAG_PRINT_COLUMN_2',
} as const;

export const RFID_DEFAULT_HEADERS = { displayText: 'Text', tagNumber: 'Tag' };

export async function readRfidWorkbook(buffer: Buffer) {
  const workbook = new Workbook();
  try {
    await workbook.xlsx.load(Uint8Array.from(buffer).buffer);
  } catch {
    throw new BadRequestException('The uploaded file could not be read as an .xlsx workbook.');
  }

  const [sheet] = workbook.worksheets;
  if (workbook.worksheets.length !== 1) {
    throw new BadRequestException('The workbook must contain exactly one worksheet.');
  }

  const headers = [sheet.getCell(1, 1).text.trim(), sheet.getCell(1, 2).text.trim()];
  if (headers.some((header) => !header)) {
    throw new BadRequestException('Enter two column headers in the first row.');
  }

  const rows: { rowNumber: number; values: [string, string] }[] = [];
  sheet.eachRow((row, rowNumber) => {
    row.eachCell((cell, column) => {
      if (column > 2 && cell.text.trim()) {
        throw new BadRequestException('The workbook must contain only two columns.');
      }
    });
    if (rowNumber === 1) return;

    const read = (column: number) => {
      const cell = row.getCell(column);
      const value = cell.value;
      const numericValue = typeof value === 'number'
        ? value
        : value && typeof value === 'object' && 'result' in value ? value.result : null;
      const zeros = /^0+$/.test(cell.numFmt ?? '') && typeof numericValue === 'number'
        && Number.isSafeInteger(numericValue) && numericValue >= 0;
      return zeros
        ? String(numericValue).padStart(cell.numFmt.length, '0')
        : cellToText(value).trim();
    };
    const values: [string, string] = [read(1), read(2)];
    if (values.some(Boolean)) rows.push({ rowNumber, values });
  });

  if (!rows.length) throw new BadRequestException('The workbook contains no tag rows.');
  return { columns: headers.map((header, index) => ({ index: index + 1, header })), rows };
}
