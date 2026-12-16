import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { DEFAULT_RFID_TAG_LENGTH, paddedRfidValue } from '../shared/rfid-tag-length';

export const RFID_PREVIEW_MARKER = 'RFID_TAG_PRINT_PREVIEW_ONLY';

type LabelFields = { displayText: string | null; tagNumber: string };

function field(value: string) {
  return Array.from(Buffer.from(value, 'utf8'), (byte) =>
    byte < 32 || byte > 126 || byte === 94 || byte === 95 || byte === 126
      ? '_' + byte.toString(16).toUpperCase().padStart(2, '0')
      : String.fromCharCode(byte),
  ).join('');
}

export function renderRfidPrn(template: string, rows: readonly LabelFields[], length = DEFAULT_RFID_TAG_LENGTH) {
  const format = template.replace(/^\uFEFF/, '').trim();
  const preview = format.includes(RFID_PREVIEW_MARKER);
  const fields = format.split(/\^FS/);
  const tokens = [...format.matchAll(/@@(\w+)@@/g)].map(([, token]) => token);
  const required = ['displayText', 'tagNumber', 'rfidTagNumber'];
  const fieldTokensValid = required.every((token) =>
    tokens.filter((entry) => entry === token).length === 1 &&
    fields.some((line) => line.includes('@@' + token + '@@') &&
      (line.includes('^FH^FD') || (preview && token === 'rfidTagNumber' && line.includes('^FX')))),
  );
  if (
    !format.startsWith('^XA') || !format.endsWith('^XZ') ||
    format.match(/\^XA/g)?.length !== 1 || format.match(/\^XZ/g)?.length !== 1 ||
    format.match(/\^PQ/g)?.length !== 1 || !/\^PQ1(?=[\s,^]|$)/.test(format) ||
    tokens.length !== required.length || !fieldTokensValid
  ) {
    throw new ServiceUnavailableException('The RFID PRN must define one label with the three required field placeholders and quantity 1.');
  }
  return rows.map(({ displayText, tagNumber }) => {
    const padded = paddedRfidValue(tagNumber, length);
    if (padded === null) {
      throw new BadRequestException(`Tag Number must fit in the ${length}-character RFID field.`);
    }
    const values: Record<string, string> = {
      displayText: field(displayText ?? ''),
      tagNumber: field(tagNumber),
      rfidTagNumber: field(padded),
    };
    return format.replace(/@@(\w+)@@/g, (_, token: string) => values[token]);
  }).join('\n') + '\n';
}
