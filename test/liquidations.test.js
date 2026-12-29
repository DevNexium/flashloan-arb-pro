'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const {
  SUPPLY_TOPIC,
  BORROW_TOPIC,
  WITHDRAW_TOPIC,
  REPAY_TOPIC,
  LIQUIDATION_TOPIC,
  ACTIVITY_TOPICS,
  OWNER_TOPIC_INDEX,
  EMODE_IFACE,
  CAVEATS,
  decodeReserveConfigBitmap,
  decodeUserConfigBitmap,
  percentMul,
  percentDiv,
  computeLiquidationEstimate,
  parseHealthFactor,
  discoverOwners,
  scanLiquidations,
} = require('../src/liquidations');

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------
function topicPad(address) {
  // real log topics are 32-byte left-padded hex strings
  return '0x' + String(address).toLowerCase().slice(2).padStart(64, '0');
}

function reserveBitmap({
  ltv,
  threshold,
  bonus,
  decimals,
  active = true,
  frozen = false,
  borrowing = true,
  paused = false,
  reserveFactor = 0,
  protocolFee = 0,
  eMode = 0,
}) {
  let b = BigInt(ltv);
  b |= BigInt(threshold) << 16n;
  b |= BigInt(bonus) << 32n;
  b |= BigInt(decimals) << 48n;
  if (active) b |= 1n << 56n;
  if (frozen) b |= 1n << 57n;
  if (borrowing) b |= 1n << 58n;
  if (paused) b |= 1n << 60n;
  b |= BigInt(reserveFactor) << 64n;
  b |= BigInt(protocolFee) << 152n;
  b |= BigInt(eMode) << 168n;
  return b;
}

test('decodeReserveConfigBitmap matches the live Base WETH golden vector', () => {
  // Raw Pool.getConfiguration(WETH) on Base, captured live (~block 73,576,xxx).
  const golden = 0x100000000000000000000103e800001e84800001731805dc8512290420d01fa4n;
  const cfg = decodeReserveConfigBitmap(golden);
  assert.equal(cfg.ltv, 8100);
  assert.equal(cfg.liquidationThreshold, 8400);
  assert.equal(cfg.liquidationBonus, 10500);
  assert.equal(cfg.decimals, 18);
  assert.equal(cfg.active, true);
  assert.equal(cfg.frozen, false);
  assert.equal(cfg.borrowingEnabled, true);
  assert.equal(cfg.paused, false);
  assert.equal(cfg.reserveFactor, 1500);
  assert.equal(cfg.liquidationProtocolFee, 1000);
  assert.equal(cfg.eModeCategory, 1);
});

test('decodeReserveConfigBitmap round-trips a constructed bitmap', () => {
  const bitmap = reserveBitmap({
    ltv: 0,
    threshold: 7800,
    bonus: 10450,
    decimals: 6,
    reserveFactor: 1000,
    protocolFee: 2000,
    eMode: 0,
    borrowing: true,
  });
  const cfg = decodeReserveConfigBitmap(bitmap);
  assert.deepEqual(cfg, {
    ltv: 0,
    liquidationThreshold: 7800,
    liquidationBonus: 10450,
    decimals: 6,
    active: true,
    frozen: false,
    borrowingEnabled: true,
    paused: false,
    reserveFactor: 1000,
    liquidationProtocolFee: 2000,
    eModeCategory: 0,
  });
});

test('decodeUserConfigBitmap reads bit pairs per reserve index', () => {
  // borrowing reserve 4 (bit 8) + collateral reserves 0 and 6 (bits 1 and 13)
  const data = (1n << 8n) | (1n << 1n) | (1n << 13n);
  assert.deepEqual(decodeUserConfigBitmap(data), { borrowing: [4], collateral: [0, 6] });
  assert.deepEqual(decodeUserConfigBitmap(0n), { borrowing: [], collateral: [] });
});

test('percentMul/percentDiv use Aave half-up rounding', () => {
  assert.equal(percentMul(100n, 5000n), 50n);
  assert.equal(percentMul(1n, 5000n), 1n); // floor would be 0
  assert.equal(percentDiv(100n, 5000n), 200n);
  assert.equal(percentDiv(1n, 5000n), 2n); // floor would be 0
  assert.equal(percentMul(1050000000000000000n, 10500n), 1102500000000000000n);
});

