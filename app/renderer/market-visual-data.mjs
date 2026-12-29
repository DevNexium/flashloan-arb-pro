// Visualization adapters. Inputs are the latest scan snapshot; absent fields remain unavailable.
const poolKey = (p) => String(p.dexId || p.dex || '');
const poolLabel = (p) => String(p.dex || p.dexId || '');
const matches = (p, id, label) => Boolean((id && p.dexId === id) || (label && p.dex === label));

export function priceGapGrid(scan) {
  const columns = new Map();
  const rows = [];
  for (const result of Array.isArray(scan?.results) ? scan.results : []) {
    const cells = {};
    // A multi-hop cycle mixes pools from different pairs, so a base/quote price gap is meaningless.
    if (result.cycle) {
      rows.push({ pair: result.pair, status: result.statusLabel || 'Multi-hop', cells });
      continue;
    }
    const pools = !result.failed && Array.isArray(result.pools) ? result.pools : [];
    for (let i = 0; i < pools.length; i++) for (let j = i + 1; j < pools.length; j++) {
      const pair = [pools[i], pools[j]].sort((a, b) => poolKey(a).localeCompare(poolKey(b)));
      const [a, b] = pair;
      const ka = poolKey(a), kb = poolKey(b), pa = Number(a.price), pb = Number(b.price);
      if (!ka || !kb || ka === kb || !Number.isFinite(pa) || !Number.isFinite(pb) || pa <= 0 || pb <= 0) continue;
      const key = JSON.stringify([ka, kb]);
      columns.set(key, `${poolLabel(a)} / ${poolLabel(b)}`);
      const plan = result.plan;
      const selected = Boolean(plan && ((matches(a, plan.firstDexId, plan.firstDex) && matches(b, plan.secondDexId, plan.secondDex)) ||
        (matches(b, plan.firstDexId, plan.firstDex) && matches(a, plan.secondDexId, plan.secondDex))));
      cells[key] = { gapPct: (Math.max(pa, pb) / Math.min(pa, pb) - 1) * 100,
        prices: [String(a.price), String(b.price)], venues: [poolLabel(a), poolLabel(b)],
        status: selected ? result.statusLabel : 'Not evaluated', tone: selected ? result.status : 'unrated',
        beforeGas: selected ? plan.netProfitHuman ?? null : null,
        afterGas: selected && result.gasNetted ? result.netAfterGasHuman ?? null : null,
        asset: selected ? result.flashAsset || '' : '' };
    }
    rows.push({ pair: result.pair, status: result.statusLabel || (result.failed ? 'Scan incomplete' : 'Not evaluated'), cells });
  }
  return { columns: [...columns].map(([key, label]) => ({ key, label })).sort((a, b) => a.label.localeCompare(b.label)), rows };
}

export function liquidityDepth(scan) {
  const pools = [];
  for (const [ri, row] of (Array.isArray(scan?.results) ? scan.results : []).entries()) {
    if (row.failed) continue;
    for (const [pi, pool] of (row.pools || []).entries()) {
      const item = { id: `${ri}:${pi}`, label: `${row.pair} · ${poolLabel(pool)}`, samples: [], reason: null };
      try {
        if (pool.version === 3) throw new Error('V3 tick liquidity is unavailable in this snapshot.');
        if (pool.reserveXRaw == null || pool.reserveYRaw == null || pool.feeBps == null) throw new Error('Pool reserves or fee are unavailable.');
        const x = BigInt(pool.reserveXRaw), y = BigInt(pool.reserveYRaw), fee = BigInt(pool.feeBps);
        if (x <= 0n || y <= 0n || fee < 0n || fee >= 10000n) throw new Error('Pool reserves or fee are unavailable.');
        for (const [direction, inputReserve, outputReserve] of [[`${pool.tokenX || row.base} → ${pool.tokenY || row.quote}`, x, y], [`${pool.tokenY || row.quote} → ${pool.tokenX || row.base}`, y, x]]) {
          for (const bps of [10, 50, 100, 200, 500, 1000]) {
            const input = inputReserve * BigInt(bps) / 10000n;
            const output = input * (10000n - fee) * outputReserve / (inputReserve * 10000n + input * (10000n - fee));
            if (!input || !output) continue;
            const ratio = output * inputReserve * 10000n * 1000000n / (input * outputReserve * (10000n - fee));
            item.samples.push({ direction, reserveBps: bps, inputRaw: String(input), outputRaw: String(output), impactPct: (1000000 - Number(ratio)) / 10000 });
          }
        }
        if (!item.samples.length) item.reason = 'Pool reserves are too small for the sampled sizes.';
      } catch (error) { item.reason = error.message || 'Pool reserves or fee are unavailable.'; }
      pools.push(item);
    }
  }
  return pools;
}
