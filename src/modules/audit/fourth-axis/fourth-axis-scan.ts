import { DEFAULT_RFID_TAG_LENGTH, paddedRfidValue } from '../shared/rfid-tag-length';

export const FOURTH_AXIS_TAG_ID_LENGTH = 24;

type ExpectedTag = { id: number; tagNumber: string; tagId?: string | null };
export type CatalogReads = { tagNumber: string; codes: string[] };
type ScanRead = { code: string; matchedLineIds: number[]; status: 'FOUND' | 'UNKNOWN'; catalogTagNumber?: string };
export type FourthAxisScanResult = {
  codes: string[];
  reads: ScanRead[];
  missingLineIds: number[];
  catalogReads?: CatalogReads[];
};

export function normalizeFourthAxisCode(code: string) {
  return code.trim().toUpperCase();
}

function decodeEpc(code: string) {
  if (!/^(?:[0-9A-F]{2})+$/.test(code)) return '';
  const decoded = Buffer.from(code, 'hex').toString('latin1').replace(/\0+$/g, '').trim();
  return /^[ -~]+$/.test(decoded) ? decoded.toUpperCase() : '';
}

export function classifyFourthAxisReads(expected: ExpectedTag[], submitted: string[], length = DEFAULT_RFID_TAG_LENGTH): FourthAxisScanResult {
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


// Every catalog must be explicitly completed, including those with zero reads.
// A physical EPC can appear in different catalog sessions; it is deduplicated
// only within its own session, not across the whole audit.
export function classifyFourthAxisCatalogReads(expected: ExpectedTag[], submitted: CatalogReads[], length = DEFAULT_RFID_TAG_LENGTH): FourthAxisScanResult {
  const groups = new Map<string, ExpectedTag[]>();
  for (const line of expected) {
    if (!line.tagId || !/^[0-9]{24}$/.test(line.tagId)) throw new Error('Catalog scanning requires valid Tag IDs.');
    const group = groups.get(line.tagNumber) ?? [];
    group.push(line);
    groups.set(line.tagNumber, group);
  }
  const byCatalog = new Map<string, string[]>();
  for (const entry of submitted) {
    if (!groups.has(entry.tagNumber) || byCatalog.has(entry.tagNumber)) {
      throw new Error('Unknown or duplicate Cat.No in submission.');
    }
    byCatalog.set(entry.tagNumber, [...new Set(entry.codes.map(normalizeFourthAxisCode))].sort());
  }
  if (!groups.size || byCatalog.size !== groups.size) throw new Error('Complete every catalog before submitting.');
  const catalogReads: CatalogReads[] = [];
  const reads: ScanRead[] = [];
  const missingLineIds: number[] = [];
  const codes = new Set<string>();
  // Use audit line order for consistent evidence and stable reconciliation IDs.
  for (const [tagNumber, lines] of groups) {
    const result = classifyFourthAxisReads(lines, byCatalog.get(tagNumber)!, length);
    catalogReads.push({ tagNumber, codes: result.codes });
    for (const code of result.codes) codes.add(code);
    for (const read of result.reads) reads.push({ ...read, catalogTagNumber: tagNumber });
    missingLineIds.push(...result.missingLineIds);
  }
  return { codes: [...codes].sort(), reads, missingLineIds, catalogReads };
}