test('parseHealthFactor converts decimal strings exactly and rejects junk', () => {
  assert.equal(parseHealthFactor('1'), 10n ** 18n);
  assert.equal(parseHealthFactor('1.05'), 1050000000000000000n);
  assert.equal(parseHealthFactor(0.95), 950000000000000000n);
  assert.throws(() => parseHealthFactor('abc'), /positive number/);
  assert.throws(() => parseHealthFactor('-1'), /positive number/);
  assert.throws(() => parseHealthFactor('0'), /between 0 and 1000/);
});

// ---------------------------------------------------------------------------
// computeLiquidationEstimate (LiquidationLogic math)
// ---------------------------------------------------------------------------
const WETH_PRICE = 2000n * 10n ** 8n;
const USDC_PRICE = 1n * 10n ** 8n;

test('estimate: HF <= 0.95 uses a 100% close factor and computes bonus minus fee', () => {
  const est = computeLiquidationEstimate({
    healthFactorE18: 900000000000000000n,
    totalDebtBase: 1000n * 10n ** 8n,
    debt: { balance: 1000n * 10n ** 6n, decimals: 6, priceUsd: USDC_PRICE },
    collateral: { balance: 10n ** 18n, decimals: 18, priceUsd: WETH_PRICE },
    liquidationBonusBps: 10500n,
    protocolFeeBps: 1000n,
  });
  assert.equal(est.closeFactorBps, 10000);
  assert.equal(est.debtToCover, 1000n * 10n ** 6n); // full debt, capped by balance
  assert.equal(est.seizedCollateral, 525000000000000000n); // 0.5 * 1.05
  assert.equal(est.bonusCollateral, 25000000000000000n); // 0.025 WETH
  assert.equal(est.protocolFee, 2500000000000000n);
  assert.equal(est.debtToCoverUsd, 1000);
  assert.equal(est.bonusUsd, 50); // 0.025 WETH * $2000
  assert.equal(est.protocolFeeUsd, 5);
  assert.equal(est.estimatedBonusUsd, 45);
});

test('estimate: HF > 0.95 halves the liquidatable debt (50% close factor)', () => {
  const est = computeLiquidationEstimate({
    healthFactorE18: 960000000000000000n,
    totalDebtBase: 1000n * 10n ** 8n,
    debt: { balance: 1000n * 10n ** 6n, decimals: 6, priceUsd: USDC_PRICE },
    collateral: { balance: 10n ** 18n, decimals: 18, priceUsd: WETH_PRICE },
    liquidationBonusBps: 10500n,
    protocolFeeBps: 1000n,
  });
  assert.equal(est.closeFactorBps, 5000);
  assert.equal(est.debtToCover, 500n * 10n ** 6n);
  assert.equal(est.seizedCollateral, 262500000000000000n); // 0.25 * 1.05
  assert.equal(est.bonusUsd, 25);
  assert.equal(est.protocolFeeUsd, 2.5);
  assert.equal(est.estimatedBonusUsd, 22.5);
});

test('estimate: shrinks the repay when the collateral balance caps the seizure', () => {
  const est = computeLiquidationEstimate({
    healthFactorE18: 900000000000000000n,
    totalDebtBase: 1000n * 10n ** 8n,
    debt: { balance: 1000n * 10n ** 6n, decimals: 6, priceUsd: USDC_PRICE },
    collateral: { balance: 10n ** 17n, decimals: 18, priceUsd: WETH_PRICE }, // 0.1 WETH
    liquidationBonusBps: 10500n,
    protocolFeeBps: 1000n,
  });
  assert.equal(est.seizedCollateral, 10n ** 17n); // capped by balance
  // repay = value(0.1 WETH) / 1.05 = 190.476190 USDC (half-up)
  assert.equal(est.debtToCover, 190476190n);
  assert.equal(est.bonusCollateral, 4761904761904762n);
  assert.equal(est.estimatedBonusUsd, 8.57); // bonus $9.52 - protocol fee $0.95
});

test('estimate: returns null for structurally impossible pairs', () => {
  const base = {
    healthFactorE18: 900000000000000000n,
    totalDebtBase: 1000n * 10n ** 8n,
    liquidationBonusBps: 10500n,
    protocolFeeBps: 1000n,
  };
  assert.equal(
    computeLiquidationEstimate({
      ...base,
      debt: { balance: 0n, decimals: 6, priceUsd: USDC_PRICE },
      collateral: { balance: 10n ** 18n, decimals: 18, priceUsd: WETH_PRICE },
    }),
    null
  );
  assert.equal(
    computeLiquidationEstimate({
      ...base,
      debt: { balance: 1000n * 10n ** 6n, decimals: 6, priceUsd: 0n },
      collateral: { balance: 10n ** 18n, decimals: 18, priceUsd: WETH_PRICE },
    }),
    null
  );
});

