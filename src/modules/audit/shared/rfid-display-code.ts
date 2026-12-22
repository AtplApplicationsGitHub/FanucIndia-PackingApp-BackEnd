import { paddedRfidValue } from './rfid-tag-length';

// Presentation only. Never use these values to classify scans or identify evidence.
export function displayRfidCode(
  raw: string,
  length: number,
  expectedValues: readonly string[] = [],
  manual = false,
): string {
  if (manual) return raw;

  const decoded = /^(?:[0-9A-F]{2})+$/i.test(raw)
    ? Buffer.from(raw, 'hex').toString('latin1').replace(/\0+$/, '').trim().toUpperCase()
    : '';
  const variants = /^[ -~]+$/.test(decoded) ? [raw, decoded] : [raw];
  const expected = [...new Set(expectedValues.map((value) => value.trim().toUpperCase()).filter(Boolean))];
  // Preserve genuine leading zeros in a known source value, including full-length values.
  const matching = expected.filter((value) => {
    const padded = paddedRfidValue(value, length);
    return padded !== null && variants.includes(padded);
  }).sort((a, b) => b.length - a.length);
  if (matching.length) return matching[0];

  // For unknown RFID reads there is no original source value to recover.
  // Only treat fixed-width leading zeros as padding; never turn all-zero EPCs into blanks.
  const unpad = (value: string) => Array.from(value).length === length && value.startsWith('0')
    ? value.replace(/^0+(?=.)/u, '')
    : value;
  const direct = unpad(raw);
  if (direct !== raw) return direct;
  if (variants.length > 1 && decoded.startsWith('0') && Array.from(decoded).length === length) {
    return unpad(decoded);
  }
  return raw;
}
