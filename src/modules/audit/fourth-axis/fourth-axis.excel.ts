import { BadRequestException } from '@nestjs/common';
import { Workbook } from 'exceljs';
import { cellToText, decodeUploadFileName } from '../shared/audit-excel.util';

export async function readFourthAxisWorkbook(file?: Express.Multer.File, tagColumn?: number) {
  if (!file?.buffer?.length || !file.originalname.toLowerCase().endsWith('.xlsx')) {
    throw new BadRequestException('Upload a .xlsx workbook.');
  }

  const workbook = new Workbook();
  try {
    await workbook.xlsx.load(Uint8Array.from(file.buffer).buffer);
  } catch {
    throw new BadRequestException('The uploaded file could not be read as a .xlsx workbook.');
  }
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new BadRequestException('The workbook has no worksheet.');

  const columns: { index: number; header: string }[] = [];
  sheet.getRow(1).eachCell((cell, index) => {
    const header = cell.text.trim();
    if (header) columns.push({ index, header });
  });
  if (!columns.length) throw new BadRequestException('Enter a column header in the first Excel row.');
  const selectedColumn = tagColumn ?? (columns.length === 1 ? columns[0].index : null);
  const fileName = decodeUploadFileName(file.originalname);
  if (selectedColumn === null) return { fileName, columns, selectedColumn, rows: [] };
  if (!columns.some(({ index }) => index === selectedColumn)) {
    throw new BadRequestException('Choose a Tag Number / Tag ID column from the workbook headers.');
  }

  const rows: { rowNumber: number; tagNumber: string }[] = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const cell = row.getCell(selectedColumn);
    const value = cellToText(cell.value);
    if (!value) return;
    const tagNumber = /^0+$/.test(cell.numFmt ?? '') && /^\d+$/.test(value)
      ? value.padStart(cell.numFmt.length, '0')
      : value;
    rows.push({ rowNumber, tagNumber });
  });
  if (!rows.length) throw new BadRequestException('The selected column contains no tag numbers.');
  return { fileName, columns, selectedColumn, rows };
}
