import { InternalServerErrorException } from '@nestjs/common';
import type { IbdPrintRow } from '@prisma/client';

const PLACEHOLDERS = [
  'model', 'customerName', 'customerMachineModel', 'vendorOaNoQr', 'vendorOaNo',
  'impd', 'invDate', 'inv', 'caseNo', 'weight',
  'sapSoNoQr', 'sapSoNo', 'quantity',
] as const;
const NEW_LAYOUT_FIELDS = ['filPoDate', 'refill'] as const;
type Placeholder = (typeof PLACEHOLDERS)[number] | (typeof NEW_LAYOUT_FIELDS)[number];

const LEGACY_PLACEHOLDERS: ReadonlyMap<string, Placeholder> = new Map<string, Placeholder>([
  ['materialDescription', 'model'],
  ['customerM', 'customerMachineModel'],
  ['fjOaQr', 'vendorOaNoQr'],
  ['fjOaNumber', 'vendorOaNo'],
  ['filPurchase', 'impd'],
  ['invoiceDate', 'invDate'],
  ['fjInvoice', 'inv'],
  ['caseNumber', 'caseNo'],
  ['weightKg', 'weight'],
  ['filSoQr', 'sapSoNoQr'],
  ['filSoNumber', 'sapSoNo'],
  ['refillPackage', 'refill'],
]);

const TOKEN = /@@([A-Za-z]\w*)@@/g;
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

// ^FH uses underscore as its escape marker. Escape command prefixes, that
// marker, and non-printable bytes before putting spreadsheet data in ^FD.
function zplField(value: string) {
  let encoded = '';
  for (const byte of Buffer.from(value, 'utf8')) {
    if (byte < 32 || byte > 126 || byte === 94 || byte === 95 || byte === 126) {
      encoded += '_' + byte.toString(16).padStart(2, '0').toUpperCase();
    } else {
      encoded += String.fromCharCode(byte);
    }
  }
  return encoded;
}

function rowFields(row: IbdPrintRow, quantity: number): Record<Placeholder, string> {
  const weight = row.weightKg?.trim();
  const weightWithUnit = weight ? weight.replace(/\s*kg$/i, '') + ' KG' : null;
  return {
    model: zplField(row.materialDescription ?? ''),
    customerName: zplField(row.customerName ?? ''),
    customerMachineModel: zplField(row.customerM ?? ''),
    vendorOaNoQr: zplField(row.fjOaNumber ?? ''),
    vendorOaNo: zplField(row.fjOaNumber ?? ''),
    impd: zplField(labelValue('IMPD - ', row.filPurchase)),
    filPoDate: zplField(displayDate(row.filPoDate)),
    invDate: zplField(displayDate(row.invoiceDate)),
    refill: row.refill?.trim().toLowerCase() === 'yes' ? 'REFILL Package' : '',
    inv: zplField(labelValue('Inv. ', row.fjInvoice)),
    caseNo: zplField(labelValue('Case No. ', row.caseNumber)),
    weight: zplField(labelValue('Weight : ', weightWithUnit ?? null)),
    sapSoNoQr: zplField(row.filSoNumber ?? ''),
    sapSoNo: zplField(row.filSoNumber ?? ''),
    quantity: String(quantity),
  };
}

export function renderIbdPrn(template: string, rows: readonly IbdPrintRow[], quantity: number): string {
  // Translate older SFTP templates to the current names during rollout.
  const format = template.trim().replace(TOKEN, (token, name: string) => {
    const current = LEGACY_PLACEHOLDERS.get(name);
    return current ? '@@' + current + '@@' : token;
  });
  const lines = format.split(/\r?\n/);
  const placeholders = new Set(Array.from(format.matchAll(TOKEN), ([, name]) => name));
  // Permit the previous template while the updated PRN is being deployed to SFTP.
  const required = NEW_LAYOUT_FIELDS.some((name) => placeholders.has(name))
    ? [...PLACEHOLDERS, ...NEW_LAYOUT_FIELDS]
    : PLACEHOLDERS;
  if (
    !format.startsWith('^XA') || !format.endsWith('^XZ') ||
    format.match(/\^XA/g)?.length !== 1 || format.match(/\^XZ/g)?.length !== 1 ||
    format.match(/\^PQ/g)?.length !== 1 || !format.includes('^PQ@@quantity@@') ||
    placeholders.size !== required.length || required.some((name) => !placeholders.has(name))
  ) {
    throw new InternalServerErrorException('The SFTP IBD PRN template must contain one ZPL label format and all required placeholders.');
  }

  for (const marker of ['@@vendorOaNoQr@@', '@@sapSoNoQr@@']) {
    const qrLines = lines.filter((line) => line.includes(marker));
    if (
      qrLines.length !== 1 || !qrLines[0].trimStart().startsWith('^FO') ||
      !qrLines[0].includes('^BQ') || !qrLines[0].trimEnd().endsWith('^FS') ||
      qrLines[0].match(/\^FS/g)?.length !== 1 || qrLines[0].match(TOKEN)?.length !== 1
    ) {
      throw new InternalServerErrorException('Each QR placeholder must be on its own ZPL field line in the SFTP IBD PRN template.');
    }
  }

  return rows.map((row) => {
    const fields = rowFields(row, quantity);
    return lines
      .filter((line) => (fields.vendorOaNoQr || !line.includes('@@vendorOaNoQr@@')) &&
        (fields.sapSoNoQr || !line.includes('@@sapSoNoQr@@')) &&
        (fields.refill || !line.includes('@@refill@@')))
      .map((line) => line.replace(TOKEN, (_, name: Placeholder) => fields[name]))
      .join('\n');
  }).join('\n') + '\n';
}