// ---------------------------------------------------------------------------
// Event topics / owner extraction
// ---------------------------------------------------------------------------
test('event topics are the canonical Aave V3 signatures', () => {
  assert.equal(SUPPLY_TOPIC, ethers.id('Supply(address,address,address,uint256,uint16)'));
  assert.equal(BORROW_TOPIC, ethers.id('Borrow(address,address,address,uint256,uint8,uint256,uint16)'));
  assert.equal(WITHDRAW_TOPIC, ethers.id('Withdraw(address,address,address,uint256)'));
  assert.equal(REPAY_TOPIC, ethers.id('Repay(address,address,address,uint256,bool)'));
  assert.equal(LIQUIDATION_TOPIC, ethers.id('LiquidationCall(address,address,address,uint256,uint256,address,bool)'));
  assert.equal(ACTIVITY_TOPICS.length, 5);
  // owner topic positions (indexed args) per event
  assert.equal(OWNER_TOPIC_INDEX[SUPPLY_TOPIC], 2);
  assert.equal(OWNER_TOPIC_INDEX[BORROW_TOPIC], 2);
  assert.equal(OWNER_TOPIC_INDEX[WITHDRAW_TOPIC], 2);
  assert.equal(OWNER_TOPIC_INDEX[REPAY_TOPIC], 2);
  assert.equal(OWNER_TOPIC_INDEX[LIQUIDATION_TOPIC], 3);
});

test('EMODE_IFACE decodes the deployed struct layout (raw golden bytes)', () => {
  // Raw eth_call return of getEModeCategoryData(1) on Base, captured live:
  // outer offset, then (ltv 9000, threshold 9300, bonus 10200, priceSource 0x0,
  // label "ETH correlated").
  const raw =
    '0x' +
    '0000000000000000000000000000000000000000000000000000000000000020' +
    '0000000000000000000000000000000000000000000000000000000000002328' +
    '0000000000000000000000000000000000000000000000000000000000002454' +
    '00000000000000000000000000000000000000000000000000000000000027d8' +
    '0000000000000000000000000000000000000000000000000000000000000000' +
    '00000000000000000000000000000000000000000000000000000000000000a0' +
    '000000000000000000000000000000000000000000000000000000000000000e' +
    '45544820636f7272656c61746564000000000000000000000000000000000000';
  const decoded = EMODE_IFACE.decodeFunctionResult('getEModeCategoryData', raw)[0];
  assert.equal(Number(decoded.ltv), 9000);
  assert.equal(Number(decoded.liquidationThreshold), 9300);
  assert.equal(Number(decoded.liquidationBonus), 10200);
  assert.equal(String(decoded.priceSource), ethers.ZeroAddress);
  assert.equal(String(decoded.label), 'ETH correlated');
});

// ---------------------------------------------------------------------------
// discoverOwners with a scripted provider
// ---------------------------------------------------------------------------
function activityLog(topic, ownerTopicIndex, owner, blockNumber, logIndex = 0) {
  const topics = [topic, ethers.ZeroAddress, ethers.ZeroAddress, ethers.ZeroAddress];
  topics[ownerTopicIndex] = topicPad(owner);
  return { topics, blockNumber, logIndex, transactionHash: `0x${'ab'.repeat(32)}` };
}

test('discoverOwners extracts owners from every event type and tracks recency', async () => {
  const userA = '0x' + 'aa'.repeat(20);
  const userB = '0x' + 'bb'.repeat(20);
  const userC = '0x' + 'cc'.repeat(20);
  const logs = [
    activityLog(SUPPLY_TOPIC, 2, userA, 100),
    activityLog(BORROW_TOPIC, 2, userB, 150),
    activityLog(WITHDRAW_TOPIC, 2, userA, 160),
    activityLog(REPAY_TOPIC, 2, userC, 170),
    activityLog(LIQUIDATION_TOPIC, 3, userB, 180),
    activityLog(BORROW_TOPIC, 2, userA, 190), // recency update for A
  ];
  const provider = {
    async getLogs(filter) {
      return logs.filter((l) => l.blockNumber >= filter.fromBlock && l.blockNumber <= filter.toBlock);
    },
  };
  const errors = [];
  const { owners, events } = await discoverOwners({
    provider,
    pool: '0x' + '11'.repeat(20),
    fromBlock: 90,
    toBlock: 200,
    maxBlockRange: 50,
    errors,
  });
  assert.equal(events, 6);
  assert.equal(owners.size, 3);
  assert.equal(owners.get(userA), 190);
  assert.equal(owners.get(userB), 180);
  assert.equal(owners.get(userC), 170);
  assert.equal(errors.length, 0);
});

