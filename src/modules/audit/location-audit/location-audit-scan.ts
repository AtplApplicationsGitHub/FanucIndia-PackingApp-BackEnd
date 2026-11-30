type ExpectedOrder = { id: number; soNo: string; ydNumber: string | null };

export function classifyLocationReads(orders: ExpectedOrder[], codes: string[]) {
  const byCode = new Map<string, Set<number>>();
  for (const order of orders) {
    const candidates = [order.soNo];
    if (order.ydNumber) candidates.push(order.ydNumber, `${order.soNo}|${order.ydNumber}`);
    for (const candidate of candidates) {
      const key = candidate.trim().toUpperCase();
      const ids = byCode.get(key);
      if (ids) ids.add(order.id);
      else byCode.set(key, new Set([order.id]));
    }
  }
  const matched = new Set<number>();
  const reads = codes.map((code) => {
    const decoded = /^(?:[0-9A-F]{2})+$/i.test(code)
      ? Buffer.from(code, 'hex').toString('latin1').replace(/\0+$/, '').trim()
      : '';
    const ids = new Set(byCode.get(code));
    if (/^[\x20-\x7e]+$/.test(decoded)) {
      for (const id of byCode.get(decoded.toUpperCase()) ?? []) ids.add(id);
    }
    if (ids.size !== 1) {
      return { code, expectedOrderId: null, status: ids.size === 0 ? 'EXTRA' : 'AMBIGUOUS' };
    }
    const expectedOrderId = [...ids][0];
    const status = matched.has(expectedOrderId) ? 'DUPLICATE' : 'FOUND';
    matched.add(expectedOrderId);
    return { code, expectedOrderId, status };
  });
  return { reads, missingOrderIds: orders.filter((order) => !matched.has(order.id)).map((order) => order.id) };
}
