'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('Persian display copy preserves identifiers, values and scan status distinctions', async () => {
  const { translateUiText, faCopy } = await import('../app/renderer/ui-locales.mjs');
  for (const key of ['No edge', 'Scan incomplete', 'Profit before gas', 'Profitable after gas', 'Net after gas', 'Wallet', 'Activity']) {
    assert.ok(faCopy[key]);
    assert.equal(translateUiText(key, 'en'), key);
    assert.equal(translateUiText(key, 'fa'), faCopy[key]);
  }
  assert.equal(translateUiText('Profitable after gas · partial scan', 'fa'), `${faCopy['Profitable after gas']} · اسکن جزئی`);
  assert.equal(translateUiText('0x1234 · 12.345 USDC', 'fa'), '0x1234 · 12.345 USDC');
  assert.equal(translateUiText('Chain ID: 11155111', 'fa'), 'شناسهٔ زنجیره: 11155111');
  assert.equal(translateUiText('No edge · 2 pools · no executable route plan', 'fa'), `${faCopy['No edge']} · 2 استخر · بدون مسیر قابل اجرا`);
  assert.ok(translateUiText('Cumulative realised profit in USDC from 1 confirmed arbitrage, after repaying the flash loan and premium. Gas is tracked separately.', 'fa').includes('USDC'));
  // Swap watch: dynamic button/status labels must round-trip through the locale table.
  for (const key of ['Start watching', 'Stop watching', 'Watching', 'Stopped', 'Venue', 'Amount in', 'Amount out', 'Watch failed']) {
    assert.ok(faCopy[key], `missing fa copy for "${key}"`);
    assert.equal(translateUiText(key, 'en'), key);
    assert.equal(translateUiText(key, 'fa'), faCopy[key]);
  }
  // Liquidation scan: button, stage and table labels must round-trip the same way.
  for (const key of ['Run scan', 'Scanning…', 'Liquidation scan failed', 'Health factor', 'Collateral', 'Debt', 'Best repay → seize', 'Est. bonus', 'Complete', 'Connecting', 'Estimating liquidations', 'Candidates:', 'Stage:']) {
    assert.ok(faCopy[key], `missing fa copy for "${key}"`);
    assert.equal(translateUiText(key, 'en'), key);
    assert.equal(translateUiText(key, 'fa'), faCopy[key]);
  }
  // 3D scene hints shown under the route and market canvases.
  for (const key of ['Drag to orbit · scroll to zoom · click a node for details', 'Drag to orbit · scroll to zoom · click a mark for details']) {
    assert.ok(faCopy[key], `missing fa copy for "${key}"`);
    assert.equal(translateUiText(key, 'en'), key);
    assert.equal(translateUiText(key, 'fa'), faCopy[key]);
  }
  // Sniper workspace, sidebar, meta pills and settings static copy.
  for (const key of [
    'Sniper', 'Net-positive watch · manual staging', 'Opportunity sniper — net-positive after gas', 'Start sniper', 'Starting…',
    'Stop sniper', 'Detected opportunities', 'Route / pair', 'Edge', 'Stage in Trade', 'Scan-only', 'Sniper notice', 'Interval',
    'Min net after gas', 'Min edge', 'Select at least one pair to snipe.', 'Sniper interval must be from 2 to 600 seconds.',
    'Cycles:', 'Opportunities:', 'Interval:', 'Last scan:', 'Last cycle:', 'Pools:', 'Swaps:', 'Last block:', 'Failures:',
    'Gas price:', 'Flash premium:', 'With a plan:', 'Profitable after gas:', 'Profit before gas:', 'Scanned:', 'Stopped (circuit breaker)',
    'Read-only detection loop.', 'Live Base balances for your MetaMask account.', 'Preview failed', 'Native gas token', 'ERC-20 token',
    'Check MetaMask…', 'Simulating…', 'Refreshing…', 'Wrapping…', 'Waiting for MetaMask / receipt…',
    'https://… (comma-separated failover URLs)', '3D visualization of the latest live scan route data', 'Sniper opportunities',
  ]) {
    assert.ok(faCopy[key], `missing fa copy for "${key}"`);
    assert.equal(translateUiText(key, 'en'), key);
    assert.equal(translateUiText(key, 'fa'), faCopy[key]);
  }

  // Dynamic copy: interpolated values (numbers, symbols, network names, addresses) stay intact while the
  // surrounding sentence becomes Persian; English is returned untouched.
  const fa = (s) => translateUiText(s, 'fa');
  const persian = (s, ...keeps) => {
    const out = fa(s);
    assert.notEqual(out, s, `expected Persian for "${s}"`);
    assert.equal(translateUiText(s, 'en'), s);
    for (const keep of keeps) assert.ok(out.includes(keep), `"${keep}" must be preserved in "${out}"`);
    return out;
  };
  for (const raw of ['0x1234 · 12.345 USDC', '#12', 'WETH/USDC', 'BSC', '—']) assert.equal(fa(raw), raw);

  // Live scan KPI, meta, table and legend copy.
  assert.equal(persian('Base · block #123', 'Base', '123'), 'Base · بلوک #123');
  assert.equal(persian('Pool read errors: 2', '2'), 'خطاهای خواندن استخر: 2');
  assert.equal(persian('Candidates with a plan: 3', '3'), 'نامزدهای دارای مسیر: 3');
  assert.equal(persian('Main process CPU: 12.5 ms', '12.5'), 'پردازندهٔ اصلی: 12.5 ms');
  assert.equal(persian('2 read errors', '2'), '2 خطای خواندن');
  assert.equal(persian('3 saved', '3'), '3 ذخیره‌شده');
  assert.equal(persian('Completed 2 of 5 pairs · WETH/USDC · 12s elapsed.', 'WETH/USDC', '12'), '2 از 5 جفت کامل شد · WETH/USDC · 12 ثانیه گذشته.');
  assert.equal(persian('Scanning Base · completed pairs will appear independently · 3s elapsed.', 'Base'), 'در حال اسکن Base · جفت‌های تکمیل‌شده جداگانه نمایش داده می‌شوند · 3 ثانیه گذشته.');
  assert.equal(persian('Scan incomplete: 1 pair(s) failed; completed results are shown separately.', '1'), 'اسکن ناقص: 1 جفت ناموفق بود؛ نتایج تکمیل‌شده جداگانه نمایش داده می‌شوند.');
  assert.equal(
    persian('Scan complete at block 123: 1 profitable after gas, 2 profit before gas (gas paid separately), 3 with a plan, out of 5 pairs.', '123'),
    'اسکن در بلوک 123 کامل شد: 1 سودآور پس از گس، 2 سود پیش از گس (گس جداگانه پرداخت می‌شود)، 3 دارای مسیر، از 5 جفت.'
  );
  assert.equal(persian('4 pools · RPC 12 calls · 120 ms', '4', '12', '120'), '4 استخر · RPC 12 فراخوانی · 120 ms');
  assert.equal(persian('3 hops · 4 pools · RPC 12 calls', '3', '4', '12'), '3 پرش · 4 استخر · RPC 12 فراخوانی');
  assert.equal(persian('2 pools · No edge', '2'), `2 استخر · ${faCopy['No edge']}`);
  assert.equal(persian('size 1.5 WETH · premium 0.05%', '1.5 WETH', '0.05%'), 'اندازه 1.5 WETH · کارمزد 0.05%');
  assert.equal(persian('other direction (USDC): +0.2 USDC before gas', 'USDC', '+0.2'), 'جهت دیگر (USDC): +0.2 USDC پیش از گس');
  assert.equal(persian('gas 0.0001 ETH', '0.0001 ETH'), 'گس 0.0001 ETH');
  assert.equal(persian('gas paid separately in ETH', 'ETH'), 'گس جداگانه با ETH پرداخت می‌شود');
  assert.equal(persian('cap 100 WETH', '100 WETH'), 'سقف 100 WETH');
  assert.equal(persian('source: Aave V3', 'Aave V3'), 'منبع: Aave V3');
  assert.equal(persian('2 pool read errors', '2'), '2 خطای خواندن استخر');
  assert.equal(persian('2 pools · partial scan', '2'), '2 استخر · اسکن جزئی');
  assert.equal(
    persian('Dry run (WETH/USDC): route found, estimated net after gas +0.1 USDC.', 'WETH/USDC', '+0.1 USDC'),
    'شبیه‌سازی (WETH/USDC): مسیر یافت شد؛ خالص برآوردی پس از گس +0.1 USDC.'
  );
  assert.ok(persian('Dry run (WETH/USDC): route found, profit before gas +0.2 USDC; gas is paid separately in ETH.', 'WETH/USDC', '+0.2 USDC', 'ETH').includes('+0.2 USDC'));
  assert.ok(persian('Dry run (WETH/USDC): route found but it does not clear costs.', 'WETH/USDC').includes('WETH/USDC'));

  // Swap watch + liquidation dynamic copy.
  assert.equal(persian('Watching 4 pool(s) on Base — read-only.', '4', 'Base'), 'در حال پایش 4 استخر روی Base — فقط‌خواندنی.');
  assert.equal(persian('Watcher stopped (RPC failure). Press “Start watching” to retry.', 'RPC failure'), 'پایشگر متوقف شد (RPC failure). برای تلاش دوباره «شروع پایش» را بزنید.');
  assert.equal(persian('2 pool discovery warning(s): boom', '2', 'boom'), '2 هشدار یافتن استخر: boom');
  assert.equal(persian('repay 100 USDC → seize 0.05 WETH', '100 USDC', '0.05 WETH'), 'بازپرداخت 100 USDC ← توقیف 0.05 WETH');
  assert.equal(persian('repay 100 USDC → seize 0.05 WETH · eMode 1 (+2 more)', '100 USDC', '0.05 WETH', '1'), 'بازپرداخت 100 USDC ← توقیف 0.05 WETH · حالت eMode 1 (+2 مورد دیگر)');
  assert.equal(persian('3 position(s) below the health factor on Base — estimates only, nothing was sent.', '3', 'Base'), '3 موقعیت زیر عامل سلامت روی Base — فقط برآورد، چیزی ارسال نشد.');
  assert.equal(persian('No positions below the health factor on Base.', 'Base'), 'هیچ موقعیتی زیر عامل سلامت روی Base پیدا نشد.');

  // Sniper dynamic copy.
  assert.equal(persian('2 ok · 1 failed', '2', '1'), '2 موفق · 1 ناموفق');
  assert.equal(persian('4 pairs · 2 after gas · 1 over threshold · 3 new', '4', '2', '3'), '4 جفت · 2 پس از گس · 1 بالای آستانه · 3 جدید');
  assert.equal(persian('5 s', '5'), '5 ثانیه');
  assert.equal(persian('1 found', '1'), '1 یافت‌شده');
  assert.equal(persian('3 hops · WETH → USDC → WETH', '3', 'WETH', 'USDC'), '3 پرش · WETH → USDC → WETH');
  assert.ok(persian('BSC is scan-only in this build: the sniper detects and lists opportunities here, but staging into Trade is disabled. Switch the network to Base, Ethereum, Arbitrum One or Sepolia to trade.', 'BSC', 'Base', 'Sepolia').includes('BSC'));
  assert.ok(persian('A detected pair opportunity can be staged into the Trade ticket on Base. You still preview and confirm the transaction in MetaMask; nothing is sent automatically.', 'Base', 'MetaMask').includes('MetaMask'));
  assert.ok(persian('BSC is scan-only in this build; staging into Trade is disabled.', 'BSC').includes('BSC'));
  assert.equal(
    persian('Prefill the Trade ticket on Base with WETH/USDC, WETH 1 and min profit 0.01 WETH. Preview and confirm there in MetaMask.', 'Base', 'WETH/USDC', '0.01 WETH'),
    'بلیت «معامله» روی Base با WETH/USDC، WETH 1 و حداقل سود 0.01 WETH از پیش پر می‌شود. آنجا در MetaMask پیش‌نمایش و تأیید کنید.'
  );
  assert.equal(
    persian('Sniper: +0.12 USDC after gas on WETH/USDC (Base) — estimate only, nothing was sent.', '+0.12 USDC', 'WETH/USDC', 'Base'),
    'فرصت‌یاب: +0.12 USDC پس از گس روی WETH/USDC (Base) — فقط برآورد، چیزی ارسال نشد.'
  );
  assert.ok(persian('Sniper stopped after 3 consecutive failed scan cycles: RPC failure. Press “Start sniper” to retry.', '3', 'RPC failure').includes('RPC failure'));
  assert.equal(persian('Scan cycle failed (2 in a row): RPC failure', '2', 'RPC failure'), 'دورهٔ اسکن ناموفق بود (2 بار پیاپی): RPC failure');
  assert.ok(persian('Sniper stopped (circuit-breaker): RPC failure. Press “Start sniper” to retry.', 'RPC failure').includes('circuit-breaker'));
  assert.ok(persian('Sniper running on Base (WETH/USDC, WETH/USDT) — read-only detection; staging stays manual.', 'Base', 'WETH/USDC', 'WETH/USDT').includes('WETH/USDT'));
  assert.equal(
    persian('Staged WETH/USDC on Base in Trade (1 WETH, min profit 0.01). Review the ticket, preview, then confirm in MetaMask — nothing was sent.', 'WETH/USDC', 'Base', '1 WETH', '0.01'),
    'WETH/USDC روی Base در «معامله» آماده شد (1 WETH، حداقل سود 0.01). بلیت را بررسی کنید، پیش‌نمایش بگیرید و سپس در MetaMask تأیید کنید — چیزی ارسال نشد.'
  );

  // Trade workspace dynamic copy (network-aware banners, deploy/mint/wrap, P&L, history, preview/exec).
  assert.equal(persian('Switch to Base', 'Base'), 'تغییر به Base');
  assert.equal(persian('Switch MetaMask to Base', 'Base'), 'MetaMask را به Base تغییر دهید');
  assert.ok(persian('MetaMask is not on Base (chain 8453). Click "Switch to Base" first.', 'Base', '8453').includes('8453'));
  assert.equal(persian('Paid across 2 confirmed transactions (deploy, wraps, trades)', '2'), 'پرداخت‌شده در 2 تراکنش تأییدشده (استقرار، تبدیل‌ها، معاملات)');
  assert.equal(persian('Cumulative realised profit and loss chart in ETH', 'ETH'), 'نمودار سود و زیان تجمعی محقق‌شده به ETH');
  assert.equal(persian('Start: 0 ETH', 'ETH'), 'شروع: ۰ ETH');
  assert.equal(persian('Trade #2 (WETH/USDC): +0.01 USDC, cumulative +0.01 USDC', 'WETH/USDC', '+0.01 USDC'), 'معاملهٔ #2 (WETH/USDC): +0.01 USDC، تجمعی +0.01 USDC');
  assert.equal(persian('Confirm wrapping 0.05 test ETH into WETH in MetaMask.', '0.05', 'ETH', 'WETH'), 'تبدیل 0.05 ETH آزمایشی به WETH را در MetaMask تأیید کنید.');
  assert.equal(persian('Wrapped 0.05 test ETH into WETH.', '0.05', 'WETH'), '0.05 ETH آزمایشی به WETH تبدیل شد.');
  assert.ok(persian('Deploying sends one MetaMask transaction (contract creation) on Base. You need a small amount of ETH for gas. The deployment is verified on-chain (code, owner, Aave Pool and router whitelist) before it is saved.', 'Base', 'ETH').includes('Base'));
  assert.ok(persian('Pool matches Base config', 'Base').includes('Base'));
  assert.ok(persian('2 of 3 allowed', '2', '3').includes('3'));
  assert.ok(persian('Wrap 0.05 ETH → WETH', '0.05', 'WETH').includes('WETH'));
  assert.ok(persian('Mint 10,000 USDC', '10,000', 'USDC').includes('USDC'));
  assert.equal(persian('WETH flash-loan arbitrage', 'WETH'), 'آربیتراژ وام سریع WETH');
  assert.ok(persian('Borrow 1 WETH via Uniswap V2 → SushiSwap (borrow base)', '1 WETH', 'Uniswap V2', 'SushiSwap').includes('Uniswap V2'));
  assert.equal(fa('pending'), 'در انتظار');
  assert.equal(fa('Native gas token'), 'توکن بومی گس');
  assert.equal(fa('ERC-20 token'), 'توکن ERC-20');

  // 3D route graph summaries and error fallbacks.
  assert.equal(persian('No edge · 2 pools · no executable route plan', '2'), `${faCopy['No edge']} · 2 استخر · بدون مسیر قابل اجرا`);
  assert.ok(persian('Profitable after gas · partial scan · 2 pools · route Uniswap V2 → SushiSwap', 'Uniswap V2', 'SushiSwap').includes(faCopy['Profitable after gas']));
  assert.ok(persian('No edge · 3 hops · 4 pools · route WETH → USDC → WETH', 'WETH', 'USDC').startsWith(faCopy['No edge']));
  assert.ok(persian('WETH/USDC · Profitable after gas · partial scan · 2 pools · route Uniswap V2 → SushiSwap', 'WETH/USDC').includes(faCopy['Profitable after gas']));
  assert.ok(persian('WETH/USDC · No edge · 2 pools · route Uniswap V2 → SushiSwap. 3D is disabled in Settings; use the Live scan table for the exact pair data.', 'WETH/USDC').includes(faCopy['No edge']));
  assert.equal(
    persian('3D view unavailable: WebGL could not be started. The scan data remains available in Live scan.'),
    'نمای سه‌بعدی در دسترس نیست: WebGL راه‌اندازی نشد. دادهٔ اسکن در اسکن زنده همچنان در دسترس است.'
  );
  assert.ok(persian('v1.0.0 · Electron 30.0.0 · dev mode', '30.0.0').includes('حالت توسعه'));
});