test('discoverOwners records chunk failures but keeps scanning, and throws when every chunk fails', async () => {
  const userA = '0x' + 'aa'.repeat(20);
  let calls = 0;
  const flaky = {
    async getLogs(filter) {
      calls += 1;
      if (filter.fromBlock === 100) throw new Error('range not available');
      return [activityLog(BORROW_TOPIC, 2, userA, filter.toBlock)];
    },
  };
  const errors = [];
  const { owners } = await discoverOwners({ provider: flaky, pool: '0x' + '11'.repeat(20), fromBlock: 100, toBlock: 199, maxBlockRange: 50, errors });
  assert.equal(owners.size, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].stage, 'discover');
  assert.match(errors[0].message, /range not available/);

  const dead = { async getLogs() { throw new Error('rpc down'); } };
  await assert.rejects(
    discoverOwners({ provider: dead, pool: '0x' + '11'.repeat(20), fromBlock: 1, toBlock: 10, maxBlockRange: 5, errors: [] }),
    /Activity log scan failed/
  );
  assert.equal(calls, 2);
});

// ---------------------------------------------------------------------------
// scanLiquidations end-to-end with a fake Aave provider
// ---------------------------------------------------------------------------
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const AGG3_SELECTOR = ethers.id('aggregate3((address,bool,bytes)[])').slice(0, 10);

const BASE_POOL = '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5';
const BASE_PROVIDER = '0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D';
const DATA_PROVIDER = '0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A';
const ORACLE = '0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156';
// asset fixtures are keyed by lowercase address (the module lowercases reserves)
const WETH = '0x4200000000000000000000000000000000000006';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const CBBTC = '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf';

const USER_UNDERWATER = '0x5529e0608cfc0cab5bb86b59cba7e88f0f66dfef';
const USER_HEALTHY = '0xfb606edcbad9c10cf931e54f03e85b4370e8c726';

const POOL_IFACE = new ethers.Interface([
  'function getUserAccountData(address user) view returns (uint256, uint256, uint256, uint256, uint256, uint256)',
  'function getUserConfiguration(address user) view returns (uint256)',
  'function getUserEMode(address user) view returns (uint256)',
  'function getConfiguration(address asset) view returns (uint256)',
  'function getReservesList() view returns (address[])',
]);
const PROVIDER_IFACE = new ethers.Interface([
  'function getPoolDataProvider() view returns (address)',
  'function getPriceOracle() view returns (address)',
]);
const DP_IFACE = new ethers.Interface(['function getReserveTokensAddresses(address asset) view returns (address, address, address)']);
const ORACLE_IFACE = new ethers.Interface(['function getAssetPrice(address asset) view returns (uint256)']);
const ERC20_IFACE = new ethers.Interface([
  'function balanceOf(address) view returns (uint256)',
  'function symbol() view returns (string)',
]);
const IFACES = [POOL_IFACE, PROVIDER_IFACE, DP_IFACE, ORACLE_IFACE, ERC20_IFACE, EMODE_IFACE];

const WETH_BITMAP = reserveBitmap({ ltv: 8100, threshold: 8400, bonus: 10500, decimals: 18, reserveFactor: 1500, protocolFee: 1000, eMode: 1 });
const USDC_BITMAP = reserveBitmap({ ltv: 0, threshold: 7800, bonus: 10500, decimals: 6, reserveFactor: 1000, protocolFee: 1000, eMode: 0 });
const CBBTC_BITMAP = reserveBitmap({ ltv: 7300, threshold: 7900, bonus: 10650, decimals: 8, reserveFactor: 2000, protocolFee: 1000, eMode: 1 });

const A_TOKEN_WETH = '0x' + 'a1'.repeat(20);
const VAR_DEBT_USDC = '0x' + 'a2'.repeat(20);
const A_TOKEN_USDC = '0x' + 'a3'.repeat(20);
const VAR_DEBT_WETH = '0x' + 'a4'.repeat(20);
const A_TOKEN_CBBTC = '0x' + 'a5'.repeat(20);
const VAR_DEBT_CBBTC = '0x' + 'a6'.repeat(20);

