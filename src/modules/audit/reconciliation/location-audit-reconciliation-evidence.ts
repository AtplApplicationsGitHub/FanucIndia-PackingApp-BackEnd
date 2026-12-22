import { displayRfidCode } from '../shared/rfid-display-code';

export const LOCATION_RECON_CATEGORIES = ['EXTRA', 'DUPLICATE', 'AMBIGUOUS'] as const;

type ReadStatus = 'FOUND' | (typeof LOCATION_RECON_CATEGORIES)[number];
type ExpectedOrder = { id: number; soNo: string; ydNumber: string | null };
type ScanResult = {
  reads: { code: string; expectedOrderId: number | null; status: ReadStatus }[];
  missingOrderIds: number[];
  rackSubmissionCodes?: string[];
  manualCodes?: string[];
};

export type LocationReview = {
  decision: string;
  sapAction: string;
  remarks: string;
  resolvedAt: string;
  resolvedByName: string;
};

export type LocationBinEvidence = {
  id: number;
  storageBin: string;
  masterBarcode: string;
  operatorName: string;
  uploadedAt: Date | null;
  scanResult: unknown;
  reconciliationReviews: unknown;
  expectedOrders: ExpectedOrder[];
};

export function readLocationResult(bin: LocationBinEvidence): ScanResult | null {
  if (!bin.uploadedAt) return null;
  const scan = bin.scanResult as ScanResult | null;
  if (!scan || !Array.isArray(scan.reads) || !Array.isArray(scan.missingOrderIds)) {
    throw new Error(`Missing scan evidence for uploaded bin ${bin.storageBin}.`);
  }
  const orderIds = new Set(bin.expectedOrders.map((order) => order.id));
  const matched = new Set<number>();
  for (const read of scan.reads) {
    if (!read || typeof read.code !== 'string') throw new Error('Invalid scan code.');
    if (read.status === 'FOUND' || read.status === 'DUPLICATE') {
      if (read.expectedOrderId === null || !orderIds.has(read.expectedOrderId)) {
        throw new Error('Scan references an unknown expected order.');
      }
      if (read.status === 'FOUND') matched.add(read.expectedOrderId);
    } else if (
      (read.status !== 'EXTRA' && read.status !== 'AMBIGUOUS') ||
      read.expectedOrderId !== null
    ) {
      throw new Error('Invalid scan category.');
    }
  }
  const missing = new Set(scan.missingOrderIds);
  if (scan.missingOrderIds.length !== missing.size ||
      [...missing].some((id) => !orderIds.has(id)) ||
      [...orderIds].some((id) => matched.has(id) === missing.has(id))) {
    throw new Error('Saved scans do not account for every expected order.');
  }
  return scan;
}

export function locationEvidence(bin: LocationBinEvidence, rfidTagLength: number, rackManualCodes: ReadonlySet<string> = new Set()) {
  const scan = readLocationResult(bin);
  if (!scan) return [];
  const orders = new Map(bin.expectedOrders.map((order) => [order.id, order]));
  const manualCodes = new Set([...rackManualCodes, ...(scan.manualCodes ?? [])]);
  const reviews = bin.reconciliationReviews as Record<string, LocationReview>;

  const line = (
    evidenceKey: string,
    issueType: 'VALID' | 'MISSING' | (typeof LOCATION_RECON_CATEGORIES)[number],
    order: ExpectedOrder | undefined,
    rawScannedCode: string | null,
    rackOnly = false,
  ) => {
    const candidates = order ? [order.soNo, ...(order.ydNumber ? [order.ydNumber, `${order.soNo}|${order.ydNumber}`] : [])] : [];
    const scannedCode = rawScannedCode === null ? null : displayRfidCode(rawScannedCode, rfidTagLength, candidates, manualCodes.has(rawScannedCode));
    const review = issueType === 'VALID' ? undefined : reviews[evidenceKey];
    return {
      binId: bin.id,
      evidenceKey,
      storageBin: bin.storageBin,
      rackOnly,
      masterBarcode: bin.masterBarcode,
      operatorName: bin.operatorName,
      soNumber: order?.soNo ?? null,
      ydNumber: order?.ydNumber ?? null,
      scannedCode,
      rawScannedCode,
      // These fields support the shared review components. Location reports use the scan fields above.
      materialCode: order?.soNo ?? scannedCode ?? '',
      expectedQty: issueType === 'VALID' || issueType === 'MISSING' ? 1 : 0,
      scannedQty: scannedCode === null ? 0 : 1,
      pending: false,
      issueType,
      status: issueType === 'VALID' ? null : review ? 'RESOLVED' : 'OPEN',
      decision: review?.decision ?? null,
      sapAction: issueType === 'VALID' ? null : review?.sapAction ?? 'NONE',
      remarks: review?.remarks ?? '',
      scannedAt: null,
      locationCompletedAt: bin.uploadedAt,
      resolvedAt: review?.resolvedAt ?? null,
      resolvedByName: review?.resolvedByName ?? null,
    };
  };

  return [
    ...scan.reads.map((read, index) => line(
      `read:${index}`,
      read.status === 'FOUND' ? 'VALID' : read.status,
      read.expectedOrderId === null ? undefined : orders.get(read.expectedOrderId),
      read.code,
      read.expectedOrderId === null && Array.isArray(scan.rackSubmissionCodes),
    )),
    ...scan.missingOrderIds.map((id) => line(`order:${id}`, 'MISSING', orders.get(id), null)),
  ];
}
