import { DEFAULT_RFID_TAG_LENGTH, paddedRfidValue } from '../shared/rfid-tag-length';

type ExpectedTag = { id: number; tagNumber: string };
type ScanRead = { code: string; matchedLineIds: number[]; status: 'FOUND' | 'UNKNOWN' };

export function normalizeFourthAxisCode(code: string) {
  return code.trim().toUpperCase();
}

function decodeEpc(code: string) {
  if (!/^(?:[0-9A-F]{2})+$/.test(code)) return '';
  const decoded = Buffer.from(code, 'hex').toString('latin1').replace(/\0+$/g, '').trim();
  return /^[ -~]+$/.test(decoded) ? decoded.toUpperCase() : '';
}

export function classifyFourthAxisReads(expected: ExpectedTag[], submitted: string[], length = DEFAULT_RFID_TAG_LENGTH) {
  const codes = [...new Set(submitted.map(normalizeFourthAxisCode))].sort();
  const index = new Map<string, Map<string, number[]>>();
  for (const row of expected) {
    const tag = normalizeFourthAxisCode(row.tagNumber);
    const alias = paddedRfidValue(tag, length);
    if (alias !== null) {
      const matches = index.get(alias) ?? new Map<string, number[]>();
      const ids = matches.get(tag) ?? [];
      ids.push(row.id);
      matches.set(tag, ids);
      index.set(alias, matches);
    }
  }

  const found = new Set<number>();
  const reads: ScanRead[] = codes.map((code) => {
    const matches = new Map([
      ...(index.get(code) ?? []),
      ...(index.get(decodeEpc(code)) ?? []),
    ]);
    const ids = matches.size === 1 ? [...matches.values()][0] : [];
    for (const id of ids) found.add(id);
    return { code, matchedLineIds: ids, status: ids.length ? 'FOUND' : 'UNKNOWN' };
  });
  const missingLineIds = expected.filter(({ id }) => !found.has(id)).map(({ id }) => id);
  return { codes, reads, missingLineIds };
}