/** Fake provider that answers Aave reads from fixtures (through real multicall). */
function fakeAaveProvider({ head = 73576000, logs = [], accounts, eModeCategories = {}, balances, symbols = {}, onCall } = {}) {
  const calls = [];
  const logFilters = [];

  async function respond(to, data) {
    const selector = data.slice(0, 10);
    let parsed = null;
    for (const iface of IFACES) {
      try {
        parsed = iface.parseTransaction({ data });
        if (parsed) break;
      } catch {
        /* try next */
      }
    }
    if (!parsed) throw new Error(`no handler for selector ${selector} on ${to}`);
    const { name, args } = parsed;
    const key = `${name}(${args.map((a) => String(a)).join(',')})`;

    if (name === 'getPoolDataProvider') return PROVIDER_IFACE.encodeFunctionResult(name, [DATA_PROVIDER]);
    if (name === 'getPriceOracle') return PROVIDER_IFACE.encodeFunctionResult(name, [ORACLE]);
    if (name === 'getReservesList') return POOL_IFACE.encodeFunctionResult(name, [[WETH, USDC, CBBTC]]);
    if (name === 'getUserAccountData') {
      const fixture = accounts[String(args[0]).toLowerCase()];
      if (!fixture) throw new Error('unknown user');
      return POOL_IFACE.encodeFunctionResult(name, [
        fixture.collateralBase,
        fixture.debtBase,
        fixture.availableBorrows || 0n,
        fixture.threshold || 8400,
        fixture.ltv || 8100,
        fixture.healthFactor,
      ]);
    }
    if (name === 'getUserConfiguration') {
      const fixture = accounts[String(args[0]).toLowerCase()];
      if (!fixture) throw new Error('unknown user');
      return POOL_IFACE.encodeFunctionResult(name, [fixture.userConfig]);
    }
    if (name === 'getUserEMode') {
      const fixture = accounts[String(args[0]).toLowerCase()];
      if (!fixture) throw new Error('unknown user');
      return POOL_IFACE.encodeFunctionResult(name, [fixture.eMode || 0]);
    }
    if (name === 'getConfiguration') {
      const asset = String(args[0]).toLowerCase();
      const bitmap = { [WETH]: WETH_BITMAP, [USDC]: USDC_BITMAP, [CBBTC]: CBBTC_BITMAP }[asset];
      if (bitmap === undefined) throw new Error('unknown asset');
      return POOL_IFACE.encodeFunctionResult(name, [bitmap]);
    }
    if (name === 'getReserveTokensAddresses') {
      const asset = String(args[0]).toLowerCase();
      const table = {
        [WETH]: [A_TOKEN_WETH, ethers.ZeroAddress, VAR_DEBT_WETH],
        [USDC]: [A_TOKEN_USDC, ethers.ZeroAddress, VAR_DEBT_USDC],
        [CBBTC]: [A_TOKEN_CBBTC, ethers.ZeroAddress, VAR_DEBT_CBBTC],
      }[asset];
      if (!table) throw new Error('unknown asset');
      return DP_IFACE.encodeFunctionResult(name, table);
    }
    if (name === 'getAssetPrice') {
      const asset = String(args[0]).toLowerCase();
      const price = { [WETH]: WETH_PRICE, [USDC]: USDC_PRICE, [CBBTC]: 80000n * 10n ** 8n }[asset];
      if (price === undefined) throw new Error('unknown asset');
      return ORACLE_IFACE.encodeFunctionResult(name, [price]);
    }
    if (name === 'getEModeCategoryData') {
      const id = Number(args[0]);
      const cat = eModeCategories[id];
      if (!cat) throw new Error('unknown eMode category');
      return EMODE_IFACE.encodeFunctionResult(name, [[cat.ltv, cat.threshold, cat.bonus, cat.priceSource || ethers.ZeroAddress, cat.label || '']]);
    }
    if (name === 'balanceOf') {
      const slot = `${to.toLowerCase()}|${String(args[0]).toLowerCase()}`;
      const value = balances[slot];
      if (value === undefined) throw new Error(`no balance fixture for ${slot}`);
      return ERC20_IFACE.encodeFunctionResult(name, [value]);
    }
    if (name === 'symbol') {
      const symbol = symbols[String(to).toLowerCase()];
      if (!symbol) throw new Error('no symbol fixture');
      return ERC20_IFACE.encodeFunctionResult(name, [symbol]);
    }
    throw new Error(`unhandled method ${name} (${key})`);
  }

  const provider = {
    async getBlockNumber() {
      return head;
    },
    async getLogs(filter) {
      logFilters.push(filter);
      if (typeof logs === 'function') return logs(filter);
      return logs.filter(
        (l) => l.blockNumber >= filter.fromBlock && l.blockNumber <= filter.toBlock && String(l.address).toLowerCase() === String(filter.address).toLowerCase()
      );
    },
    async call(transaction) {
      calls.push({ to: transaction.to, data: transaction.data, blockTag: transaction.blockTag });
      if (typeof onCall === 'function') onCall(transaction);
      const data = String(transaction.data || '0x');
      const coder = ethers.AbiCoder.defaultAbiCoder();
      if (data.startsWith(AGG3_SELECTOR)) {
        const [list] = coder.decode(['(address target,bool allowFailure,bytes callData)[]'], '0x' + data.slice(10));
        const results = [];
        for (const entry of list) {
          try {
            results.push([true, await respond(String(entry.target), String(entry.callData))]);
          } catch {
            results.push([false, '0x']);
          }
        }
        return coder.encode(['(bool,bytes)[]'], [results]);
      }
      return respond(String(transaction.to), data);
    },
  };
  provider.calls = calls;
  provider.logFilters = logFilters;
  return provider;
}

