import { DEFAULT_RFID_TAG_LENGTH, paddedRfidValue } from '../shared/rfid-tag-length';

export const FOURTH_AXIS_TAG_ID_LENGTH = 24;

type ExpectedTag = { id: number; tagNumber: string; tagId?: string | null };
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
  // New audits snapshot the generated numeric ID at release time. Match the
  // actual EPC exactly. Never accept the original Tag Number or its padded/
  // decoded aliases for these audits.
  if (expected.some((row) => row.tagId != null)) {
    const index = new Map<string, number[]>();
    for (const row of expected) {
      const tagId = row.tagId;
      if (!tagId || tagId.length !== FOURTH_AXIS_TAG_ID_LENGTH || !/^[0-9]{24}$/.test(tagId)) continue;
      const ids = index.get(tagId) ?? [];
      ids.push(row.id);
      index.set(tagId, ids);
    }
    const found = new Set<number>();
    const reads: ScanRead[] = codes.map((code) => {
      const ids = index.get(code) ?? [];
      for (const id of ids) found.add(id);
      return { code, matchedLineIds: ids, status: ids.length ? 'FOUND' : 'UNKNOWN' };
    });
    return {
      codes, reads,
      missingLineIds: expected.filter(({ id }) => !found.has(id)).map(({ id }) => id),
    };
  }

  // Audits created before the Tag ID migration retain the previous matching
  // rules, including already-downloaded or offline audits.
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
