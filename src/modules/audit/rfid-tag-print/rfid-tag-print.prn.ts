import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';

export const RFID_PREVIEW_MARKER = 'RFID_TAG_PRINT_PREVIEW_ONLY';

type LabelFields = { displayText: string | null; tagNumber: string; tagId: string };
type Placeholder = 'displayText' | 'tagNumber' | 'rfidTagNumber';

const TOKEN = /@@(\w+)@@/g;
const PLACEHOLDERS: readonly Placeholder[] = ['displayText', 'tagNumber', 'rfidTagNumber'];
const PC_WRITE = 'RFID WRITE,0,H,0,4,PC,"3400"';
const EPC_WRITE = 'RFID WRITE,0,H,0,24,EPC,"@@rfidTagNumber@@"';
const CATALOGUE_HEADING = /^TEXT .+,"Cat\.No: "$/;
const BATCH_HEADING = /^TEXT .+,"Batch\/YD:"$/;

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

export function encodeRfidPrn(prn: string): Buffer {
  const bytes: number[] = [];
  for (const char of prn) {
    const code = char.codePointAt(0)!;
    const byte = code <= 0x7f || (code >= 0xa0 && code <= 0xff)
      ? code
      : CP1252_SPECIAL.get(char);
    if (byte === undefined) {
      throw new BadRequestException(
        'RFID label contains a character unsupported by printer code page 1252.',
      );
    }
    bytes.push(byte);
  }
  return Buffer.from(bytes);
}

// TSPL quoted strings use the documented double-quote escape. Do not allow
// spreadsheet values to insert printer commands or arbitrary escape sequences.
function field(value: string) {
  if (/[\x00-\x1f\x7f-\x9f\\]/.test(value)) {
    throw new BadRequestException('RFID label text contains an unsupported control character or backslash.');
  }
  return value.replace(/"/g, '\\["]');
}

function validateTemplate(template: string): string[] {
  const format = template.replace(/^\uFEFF/, '').trim();
  const lines = format.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const tokens = [...format.matchAll(TOKEN)].map(([, token]) => token);
  const count = (pattern: RegExp) => lines.filter((line) => pattern.test(line)).length;
  const clsIndex = lines.indexOf('CLS');
  const pcIndex = lines.indexOf(PC_WRITE);
  const epcIndex = lines.indexOf(EPC_WRITE);
  const codePageIndex = lines.indexOf('CODEPAGE 1252');
  if (
    !/^SIZE\s+/i.test(lines[0] ?? '') ||
    count(/^SIZE\s+/i) !== 1 ||
    count(/^CLS(?:\s|$)/i) !== 1 ||
    count(/^CODEPAGE\s/i) !== 1 || codePageIndex < 0 ||
    count(/^TEXT\s/i) !== 4 ||
    count(CATALOGUE_HEADING) !== 1 || count(BATCH_HEADING) !== 1 ||
    lines.findIndex((line) => CATALOGUE_HEADING.test(line)) <= codePageIndex ||
    lines.findIndex((line) => BATCH_HEADING.test(line)) <= codePageIndex ||
    count(/^RFID\s/i) !== 2 ||
    clsIndex < 0 || pcIndex <= clsIndex || epcIndex <= pcIndex ||
    count(/^PRINT(?:\s|$)/i) !== 1 ||
    !/^PRINT\s+1(?:\s*,\s*1)?$/i.test(lines[lines.length - 1] ?? '') ||
    tokens.length !== PLACEHOLDERS.length ||
    PLACEHOLDERS.some((name) => tokens.filter((token) => token === name).length !== 1)
  ) {
    throw new ServiceUnavailableException(
      'Scantech RFID_100X30.prn must contain one TSPL label, code page 1252, PC/EPC writes, the two vendor headings, three required placeholders and print quantity 1.',
    );
  }

  for (const name of ['displayText', 'tagNumber'] as const) {
    const marker = `@@${name}@@`;
    const index = lines.findIndex((line) => line.includes(marker));
    const line = lines[index];
    if (
      index <= clsIndex || index <= codePageIndex ||
      !line?.startsWith('TEXT ') ||
      !line.endsWith(`,"${marker}"`) ||
      line.match(TOKEN)?.length !== 1
    ) {
      throw new ServiceUnavailableException(`RFID placeholder ${marker} must be in its own TSPL TEXT command.`);
    }
  }
  return lines;
}

export function renderRfidPrn(template: string, rows: readonly LabelFields[]) {
  const lines = validateTemplate(template);
  return rows.map(({ displayText, tagNumber, tagId }) => {
    if (typeof tagId !== 'string' || tagId.length !== 24 || !/^[0-9]{24}$/.test(tagId)) {
      throw new ServiceUnavailableException('RFID Tag ID must contain exactly 24 digits.');
    }

    const values: Record<Placeholder, string> = {
      displayText: field(displayText ?? ''),
      tagNumber: field(tagNumber),
      // The stored numeric identity is sent as 24 hex digits to the EPC bank.
      // Do not pad, regenerate or convert it to a JavaScript number.
      rfidTagNumber: tagId,
    };

    return lines
      .filter((line) =>
        values.displayText ||
        (!line.includes('@@displayText@@') && !CATALOGUE_HEADING.test(line)),
      )
      .map((line) => line.replace(TOKEN, (_, token: Placeholder) => values[token]))
      .join('\r\n');
  }).join('\r\n') + '\r\n';
}
