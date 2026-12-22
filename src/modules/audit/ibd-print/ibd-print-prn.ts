import {
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';
import type { IbdPrintRow } from '@prisma/client';

const TEXT_FIELDS = [
  'model', 'customerName', 'customerMachineModel', 'vendorOaNo',
  'impd', 'filPoDate', 'inv', 'invDate', 'caseNo', 'weight',
  'sapSoNo', 'refill',
] as const;
const QR_FIELDS = ['vendorOaNoQr', 'sapSoNoQr'] as const;
const PLACEHOLDERS = [...TEXT_FIELDS, ...QR_FIELDS, 'rfidEpc', 'quantity'] as const;
type Placeholder = (typeof PLACEHOLDERS)[number];

const TOKEN = /@@([A-Za-z]\w*)@@/g;
const EPC_HEX_LENGTH = 24;
const PC_WRITE = 'RFID WRITE,0,H,0,4,PC,"3400"';
const EPC_WRITE = `RFID WRITE,0,H,0,${EPC_HEX_LENGTH},EPC,"@@rfidEpc@@"`;
const PRINT_COMMAND = 'PRINT @@quantity@@,1';
// Permit the vendor's one fixed RFID caption without allowing arbitrary static fields.
const RFID_CAPTION = /^TEXT\s+\d+,\s*\d+,\s*"[A-Za-z0-9_.-]+",\s*(?:0|90|180|270),\s*\d+,\s*\d+,\s*"RFID"$/;

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

function displayDate(value: string | null) {
  if (!value) return '';
  const iso = /^(\d{4})-(0[1-9]|1[0-2])-(\d{2})(?:T\d{2}:\d{2}:\d{2}\.\d{3}Z)?$/.exec(value);
  const local = /^(0?[1-9]|[12]\d|3[01])\.(0?[1-9]|1[0-2])\.(\d{4})$/.exec(value.trim());
  if (!iso && !local) return value;
  const [day, month, year] = iso
    ? [iso[3], iso[2], iso[1]]
    : [local![1].padStart(2, '0'), local![2], local![3]];
  return `${day}.${MONTHS[Number(month) - 1]}.${year}`;
}

function labelValue(prefix: string, value: string | null) {
  return value ? prefix + value : '';
}

// The vendor template uses CODEPAGE 1252. Encode its payload as Windows-1252
// instead of sending UTF-8 bytes to the printer under the wrong code page.
const CP1252_SPECIAL = new Map<string, number>([
  ['€', 0x80], ['‚', 0x82], ['ƒ', 0x83], ['„', 0x84], ['…', 0x85],
  ['†', 0x86], ['‡', 0x87], ['ˆ', 0x88], ['‰', 0x89], ['Š', 0x8a],
  ['‹', 0x8b], ['Œ', 0x8c], ['Ž', 0x8e], ['‘', 0x91], ['’', 0x92],
  ['“', 0x93], ['”', 0x94], ['•', 0x95], ['–', 0x96], ['—', 0x97],
  ['˜', 0x98], ['™', 0x99], ['š', 0x9a], ['›', 0x9b], ['œ', 0x9c],
  ['ž', 0x9e], ['Ÿ', 0x9f],
]);

export function encodeIbdPrn(prn: string): Buffer {
  const bytes: number[] = [];
  for (const char of prn) {
    const code = char.codePointAt(0)!;
    const byte = code <= 0x7f || (code >= 0xa0 && code <= 0xff)
      ? code
      : CP1252_SPECIAL.get(char);
    if (byte === undefined) {
      throw new BadRequestException(
        'IBD label contains a character unsupported by printer code page 1252.',
      );
    }
    bytes.push(byte);
  }
  return Buffer.from(bytes);
}

// TSPL fields are quoted strings. Use the documented quote escape, and
// reject control characters or raw backslashes rather than allow spreadsheet
// values to inject printer commands/escape sequences.
function tsplField(value: string, row: IbdPrintRow) {
  if (/[\x00-\x1f\x7f-\x9f\\]/.test(value)) {
    throw new BadRequestException(
      `IBD row ${row.rowNumber} contains an unsupported control character or backslash in a label field.`,
    );
  }
  return value.replace(/"/g, '\\["]');
}

// SAP SO stays unpadded on the displayed label and QR code. The RFID write
// receives exactly 24 hex characters, with leading zeros added as needed.
function rfidEpc(sapSo: string, row: IbdPrintRow) {
  // Blank SOs were printable in the existing module. Do not encode an
  // invented all-zero EPC; omit both RFID commands for such rows.
  if (!sapSo) return '';
  if (!/^[0-9A-Fa-f]+$/.test(sapSo) || sapSo.length > EPC_HEX_LENGTH) {
    throw new BadRequestException(
      `IBD row ${row.rowNumber}: SAP SO No must contain 1 to ${EPC_HEX_LENGTH} hexadecimal characters for RFID encoding.`,
    );
  }
  return sapSo.toUpperCase().padStart(EPC_HEX_LENGTH, '0');
}

function rowFields(row: IbdPrintRow, quantity: number): Record<Placeholder, string> {
  const weight = row.weightKg?.trim();
  const weightWithUnit = weight ? weight.replace(/\s*kg$/i, '') + ' KG' : null;
  const sapSo = row.filSoNumber?.trim() ?? '';
  const field = (value: string) => tsplField(value, row);
  return {
    model: field(row.materialDescription ?? ''),
    customerName: field(row.customerName ?? ''),
    customerMachineModel: field(row.customerM ?? ''),
    vendorOaNoQr: field(row.fjOaNumber ?? ''),
    vendorOaNo: field(row.fjOaNumber ?? ''),
    impd: field(labelValue('IMPD - ', row.filPurchase)),
    filPoDate: field(displayDate(row.filPoDate)),
    invDate: field(displayDate(row.invoiceDate)),
    refill: row.refill?.trim().toLowerCase() === 'yes' ? 'REFILL Package' : '',
    inv: field(labelValue('Inv.', row.fjInvoice)),
    caseNo: field(labelValue('Case No.', row.caseNumber)),
    weight: field(labelValue('Weight : ', weightWithUnit)),
    sapSoNoQr: field(sapSo),
    sapSoNo: field(sapSo),
    rfidEpc: rfidEpc(sapSo, row),
    quantity: String(quantity),
  };
}

function validateTemplate(template: string): string[] {
  const format = template.trim();
  const lines = format.split(/\r?\n/).map((line) => line.trim());
  const tokens = Array.from(format.matchAll(TOKEN), ([, name]) => name);
  const count = (pattern: RegExp) => lines.filter((line) => pattern.test(line)).length;

  if (
    !/^SIZE\s+/i.test(lines[0] ?? '') ||
    count(/^SIZE\s+/i) !== 1 ||
    count(/^CLS$/i) !== 1 ||
    count(/^CODEPAGE\s+1252$/i) !== 1 ||
    count(/^CODEPAGE\s+/i) !== 1 ||
    count(/^PRINT(?:\s|$)/i) !== 1 ||
    lines[lines.length - 1] !== PRINT_COMMAND ||
    count(/^RFID\s/i) !== 2 ||
    !lines.includes(PC_WRITE) ||
    !lines.includes(EPC_WRITE) ||
    tokens.length !== PLACEHOLDERS.length ||
    PLACEHOLDERS.some((name) => !tokens.includes(name))
  ) {
    throw new InternalServerErrorException(
      'The SFTP IBDRFID PRN must contain one TSPL label, both RFID commands, and all required placeholders.',
    );
  }

  const clsIndex = lines.indexOf('CLS');
  const pcIndex = lines.indexOf(PC_WRITE);
  const epcIndex = lines.indexOf(EPC_WRITE);
  if (clsIndex < 0 || pcIndex <= clsIndex || epcIndex <= pcIndex) {
    throw new InternalServerErrorException(
      'The SFTP IBDRFID PRN must write PC and EPC in order after CLS.',
    );
  }

  // Each placeholder belongs to a dedicated text/QR command and is the
  // entire quoted field. In particular, omitting an optional field must
  // never remove another command or another variable.
  for (const [command, names] of [
    ['TEXT', TEXT_FIELDS],
    ['QRCODE', QR_FIELDS],
  ] as const) {
    for (const name of names) {
      const marker = `@@${name}@@`;
      const line = lines.find((item) => item.includes(marker));
      if (
        !line?.startsWith(`${command} `) ||
        !line.endsWith(`,"${marker}"`) ||
        line.match(TOKEN)?.length !== 1
      ) {
        throw new InternalServerErrorException(
          `The IBDRFID placeholder ${marker} must occupy its own ${command} field.`,
        );
      }
    }
  }
  const rfidCaptionCount = count(RFID_CAPTION);
  if (
    rfidCaptionCount > 1 ||
    count(/^TEXT\s/i) !== TEXT_FIELDS.length + rfidCaptionCount ||
    count(/^QRCODE\s/i) !== QR_FIELDS.length
  ) {
    throw new InternalServerErrorException(
      'The SFTP IBDRFID PRN allows only one optional fixed RFID caption and no other additional hardcoded label text or QR codes.',
    );
  }
  return lines;
}

export function renderIbdPrn(
  template: string,
  rows: readonly IbdPrintRow[],
  quantity: number,
): string {
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new BadRequestException('IBD print quantity must be a positive integer.');
  }
  const lines = validateTemplate(template);

  return rows.map((row) => {
    const fields = rowFields(row, quantity);
    return lines
      .filter((line) =>
        (fields.vendorOaNoQr || !line.includes('@@vendorOaNoQr@@')) &&
        (fields.sapSoNoQr || !line.includes('@@sapSoNoQr@@')) &&
        (fields.refill || !line.includes('@@refill@@')) &&
        (fields.rfidEpc || (line !== PC_WRITE && line !== EPC_WRITE)),
      )
      .map((line) => line.replace(TOKEN, (_, name: Placeholder) => fields[name]))
      .join('\r\n');
  }).join('\r\n') + '\r\n';
}
