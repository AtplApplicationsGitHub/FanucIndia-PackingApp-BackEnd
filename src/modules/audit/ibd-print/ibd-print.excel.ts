import { BadRequestException, InternalServerErrorException } from '@nestjs/common';
import { CellValue, Workbook } from 'exceljs';
import { Prisma } from '@prisma/client';
import { cellToText } from '../shared/audit-excel.util';

export const IBD_PRINT_HEADER_KEYS = {
  inboundDelivery: 'IBD_PRINT_COLUMN_INBOUND_DELIVERY',
  materialNumber: 'IBD_PRINT_COLUMN_MATERIAL_NUMBER',
  materialDescription: 'IBD_PRINT_COLUMN_MATERIAL_DESCRIPTION',
  customerName: 'IBD_PRINT_COLUMN_CUSTOMER_NAME',
  customerM: 'IBD_PRINT_COLUMN_CUSTOMER_M',
  filPurchase: 'IBD_PRINT_COLUMN_FIL_PURCHASE',
  fjOaNumber: 'IBD_PRINT_COLUMN_FJ_OA_NUMBER',
  fjInvoice: 'IBD_PRINT_COLUMN_FJ_INVOICE',
  invoiceDate: 'IBD_PRINT_COLUMN_INVOICE_DATE',
  caseNumber: 'IBD_PRINT_COLUMN_CASE_NUMBER',
  filSoNumber: 'IBD_PRINT_COLUMN_FIL_SO_NUMBER',
  weightKg: 'IBD_PRINT_COLUMN_WEIGHT_KG',
  filPoDate: 'IBD_PRINT_COLUMN_FIL_PO_DATE',
  refill: 'IBD_PRINT_COLUMN_REFILL',
} as const;

export type IbdPrintField = keyof typeof IBD_PRINT_HEADER_KEYS;
export const IBD_PRINT_FIELDS = Object.keys(IBD_PRINT_HEADER_KEYS) as IbdPrintField[];

export const IBD_PRINT_DEFAULT_HEADERS: Record<IbdPrintField, string> = {
  inboundDelivery: 'Inbound   De',
  materialNumber: 'Material N',
  materialDescription: 'Model',
  customerName: 'Customer name',
  customerM: 'Customer Machine Model',
  filPurchase: 'IMPD',
  fjOaNumber: 'Vendor OA No',
  fjInvoice: 'Inv.',
  invoiceDate: 'Inv date',
  caseNumber: 'Case no',
  filSoNumber: 'SAP SO No',
  weightKg: 'Weight',
  filPoDate: 'FIL PO Date',
  refill: 'Refill',
};

const OPTIONAL_HEADERS = new Set<IbdPrintField>([
  'inboundDelivery', 'materialNumber', 'filPoDate', 'refill',
]);

function headerKey(value: string) {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function readCell(value: CellValue): string | null {
  if (value && typeof value === 'object') {
    if ('error' in value) return value.error;
    if ('formula' in value || 'sharedFormula' in value) {
      return readCell(value.result);
    }
  }
  // PostgreSQL text does not support NUL characters.
  const text = typeof value === 'string' ? value : cellToText(value);
  return text.split('\0').join('') || null;
}

export async function readIbdPrintWorkbook(
  buffer: Buffer,
  headers: Record<IbdPrintField, string>,
): Promise<Prisma.IbdPrintRowCreateManyUploadInput[]> {
  const workbook = new Workbook();
  try {
    await workbook.xlsx.load(Uint8Array.from(buffer).buffer);
  } catch {
    throw new BadRequestException('The uploaded file could not be read as an .xlsx workbook.');
  }

  const sheet = workbook.worksheets[0];
  if (!sheet) throw new BadRequestException('The workbook must contain a worksheet.');

  const fieldByHeader = new Map(IBD_PRINT_FIELDS.map((field) => [headerKey(headers[field]), field]));
  if (fieldByHeader.size !== IBD_PRINT_FIELDS.length || Object.values(headers).some((text) => !text.trim())) {
    throw new InternalServerErrorException('IBD Print requires a unique, nonblank header in SystemConfig for each column.');
  }

  const columns = new Map<IbdPrintField, number>();
  const unexpectedHeaders = new Set<string>();
  const duplicateHeaders = new Set<string>();
  sheet.getRow(1).eachCell((cell, column) => {
    const name = cell.text.trim();
    if (!name) return;

    const field = fieldByHeader.get(headerKey(name));
    if (!field) {
      unexpectedHeaders.add(name);
    } else if (columns.has(field)) {
      duplicateHeaders.add(name);
    } else {
      columns.set(field, column);
    }
  });

  const missingHeaders = IBD_PRINT_FIELDS
    .filter((field) => !OPTIONAL_HEADERS.has(field) && !columns.has(field))
    .map((field) => headers[field]);
  if (missingHeaders.length || unexpectedHeaders.size || duplicateHeaders.size) {
    throw new BadRequestException({
      code: 'IBD_PRINT_INVALID_HEADERS',
      message: 'Check the IBD Print headers in row 1. Use the configured header names without duplicates.',
      details: {
        missingHeaders,
        unexpectedHeaders: [...unexpectedHeaders],
        duplicateHeaders: [...duplicateHeaders],
      },
    });
  }

  const rows: Prisma.IbdPrintRowCreateManyUploadInput[] = [];
  let extraRows = 0;
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const data: Prisma.IbdPrintRowCreateManyUploadInput = { rowNumber };
    for (const [field, column] of columns) {
      data[field] = readCell(row.getCell(column).value);
    }
    // Keep the saved row numbers unique and ordered after expanding cases.
    const cases = data.caseNumber?.includes('&')
      ? data.caseNumber.split('&').map((value) => value.trim()).filter(Boolean)
      : [];
    const labels = cases.length ? cases : [data.caseNumber];
    labels.forEach((caseNumber, index) => {
      rows.push({ ...data, caseNumber, rowNumber: rowNumber + extraRows + index });
    });
    extraRows += labels.length - 1;
  });
  return rows;
}
