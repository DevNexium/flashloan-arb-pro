// Read-only presentation adapters for the already loaded workspace data.
export function filterActivity(history, status = 'all', query = '') {
  const q = String(query).trim().toLowerCase();
  return (Array.isArray(history) ? history : []).filter((item) => {
    if (status !== 'all' && item.status !== status) return false;
    return !q || [item.title, item.typeLabel, item.type, item.statusLabel, item.status, item.txHash]
      .some((value) => String(value || '').toLowerCase().includes(q));
  });
}

export function activityCsv(history) {
  const word = (value) => /^[a-z0-9_-]+$/i.test(String(value || '')) ? String(value) : '';
  const decimal = (value) => {
    const text = String(value ?? '');
    return /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(text) ? text.replace(/,/g, '') : '';
  };
  const date = (value) => { const d = new Date(value); return value && Number.isFinite(d.getTime()) ? d.toISOString() : ''; };
  const rows = [['timestamp', 'type', 'status', 'realised_profit', 'profit_asset', 'gas_fee', 'transaction']];
  for (const h of Array.isArray(history) ? history : []) rows.push([
    date(h.at), word(h.type), word(h.status), h.status === 'success' ? decimal(h.profitHuman) : '',
    h.status === 'success' ? word(h.profitSymbol) : '', decimal(h.feeHuman), word(h.txHash),
  ]);
  return rows.map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(',')).join('\r\n');
}

export function selectScanRows(rows, query = '', sort = 'original') {
  const q = String(query).trim().toLowerCase();
  const selected = (Array.isArray(rows) ? rows : []).filter((row) => !q ||
    [row.pair, row.statusLabel, row.status].some((value) => String(value || '').toLowerCase().includes(q)));
  if (sort === 'original') return selected;
  const gap = (row) => !row.failed && row.priceGapPct != null && Number.isFinite(Number(row.priceGapPct)) ? Number(row.priceGapPct) : null;
  return selected.slice().sort((a, b) => {
    if (sort === 'gap') {
      const x = gap(a), y = gap(b);
      return x === null ? (y === null ? 0 : 1) : y === null ? -1 : y - x;
    }
    if (sort === 'status') return String(a.statusLabel || '').localeCompare(String(b.statusLabel || ''));
    return String(a.pair || '').localeCompare(String(b.pair || ''));
  });
}
