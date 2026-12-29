/** Pure renderer adapter. It only maps fields already returned by the scanner; missing data stays missing. */

function poolNode(pool, index) {
  const liq = pool.liquidityUsdRaw === null || pool.liquidityUsdRaw === undefined ? undefined : Number(pool.liquidityUsdRaw) / 1e8;
  const reserves =
    pool.version === 3
      ? `active liquidity raw ${pool.liquidity ?? '—'}`
      : `reserves raw ${pool.reserveXRaw ?? '—'} / ${pool.reserveYRaw ?? '—'} (${pool.tokenX || 'base'} / ${pool.tokenY || 'quote'} units)`;
  return {
    id: `pool-${index}`,
    label: pool.dex || pool.dexId || `Pool ${index + 1}`,
    kind: 'pool',
    detail: `${pool.dex || pool.dexId} · ${pool.version === 3 ? 'V3' : 'V2'} · fee ${pool.feePct ?? '—'}% · price ${pool.priceFormatted || pool.price || '—'} · ${reserves}`,
    liquidity: Number.isFinite(liq) ? liq : undefined,
    sub: `${pool.version === 3 ? 'V3' : 'V2'} · ${pool.feePct ?? '—'}%`,
  };
}

function flashNode(row) {
  return {
    id: 'flash',
    label: row.flashProviderLabel || 'Flash liquidity',
    kind: 'flash',
    detail: `${row.flashProviderLabel || 'Flash liquidity'} · ${row.flashLiquidityHuman || '—'} ${row.flashAsset || ''}`,
  };
}

/** Two-pool pair row: base and quote tokens with every pool wired between them. */
function pairGraph(row) {
  const nodes = [
    flashNode(row),
    { id: 'base', label: row.base || 'Base token', kind: 'token', detail: `${row.base || 'Base token'} · ${row.pair}` },
    { id: 'quote', label: row.quote || 'Quote token', kind: 'token', detail: `${row.quote || 'Quote token'} · ${row.pair}` },
  ];
  const edges = [{ from: 'flash', to: row.flashAsset === row.quote ? 'quote' : 'base', label: 'available liquidity', kind: 'flash' }];
  row.pools.forEach((pool, index) => {
    nodes.push(poolNode(pool, index));
    edges.push(
      { from: 'base', to: `pool-${index}`, label: `${pool.feePct ?? '—'}% fee`, kind: 'pool' },
      { from: `pool-${index}`, to: 'quote', label: pool.priceFormatted || 'pool price', kind: 'pool' }
    );
  });
  const firstPool = row.plan && row.pools.findIndex((pool) => pool.dexId === row.plan.firstDexId || pool.dex === row.plan.firstDex);
  const secondPool = row.plan && row.pools.findIndex((pool) => pool.dexId === row.plan.secondDexId || pool.dex === row.plan.secondDex);
  const borrowToken = row.flashAsset === row.quote ? 'quote' : 'base';
  const otherToken = borrowToken === 'quote' ? 'base' : 'quote';
  const routePath =
    row.plan && firstPool >= 0 && secondPool >= 0
      ? ['flash', borrowToken, `pool-${firstPool}`, otherToken, `pool-${secondPool}`, borrowToken, 'flash']
      : [];
  return {
    pair: row.pair,
    status: row.statusLabel || (row.status === 'incomplete' ? 'Incomplete' : 'Evaluated'),
    nodes,
    edges,
    routePath,
    summary: `${row.pools.length} pools · ${row.plan ? `route ${row.plan.firstDex} → ${row.plan.secondDex}` : 'no executable route plan'}`,
  };
}

/**
 * Multi-hop cycle row: one token node per path entry and one pool node per hop, so the graph is
 * a ring instead of the two-pool base/quote shape.
 */
function cycleGraph(row) {
  const path = row.path;
  const nodes = [flashNode(row)];
  path.forEach((symbol, i) => {
    nodes.push({ id: `token-${i}`, label: symbol, kind: 'token', detail: `${symbol} · hop ${i + 1} of ${path.length - 1}` });
  });
  const edges = [{ from: 'flash', to: 'token-0', label: 'available liquidity', kind: 'flash' }];
  row.pools.forEach((pool, index) => {
    nodes.push(poolNode(pool, index));
    edges.push(
      { from: `token-${index}`, to: `pool-${index}`, label: `${pool.feePct ?? '—'}% fee`, kind: 'pool' },
      { from: `pool-${index}`, to: `token-${index + 1}`, label: pool.hop || pool.priceFormatted || 'pool price', kind: 'pool' }
    );
  });
  edges.push({ from: `token-${path.length - 1}`, to: 'flash', label: 'repay loan + fee', kind: 'flash' });
  const routePath = ['flash', 'token-0'];
  row.pools.forEach((pool, index) => routePath.push(`pool-${index}`, `token-${index + 1}`));
  routePath.push('flash');
  const hops = row.hops || row.pools.length;
  return {
    pair: row.pair,
    cycle: true,
    status: row.statusLabel || (row.status === 'incomplete' ? 'Incomplete' : 'Evaluated'),
    nodes,
    edges,
    routePath,
    summary: `${hops} hops · ${row.pools.length} pools · ${
      row.plan && row.plan.routeLabel ? `route ${row.plan.routeLabel}` : 'no executable route plan'
    }`,
  };
}

export function routeGraphFromScan(scan) {
  if (!scan || !Array.isArray(scan.results) || !scan.results.length) return null;
  const usable = scan.results.filter((item) => !item.failed && Array.isArray(item.pools) && item.pools.length);
  if (!usable.length) return null;
  // Prefer an executable route (pair or cycle) so the graph shows the trade that would run.
  const row = usable.find((item) => item.executable) || usable[0];
  if (row.cycle && Array.isArray(row.path) && row.path.length >= 3) return cycleGraph(row);
  return pairGraph(row);
}