function supplyLog(owner, blockNumber) {
  return {
    address: BASE_POOL,
    topics: [SUPPLY_TOPIC, topicPad(WETH), topicPad(owner), ethers.ZeroAddress],
    blockNumber,
    logIndex: 0,
    transactionHash: `0x${'cd'.repeat(32)}`,
  };
}

const BASE_ACCOUNTS = {
  [USER_UNDERWATER.toLowerCase()]: {
    collateralBase: 80000000000n, // $800
    debtBase: 78000000000n, // $780
    healthFactor: 980000000000000000n, // 0.98
    userConfig: (1n << 1n) | (1n << 2n), // collateral idx 0 (WETH), borrowing idx 1 (USDC)
    eMode: 0,
  },
  [USER_HEALTHY.toLowerCase()]: {
    collateralBase: 50000000000n,
    debtBase: 10000000000n,
    healthFactor: 1600000000000000000n, // 1.60 - filtered out
    userConfig: (1n << 1n) | (1n << 2n),
    eMode: 0,
  },
};

const BASE_BALANCES = {
  [`${A_TOKEN_WETH}|${USER_UNDERWATER.toLowerCase()}`]: 10n ** 18n,
  [`${VAR_DEBT_USDC}|${USER_UNDERWATER.toLowerCase()}`]: 750n * 10n ** 6n,
  [`${A_TOKEN_USDC}|${USER_UNDERWATER.toLowerCase()}`]: 0n,
  [`${VAR_DEBT_WETH}|${USER_UNDERWATER.toLowerCase()}`]: 0n,
  [`${A_TOKEN_CBBTC}|${USER_UNDERWATER.toLowerCase()}`]: 0n,
  [`${VAR_DEBT_CBBTC}|${USER_UNDERWATER.toLowerCase()}`]: 0n,
  [`${A_TOKEN_WETH}|${USER_HEALTHY.toLowerCase()}`]: 10n ** 18n,
  [`${VAR_DEBT_USDC}|${USER_HEALTHY.toLowerCase()}`]: 10n * 10n ** 6n,
  [`${A_TOKEN_USDC}|${USER_HEALTHY.toLowerCase()}`]: 0n,
  [`${VAR_DEBT_WETH}|${USER_HEALTHY.toLowerCase()}`]: 0n,
  [`${A_TOKEN_CBBTC}|${USER_HEALTHY.toLowerCase()}`]: 0n,
  [`${VAR_DEBT_CBBTC}|${USER_HEALTHY.toLowerCase()}`]: 0n,
};