test('activity filtering and CSV retain only confirmed realised profit', async () => {
  const { filterActivity, activityCsv } = await import('../app/renderer/workspace-data.mjs');
  const rows = [
    { at: '2026-01-01T00:00:00Z', type: 'arb', status: 'success', title: 'Arbitrage', profitHuman: '1,234.50', profitSymbol: 'USDC', feeHuman: '0.002', txHash: '0xabc' },
    { at: '2026-01-02T00:00:00Z', type: 'arb', status: 'pending', title: 'Pending route', profitHuman: '99', profitSymbol: 'USDC' },
  ];
  assert.deepEqual(filterActivity(rows, 'pending', 'route'), [rows[1]]);
  assert.deepEqual(filterActivity(rows, 'success', 'route'), []);
  const csv = activityCsv(rows).split('\r\n');
  assert.match(csv[1], /"1234.50","USDC","0.002"/);
  assert.doesNotMatch(csv[2], /99|USDC/);
});

test('scan sorting keeps failed and unknown gaps behind measured values', async () => {
  const { selectScanRows } = await import('../app/renderer/workspace-data.mjs');
  const rows = [{ pair: 'C/D', failed: true, priceGapPct: 90 }, { pair: 'A/B', priceGapPct: 2 },
    { pair: 'E/F', priceGapPct: null }, { pair: 'G/H', priceGapPct: 5 }];
  assert.deepEqual(selectScanRows(rows, '', 'gap').map((r) => r.pair), ['G/H', 'A/B', 'C/D', 'E/F']);
  assert.deepEqual(selectScanRows(rows, 'A/B', 'pair'), [rows[1]]);
  assert.equal(rows[0].pair, 'C/D');
});

