/** Pure renderer adapter. It only maps fields already returned by the scanner; missing data stays missing. */
export function routeGraphFromScan(scan) {
  if (!scan || !Array.isArray(scan.results) || !scan.results.length) return null;
  const row = scan.results.find((item) => !item.failed && Array.isArray(item.pools) && item.pools.length);
  if (!row) return null;
  const nodes = [
    { id: 'flash', label: row.flashProviderLabel || 'Flash liquidity', kind: 'flash', detail: `${row.flashProviderLabel || 'Flash liquidity'} · ${row.flashLiquidityHuman || '—'} ${row.flashAsset || ''}` },
    { id: 'base', label: row.base || 'Base token', kind: 'token', detail: `${row.base || 'Base token'} · ${row.pair}` },
    { id: 'quote', label: row.quote || 'Quote token', kind: 'token', detail: `${row.quote || 'Quote token'} · ${row.pair}` },
  ];
  const edges = [{ from: 'flash', to: row.flashAsset === row.quote ? 'quote' : 'base', label: 'available liquidity' }];
  row.pools.forEach((pool, index) => {
    const id = `pool-${index}`;
    const liq = pool.liquidityUsdRaw === null || pool.liquidityUsdRaw === undefined ? undefined : Number(pool.liquidityUsdRaw) / 1e8;
    const reserves = pool.version === 3 ? `active liquidity raw ${pool.liquidity ?? '—'}` : `reserves raw ${pool.reserveXRaw ?? '—'} / ${pool.reserveYRaw ?? '—'} (base units)`;
    nodes.push({ id, label: pool.dex || pool.dexId || `Pool ${index + 1}`, kind: 'pool', detail: `${pool.dex || pool.dexId} · ${pool.version === 3 ? 'V3' : 'V2'} · fee ${pool.feePct ?? '—'}% · price ${pool.priceFormatted || pool.price || '—'} · ${reserves}`, liquidity: Number.isFinite(liq) ? liq : undefined });
    edges.push({ from: 'base', to: id, label: `${pool.feePct ?? '—'}% fee` }, { from: id, to: 'quote', label: pool.priceFormatted || 'pool price' });
  });
  const firstPool = row.plan && row.pools.findIndex((pool) => pool.dexId === row.plan.firstDexId || pool.dex === row.plan.firstDex);
  const secondPool = row.plan && row.pools.findIndex((pool) => pool.dexId === row.plan.secondDexId || pool.dex === row.plan.secondDex);
  const borrowToken = row.flashAsset === row.quote ? 'quote' : 'base';
  const otherToken = borrowToken === 'quote' ? 'base' : 'quote';
  const routePath = row.plan && firstPool >= 0 && secondPool >= 0
    ? ['flash', borrowToken, `pool-${firstPool}`, otherToken, `pool-${secondPool}`, borrowToken, 'flash']
    : [];
  return { pair: row.pair, status: row.statusLabel || (row.status === 'incomplete' ? 'Incomplete' : 'Evaluated'), nodes, edges, routePath, summary: `${row.pools.length} pools · ${row.plan ? `route ${row.plan.firstDex} → ${row.plan.secondDex}` : 'no executable route plan'}` };
}