test('scanLiquidations: discovery -> HF filter -> pair estimate, pinned to the scan block', async () => {
  const provider = fakeAaveProvider({
    logs: [supplyLog(USER_UNDERWATER, 73575900), supplyLog(USER_HEALTHY, 73575950)],
    accounts: BASE_ACCOUNTS,
    balances: BASE_BALANCES,
  });
  const result = await scanLiquidations({ networkName: 'base', provider, windowBlocks: 1000 });

  assert.equal(result.network, 'base');
  assert.equal(result.blockNumber, 73576000);
  assert.deepEqual(result.range, { fromBlock: 73575001, toBlock: 73576000 });
  assert.equal(result.candidates, 2);
  assert.equal(result.discovery.events, 2);
  assert.equal(result.positions.length, 1);

  const position = result.positions[0];
  assert.equal(position.user, ethers.getAddress(USER_UNDERWATER));
  assert.equal(position.healthFactor, 0.98);
  assert.equal(position.totalCollateralUsd, 800);
  assert.equal(position.totalDebtUsd, 780);
  assert.equal(position.eModeCategory, 0);
  assert.equal(position.pairs.length, 1);

  const pair = position.pairs[0];
  assert.equal(pair.debt.symbol, 'USDC');
  assert.equal(pair.collateral.symbol, 'WETH');
  assert.equal(pair.closeFactorBps, 5000); // HF 0.98 > 0.95
  assert.equal(pair.debtToCover, String(390n * 10n ** 6n)); // 50% of $780
  assert.equal(pair.seizedCollateral, String(204750000000000000n)); // 0.195 * 1.05
  assert.equal(pair.bonusUsd, 19.5);
  assert.equal(pair.protocolFeeUsd, 1.95);
  assert.equal(pair.estimatedBonusUsd, 17.55);
  assert.equal(pair.eModeBonusApplied, false);

  // caveats are always attached
  assert.ok(Array.isArray(result.caveats) && result.caveats.length >= 5);
  assert.ok(result.caveats.some((c) => /never sends transactions/.test(c)));

  // every eth_call was pinned to the scan block
  assert.ok(provider.calls.length > 0);
  const expectedTag = ethers.toQuantity(73576000n);
  for (const call of provider.calls) assert.equal(call.blockTag, expectedTag);

  // discovery used the configured pool address and the OR'd topic list
  assert.equal(provider.logFilters.length, 1);
  assert.equal(String(provider.logFilters[0].address).toLowerCase(), BASE_POOL.toLowerCase());
  assert.deepEqual(provider.logFilters[0].topics, [ACTIVITY_TOPICS]);
});

test('scanLiquidations: explicit --user mode never touches eth_getLogs', async () => {
  const provider = fakeAaveProvider({
    logs: () => {
      throw new Error('getLogs must not be called in --user mode');
    },
    accounts: BASE_ACCOUNTS,
    balances: BASE_BALANCES,
  });
  const result = await scanLiquidations({ networkName: 'base', provider, user: USER_UNDERWATER });
  assert.equal(provider.logFilters.length, 0);
  assert.equal(result.candidates, 1);
  assert.equal(result.discovery, null);
  assert.equal(result.positions.length, 1);
  assert.equal(result.positions[0].healthFactor, 0.98);
});

test('scanLiquidations: invalid --user address fails fast', async () => {
  const provider = fakeAaveProvider({ accounts: {}, balances: {} });
  await assert.rejects(scanLiquidations({ networkName: 'base', provider, user: 'not-an-address' }), /Invalid account address/);
});

test('scanLiquidations: healthy accounts produce an empty result, not an error', async () => {
  const provider = fakeAaveProvider({
    logs: [supplyLog(USER_HEALTHY, 73575950)],
    accounts: BASE_ACCOUNTS,
    balances: BASE_BALANCES,
  });
  const result = await scanLiquidations({ networkName: 'base', provider, windowBlocks: 1000 });
  assert.equal(result.candidates, 1);
  assert.equal(result.positions.length, 0);
  assert.equal(result.errors.length, 0);
});

test('scanLiquidations: no activity in the window returns cleanly', async () => {
  const provider = fakeAaveProvider({ logs: [], accounts: {}, balances: {} });
  const result = await scanLiquidations({ networkName: 'base', provider, windowBlocks: 100 });
  assert.equal(result.candidates, 0);
  assert.deepEqual(result.positions, []);
  assert.equal(result.discovery.events, 0);
});

test('scanLiquidations: respects --min-hf (at-risk accounts included)', async () => {
  const provider = fakeAaveProvider({
    logs: [supplyLog(USER_HEALTHY, 73575950)],
    accounts: BASE_ACCOUNTS,
    balances: BASE_BALANCES,
  });
  const result = await scanLiquidations({ networkName: 'base', provider, windowBlocks: 1000, minHealthFactor: '1.7' });
  assert.equal(result.positions.length, 1);
  assert.equal(result.positions[0].healthFactor, 1.6);
});