test('virtual scan windows bound rendered rows and preserve total height', async () => {
  const { rowWindow } = await import('../app/renderer/virtual-window.mjs');
  const heights = Array(120).fill(68);
  const top = rowWindow(heights, 0, 500);
  assert.equal(top.start, 0);
  assert.ok(top.end < heights.length);
  const bottom = rowWindow(heights, 68 * 120 - 500, 500);
  assert.equal(bottom.end, 120);
  assert.equal(bottom.before + heights.slice(bottom.start, bottom.end).reduce((a, b) => a + b, 0) + bottom.after, 68 * 120);
  assert.deepEqual(rowWindow([20, 40, 30], 25, 30, 0), { start: 1, end: 2, before: 20, after: 30 });
});

test('gap grid rates only the selected route and preserves failed pairs', async () => {
  const { priceGapGrid } = await import('../app/renderer/market-visual-data.mjs');
  const grid = priceGapGrid({ results: [
    { pair: 'A/B', status: 'profitable', statusLabel: 'Profitable after gas', flashAsset: 'A', gasNetted: true,
      netAfterGasHuman: '0.2', plan: { firstDexId: 'a', secondDexId: 'b', netProfitHuman: '0.3' },
      pools: [{ dexId: 'a', dex: 'A', price: 100 }, { dexId: 'b', dex: 'B', price: 110 }, { dexId: 'c', dex: 'C', price: 105 }] },
    { pair: 'C/D', failed: true, statusLabel: 'Scan incomplete', pools: [] },
  ] });
  const cells = Object.values(grid.rows[0].cells);
  assert.equal(grid.columns.length, 3);
  assert.ok(Math.abs(cells.find((c) => c.tone === 'profitable').gapPct - 10) < 1e-8);
  assert.equal(cells.filter((c) => c.status === 'Not evaluated').length, 2);
  assert.deepEqual(grid.rows[1].cells, {});
  assert.equal(grid.rows[1].status, 'Scan incomplete');
});

test('depth samples use raw V2 reserves and leave V3 unavailable', async () => {
  const { liquidityDepth } = await import('../app/renderer/market-visual-data.mjs');
  const [v2, v3, missing] = liquidityDepth({ results: [{ pair: 'A/B', base: 'A', quote: 'B', pools: [
    { dex: 'V2', version: 2, reserveXRaw: '1000000000', reserveYRaw: '2000000000', feeBps: 30 },
    { dex: 'V3', version: 3 }, { dex: 'Unknown', version: 2 },
  ] }] });
  assert.equal(v2.samples.length, 12);
  assert.equal(v2.samples[0].inputRaw, '1000000');
  assert.ok(v2.samples[5].impactPct > v2.samples[0].impactPct);
  assert.match(v3.reason, /V3 tick/);
  assert.match(missing.reason, /unavailable/);
});