test('scanLiquidations: eMode bonus applies and waives the protocol fee', async () => {
  const emodeUser = '0x' + '77'.repeat(20);
  const accounts = {
    [emodeUser]: {
      collateralBase: 80000000000n,
      debtBase: 78000000000n,
      healthFactor: 980000000000000000n,
      userConfig: (1n << 1n) | (1n << 2n),
      eMode: 1,
    },
  };
  const balances = {
    [`${A_TOKEN_WETH}|${emodeUser}`]: 10n ** 18n,
    [`${VAR_DEBT_USDC}|${emodeUser}`]: 750n * 10n ** 6n,
    [`${A_TOKEN_USDC}|${emodeUser}`]: 0n,
    [`${VAR_DEBT_WETH}|${emodeUser}`]: 0n,
    [`${A_TOKEN_CBBTC}|${emodeUser}`]: 0n,
    [`${VAR_DEBT_CBBTC}|${emodeUser}`]: 0n,
  };
  const provider = fakeAaveProvider({
    logs: [supplyLog(emodeUser, 73575900)],
    accounts,
    balances,
    eModeCategories: { 1: { ltv: 9000, threshold: 9300, bonus: 10200, priceSource: ethers.ZeroAddress, label: 'ETH correlated' } },
  });
  const result = await scanLiquidations({ networkName: 'base', provider, windowBlocks: 1000 });
  assert.equal(result.positions.length, 1);
  const pair = result.positions[0].pairs[0];
  assert.equal(pair.eModeBonusApplied, true);
  assert.equal(pair.liquidationBonusBps, 10200);
  assert.equal(pair.protocolFeeBps, 0);
  assert.equal(pair.protocolFeeUsd, 0);
  // eMode bonus is 102%: base 0.195 WETH -> seize 0.1989, bonus 0.0039 WETH = $7.80
  assert.equal(pair.seizedCollateral, String(198900000000000000n));
  assert.equal(pair.bonusUsd, 7.8);
  assert.equal(pair.estimatedBonusUsd, 7.8);
  assert.equal(result.positions[0].eModeLabel, 'ETH correlated');
});

test('scanLiquidations: max-candidates caps the checked set', async () => {
  const provider = fakeAaveProvider({
    logs: [supplyLog(USER_UNDERWATER, 73575900), supplyLog(USER_HEALTHY, 73575950)],
    accounts: BASE_ACCOUNTS,
    balances: BASE_BALANCES,
  });
  const result = await scanLiquidations({ networkName: 'base', provider, windowBlocks: 1000, maxCandidates: 1 });
  assert.equal(result.candidates, 1);
  assert.equal(result.discovery.checked, 1);
});

test('scanLiquidations: reports progress stages and honors cancellation', async () => {
  const provider = fakeAaveProvider({
    logs: [supplyLog(USER_UNDERWATER, 73575900)],
    accounts: BASE_ACCOUNTS,
    balances: BASE_BALANCES,
  });
  const stages = [];
  const result = await scanLiquidations({
    networkName: 'base',
    provider,
    windowBlocks: 1000,
    onProgress: (p) => stages.push(p.stage),
  });
  assert.equal(result.positions.length, 1);
  assert.deepEqual(stages, ['connect', 'discover', 'accounts', 'reserves', 'emode', 'balances', 'estimate']);

  const provider2 = fakeAaveProvider({
    logs: [supplyLog(USER_UNDERWATER, 73575900)],
    accounts: BASE_ACCOUNTS,
    balances: BASE_BALANCES,
  });
  await assert.rejects(
    scanLiquidations({ networkName: 'base', provider: provider2, windowBlocks: 1000, shouldCancel: () => true }),
    /Scan cancelled/
  );
});

test('scanLiquidations: a failed balance read excludes the account with an error entry', async () => {
  const provider = fakeAaveProvider({
    logs: [supplyLog(USER_UNDERWATER, 73575900)],
    accounts: BASE_ACCOUNTS,
    balances: {}, // every balanceOf fails
  });
  const result = await scanLiquidations({ networkName: 'base', provider, windowBlocks: 1000 });
  assert.equal(result.positions.length, 0);
  assert.ok(result.errors.some((e) => e.stage === 'balances'));
});

test('scanLiquidations: rejects networks without an Aave deployment', async () => {
  const provider = fakeAaveProvider({ logs: [], accounts: {}, balances: {} });
  // temporarily strip aave from the config object returned by getNetwork
  const { getNetwork } = require('../src/config');
  const network = getNetwork('base');
  const saved = network.aave;
  try {
    network.aave = undefined;
    await assert.rejects(scanLiquidations({ networkName: 'base', provider }), /No Aave V3 deployment/);
  } finally {
    network.aave = saved;
  }
});

test('CAVEATS frames the scanner honestly', () => {
  assert.ok(CAVEATS.some((c) => /never sends transactions/.test(c)));
  assert.ok(CAVEATS.some((c) => /gas/.test(c)));
  assert.ok(CAVEATS.some((c) => /oracle prices at the scan block/.test(c)));
  assert.ok(CAVEATS.some((c) => /not modeled/.test(c)));
  assert.ok(CAVEATS.some((c) => /guarantee/.test(c)));
});
