'use strict';

/**
 * Read-only Aave V3 liquidation scanner (v1).
 *
 * Discovers accounts that touched an Aave V3 Pool inside a block window (or takes
 * one explicit account address), filters them by health factor through
 * `getUserAccountData`, and estimates the economics of a liquidation for every
 * (debt asset, collateral asset) pair using the math in Aave's LiquidationLogic.
 *
 * This module NEVER sends a transaction, never touches a private key, and never
 * approves tokens. Estimates are gross (before gas and before competition) and
 * use the Aave oracle prices at the scan block. See CAVEATS.
 *
 * All contract interfaces below were verified live against the Aave V3
 * deployments configured in src/config.js (Base + Ethereum) and against the
 * aave-v3-core source (Pool.sol, LiquidationLogic.sol, ReserveConfiguration.sol,
 * UserConfiguration.sol, PercentMath.sol).
 */

const { ethers } = require('ethers');
const chain = require('./chain');
const { getNetwork } = require('./config');

// ---------------------------------------------------------------------------
// Event topics (signatures verified against aave-v3-core IPool.sol)
// ---------------------------------------------------------------------------
const SUPPLY_TOPIC = ethers.id('Supply(address,address,address,uint256,uint16)');
const BORROW_TOPIC = ethers.id('Borrow(address,address,address,uint256,uint8,uint256,uint16)');
const WITHDRAW_TOPIC = ethers.id('Withdraw(address,address,address,uint256)');
const REPAY_TOPIC = ethers.id('Repay(address,address,address,uint256,bool)');
const LIQUIDATION_TOPIC = ethers.id('LiquidationCall(address,address,address,uint256,uint256,address,bool)');
const ACTIVITY_TOPICS = [SUPPLY_TOPIC, BORROW_TOPIC, WITHDRAW_TOPIC, REPAY_TOPIC, LIQUIDATION_TOPIC];

/** Topic position of the account that OWNS the position in each event. */
const OWNER_TOPIC_INDEX = {
  [SUPPLY_TOPIC]: 2, // (reserve indexed, user, onBehalfOf indexed, amount, referralCode indexed)
  [BORROW_TOPIC]: 2, // (reserve indexed, user, onBehalfOf indexed, amount, rateMode, rate, referralCode indexed)
  [WITHDRAW_TOPIC]: 2, // (reserve indexed, user indexed, to indexed, amount)
  [REPAY_TOPIC]: 2, // (reserve indexed, user indexed, repayer indexed, amount, useATokens)
  [LIQUIDATION_TOPIC]: 3, // (collateral indexed, debt indexed, user indexed, debtToCover, seized, liquidator, receiveAToken)
};

// ---------------------------------------------------------------------------
// ABIs (verified live: see probe notes in the conversation history)
// ---------------------------------------------------------------------------
const ADDRESSES_PROVIDER_ABI = new ethers.Interface([
  'function getPoolDataProvider() view returns (address)',
  'function getPriceOracle() view returns (address)',
]);
const POOL_IFACE = new ethers.Interface([
  'function getUserAccountData(address user) view returns (uint256, uint256, uint256, uint256, uint256, uint256)',
  'function getUserConfiguration(address user) view returns (uint256)',
  'function getUserEMode(address user) view returns (uint256)',
  'function getConfiguration(address asset) view returns (uint256)',
  'function getReservesList() view returns (address[])',
]);
const DATA_PROVIDER_IFACE = new ethers.Interface([
  'function getReserveTokensAddresses(address asset) view returns (address, address, address)',
]);
const ORACLE_IFACE = new ethers.Interface(['function getAssetPrice(address asset) view returns (uint256)']);
const ERC20_IFACE = new ethers.Interface([
  'function balanceOf(address) view returns (uint256)',
  'function symbol() view returns (string)',
]);
// The deployed Pools return the EModeCategory struct as a single dynamic tuple
// (outer offset word + struct head + string tail) - verified from raw call
// data: Base category 1 = (ltv 9000, threshold 9300, bonus 10200,
// priceSource 0x0, label "ETH correlated").
const EMODE_IFACE = new ethers.Interface([
  'function getEModeCategoryData(uint8 id) view returns (tuple(uint16 ltv, uint16 liquidationThreshold, uint16 liquidationBonus, address priceSource, string label))',
]);
// (exported for tests: the deployed struct layout was verified from raw call data)

// ---------------------------------------------------------------------------
// Constants (Aave V3 semantics)
// ---------------------------------------------------------------------------
const USD_PRICE_UNIT = 100000000n; // Aave oracles on the configured markets: 8-decimal USD
const BPS = 10000n;
const DEFAULT_WINDOW_BLOCKS = 3000;
const DEFAULT_MAX_BLOCK_RANGE = 2000;
const DEFAULT_MAX_CANDIDATES = 100;
const DEFAULT_MIN_HEALTH_FACTOR = 1;
// LiquidationLogic: close factor is 50% while HF > 0.95e18, otherwise 100%.
const CLOSE_FACTOR_HF_THRESHOLD = 95n * 10n ** 16n;
const CLOSE_FACTOR_DEFAULT_BPS = 5000n;
const CLOSE_FACTOR_MAX_BPS = 10000n;

const CAVEATS = [
  'Read-only scanner: it never sends transactions, never touches keys, and never approves tokens.',
  'Estimates are gross: gas, MEV competition, and price movement between scan and inclusion are not deducted.',
  'Health factors and USD figures use Aave oracle prices at the scan block and can change before any action.',
  'eMode adjusts the liquidation bonus and waives the protocol fee when a collateral reserve matches the account category; category-specific eMode price sources are not applied to the USD figures.',
  'Isolation mode, siloed borrowing, and debt-ceiling limits are not modeled.',
  "Close factor follows Aave V3 LiquidationLogic: 50% of total debt while health factor > 0.95, otherwise 100%.",
  'A failed or reverted liquidation still costs gas; nothing here guarantees a position can be liquidated profitably.',
];

// ---------------------------------------------------------------------------
// Bitmap decoding (ReserveConfiguration.sol / UserConfiguration.sol, verified
// against ProtocolDataProvider.getReserveConfigurationData live)
// ---------------------------------------------------------------------------
function decodeReserveConfigBitmap(bitmap) {
  const b = BigInt(bitmap);
  return {
    ltv: Number(b & 0xffffn),
    liquidationThreshold: Number((b >> 16n) & 0xffffn),
    liquidationBonus: Number((b >> 32n) & 0xffffn),
    decimals: Number((b >> 48n) & 0xffn),
    active: ((b >> 56n) & 1n) === 1n,
    frozen: ((b >> 57n) & 1n) === 1n,
    borrowingEnabled: ((b >> 58n) & 1n) === 1n,
    paused: ((b >> 60n) & 1n) === 1n,
    reserveFactor: Number((b >> 64n) & 0xffffn),
    liquidationProtocolFee: Number((b >> 152n) & 0xffffn),
    eModeCategory: Number((b >> 168n) & 0xffn),
  };
}

/** User bitmap: bit 2i = borrowing reserve i, bit 2i+1 = collateral reserve i. */
function decodeUserConfigBitmap(data) {
  const b = BigInt(data);
  const borrowing = [];
  const collateral = [];
  for (let i = 0n; i < 128n; i += 1n) {
    if (((b >> (i * 2n)) & 1n) === 1n) borrowing.push(Number(i));
    if (((b >> (i * 2n + 1n)) & 1n) === 1n) collateral.push(Number(i));
  }
  return { borrowing, collateral };
}

// ---------------------------------------------------------------------------
// PercentMath (Aave: half-up rounding, matches PercentMath.sol)
// ---------------------------------------------------------------------------
function percentMul(value, percentage) {
  return (value * percentage + BPS / 2n) / BPS;
}

function percentDiv(value, percentage) {
  return (value * BPS + percentage / 2n) / percentage;
}

// ---------------------------------------------------------------------------
// Pure estimation math (unit-testable; mirrors LiquidationLogic)
// ---------------------------------------------------------------------------

function toUsdNumber(usd8) {
  return Math.round((Number(usd8) / 1e8) * 100) / 100;
}

function priceToNumber(price8) {
  return Number(price8) / 1e8;
}

/**
 * Estimate one (debt, collateral) liquidation at the scan block.
 * All amounts are bigint in native token units; prices are 8-decimal USD.
 * Returns null when the pair cannot be liquidated for a structural reason.
 */
function computeLiquidationEstimate({
  healthFactorE18,
  totalDebtBase,
  debt: { balance, decimals: debtDecimals, priceUsd: debtPrice },
  collateral: { balance: collateralBalance, decimals: collateralDecimals, priceUsd: collateralPrice },
  liquidationBonusBps,
  protocolFeeBps,
}) {
  if (balance <= 0n || collateralBalance <= 0n || debtPrice <= 0n || collateralPrice <= 0n) return null;
  const debtUnit = 10n ** BigInt(debtDecimals);
  const collateralUnit = 10n ** BigInt(collateralDecimals);

  const closeFactorBps = healthFactorE18 > CLOSE_FACTOR_HF_THRESHOLD ? CLOSE_FACTOR_DEFAULT_BPS : CLOSE_FACTOR_MAX_BPS;
  const maxLiquidatableDebtUsd = percentMul(totalDebtBase, closeFactorBps);
  const maxDebtUnits = (maxLiquidatableDebtUsd * debtUnit) / debtPrice;
  let debtToCover = maxDebtUnits < balance ? maxDebtUnits : balance;
  if (debtToCover <= 0n) return null;

  // baseCollateral = debt value at oracle prices, in collateral units.
  const baseCollateral = (debtPrice * debtToCover * collateralUnit) / (collateralPrice * debtUnit);
  let seizedCollateral = percentMul(baseCollateral, liquidationBonusBps);
  if (seizedCollateral > collateralBalance) {
    // Not enough aTokens: shrink the repay so seized collateral == balance.
    seizedCollateral = collateralBalance;
    const collateralValueUsd = (seizedCollateral * collateralPrice) / collateralUnit;
    const debtUnitsForCollateral = (collateralValueUsd * debtUnit) / debtPrice;
    debtToCover = percentDiv(debtUnitsForCollateral, liquidationBonusBps);
    if (debtToCover <= 0n || debtToCover > balance) return null;
  }
  if (seizedCollateral <= 0n) return null;

  // bonusCollateral = seized - (seized percentDiv bonus); protocol fee comes
  // out of the bonus portion (waived in eMode - caller passes fee 0).
  const collateralBought = percentDiv(seizedCollateral, liquidationBonusBps);
  const bonusCollateral = seizedCollateral - collateralBought;
  const protocolFee = percentMul(bonusCollateral, protocolFeeBps);

  const debtToCoverUsd = (debtToCover * debtPrice) / debtUnit;
  const seizedUsd = (seizedCollateral * collateralPrice) / collateralUnit;
  const bonusUsd = (bonusCollateral * collateralPrice) / collateralUnit;
  const feeUsd = (protocolFee * collateralPrice) / collateralUnit;

  return {
    closeFactorBps: Number(closeFactorBps),
    debtToCover,
    seizedCollateral,
    bonusCollateral,
    protocolFee,
    debtToCoverUsd: toUsdNumber(debtToCoverUsd),
    seizedCollateralUsd: toUsdNumber(seizedUsd),
    bonusUsd: toUsdNumber(bonusUsd),
    protocolFeeUsd: toUsdNumber(feeUsd),
    estimatedBonusUsd: toUsdNumber(bonusUsd - feeUsd),
  };
}

// ---------------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------------
function parseHealthFactor(value) {
  const s = String(value).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`min health factor must be a positive number (got "${value}")`);
  const n = Number(s);
  if (!(n > 0) || n > 1000) throw new Error(`min health factor must be between 0 and 1000 (got "${value}")`);
  const [whole, frac = ''] = s.split('.');
  const fracPadded = (frac + '0'.repeat(18)).slice(0, 18);
  return BigInt(whole) * 10n ** 18n + BigInt(fracPadded || '0');
}

function safeMessage(error) {
  return String((error && (error.shortMessage || error.message)) || error || 'unknown error');
}

function shortAddress(address) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Candidate discovery: owners of Pool activity events in a block window
// ---------------------------------------------------------------------------
async function discoverOwners({ provider, pool, fromBlock, toBlock, maxBlockRange = DEFAULT_MAX_BLOCK_RANGE, errors = [] }) {
  const owners = new Map(); // lowercase address -> last activity block
  let events = 0;
  let chunksOk = 0;
  for (let start = fromBlock; start <= toBlock; start += maxBlockRange) {
    const end = Math.min(start + maxBlockRange - 1, toBlock);
    let logs;
    try {
      logs = await provider.getLogs({ address: pool, fromBlock: start, toBlock: end, topics: [ACTIVITY_TOPICS] });
    } catch (error) {
      errors.push({ stage: 'discover', fromBlock: start, toBlock: end, message: safeMessage(error) });
      continue;
    }
    chunksOk += 1;
    events += logs.length;
    for (const log of logs) {
      const topicIndex = OWNER_TOPIC_INDEX[log.topics[0]];
      if (topicIndex === undefined || !log.topics[topicIndex]) continue;
      const owner = ('0x' + log.topics[topicIndex].slice(26)).toLowerCase();
      const previous = owners.get(owner);
      if (previous === undefined || Number(log.blockNumber) > previous) owners.set(owner, Number(log.blockNumber));
    }
  }
  if (chunksOk === 0 && toBlock >= fromBlock) {
    throw new Error(`Activity log scan failed for blocks ${fromBlock}..${toBlock}: ${errors[0] ? errors[0].message : 'no chunks succeeded'}`);
  }
  return { owners, events, chunksOk };
}

// ---------------------------------------------------------------------------
// Main scan
// ---------------------------------------------------------------------------
async function scanLiquidations({
  networkName,
  rpcUrl,
  user,
  fromBlock,
  toBlock,
  windowBlocks = DEFAULT_WINDOW_BLOCKS,
  minHealthFactor = DEFAULT_MIN_HEALTH_FACTOR,
  maxCandidates = DEFAULT_MAX_CANDIDATES,
  maxBlockRange = DEFAULT_MAX_BLOCK_RANGE,
  provider: providerOverride,
  onProgress,
  shouldCancel,
} = {}) {
  const network = getNetwork(networkName);
  const aave = network.aave;
  if (!aave || !aave.pool || !aave.addressesProvider) {
    throw new Error(`No Aave V3 deployment is configured for ${network.id}.`);
  }
  const minHfE18 = parseHealthFactor(minHealthFactor);
  const provider = providerOverride || (await chain.createProvider(network, rpcUrl));

  const progress = (stage, extra = {}) => {
    if (typeof onProgress === 'function') onProgress({ stage, ...extra });
  };
  const cancel = () => {
    if (typeof shouldCancel === 'function' && shouldCancel()) throw new Error('Scan cancelled');
  };

  const errors = [];
  progress('connect');
  const head = await provider.getBlockNumber();
  cancel();
  const endBlock = toBlock !== undefined ? Number(toBlock) : Number(head);
  const startBlock = fromBlock !== undefined ? Number(fromBlock) : Math.max(endBlock - Number(windowBlocks) + 1, 0);
  if (!Number.isInteger(endBlock) || !Number.isInteger(startBlock) || startBlock < 0 || endBlock < startBlock) {
    throw new Error(`Invalid block range ${startBlock}..${endBlock} (head ${head}).`);
  }

  // --- candidate discovery --------------------------------------------------
  let candidates;
  let discovery = null;
  if (user !== undefined && user !== null && String(user).trim() !== '') {
    let checksummed;
    try {
      checksummed = ethers.getAddress(String(user).trim());
    } catch {
      throw new Error(`Invalid account address "${user}".`);
    }
    candidates = [{ address: checksummed.toLowerCase(), lastActivityBlock: null }];
  } else {
    progress('discover', { fromBlock: startBlock, toBlock: endBlock });
    const found = await discoverOwners({ provider, pool: aave.pool, fromBlock: startBlock, toBlock: endBlock, maxBlockRange, errors });
    candidates = [...found.owners.entries()]
      .map(([address, lastActivityBlock]) => ({ address, lastActivityBlock }))
      .sort((a, b) => (b.lastActivityBlock || 0) - (a.lastActivityBlock || 0))
      .slice(0, Number(maxCandidates));
    discovery = { events: found.events, owners: found.owners.size, checked: candidates.length };
    cancel();
  }
  if (candidates.length === 0) {
    return {
      network: network.id,
      chainId: network.chainId,
      blockNumber: endBlock,
      range: { fromBlock: startBlock, toBlock: endBlock },
      scannedAt: new Date().toISOString(),
      discovery,
      candidates: 0,
      positions: [],
      errors,
      caveats: CAVEATS,
    };
  }

  // Pin every read to the end block so balances, HF and prices agree.
  const unpin = chain.pinProviderToBlock(provider, endBlock);
  try {
    // --- account health batch ----------------------------------------------
    progress('accounts', { total: candidates.length });
    const accountCalls = [];
    for (const candidate of candidates) {
      accountCalls.push({ target: aave.pool, method: 'getUserAccountData', iface: POOL_IFACE, args: [candidate.address] });
      accountCalls.push({ target: aave.pool, method: 'getUserConfiguration', iface: POOL_IFACE, args: [candidate.address] });
      accountCalls.push({ target: aave.pool, method: 'getUserEMode', iface: POOL_IFACE, args: [candidate.address] });
    }
    const accountResults = await chain.multicallRead(provider, accountCalls);
    if (!accountResults) throw new Error('Account batch read failed (Multicall3 unavailable on this RPC?).');
    cancel();

    const survivors = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      const accountData = accountResults[i * 3];
      const userConfig = accountResults[i * 3 + 1];
      const eMode = accountResults[i * 3 + 2];
      if (!accountData || !userConfig || !eMode) {
        errors.push({ stage: 'accounts', user: candidate.address, message: 'account read failed' });
        continue;
      }
      const totalCollateralBase = BigInt(accountData[0]);
      const totalDebtBase = BigInt(accountData[1]);
      const availableBorrowsBase = BigInt(accountData[2]);
      const liquidationThreshold = Number(accountData[3]);
      const ltv = Number(accountData[4]);
      const healthFactorE18 = BigInt(accountData[5]);
      if (totalDebtBase === 0n || healthFactorE18 >= minHfE18) continue;
      const { borrowing, collateral } = decodeUserConfigBitmap(userConfig[0]);
      if (borrowing.length === 0 || collateral.length === 0) {
        errors.push({ stage: 'accounts', user: candidate.address, message: 'debt without a borrowing/collateral flag' });
        continue;
      }
      survivors.push({
        ...candidate,
        totalCollateralBase,
        totalDebtBase,
        availableBorrowsBase,
        liquidationThreshold,
        ltv,
        healthFactorE18,
        eModeCategory: Number(eMode[0]),
        borrowing,
        collateral,
      });
    }

    if (survivors.length === 0) {
      return {
        network: network.id,
        chainId: network.chainId,
        blockNumber: endBlock,
        range: { fromBlock: startBlock, toBlock: endBlock },
        scannedAt: new Date().toISOString(),
        discovery,
        candidates: candidates.length,
        positions: [],
        errors,
        caveats: CAVEATS,
      };
    }

    // --- reserve universe ---------------------------------------------------
    progress('reserves', { users: survivors.length });
    const poolContract = new ethers.Contract(aave.pool, POOL_IFACE, provider);
    const reservesList = (await poolContract.getReservesList()).map((a) => a.toLowerCase());

    const usedIndexes = new Set();
    for (const s of survivors) {
      for (const idx of s.borrowing) usedIndexes.add(idx);
      for (const idx of s.collateral) usedIndexes.add(idx);
    }
    const addressesProvider = new ethers.Contract(aave.addressesProvider, ADDRESSES_PROVIDER_ABI, provider);
    const [dataProviderAddr, oracleAddr] = await Promise.all([
      addressesProvider.getPoolDataProvider(),
      addressesProvider.getPriceOracle(),
    ]);
    if (!dataProviderAddr || dataProviderAddr === ethers.ZeroAddress) {
      throw new Error(`Aave data provider unavailable on ${network.id} (getPoolDataProvider() returned zero).`);
    }
    if (!oracleAddr || oracleAddr === ethers.ZeroAddress) {
      throw new Error(`Aave price oracle unavailable on ${network.id} (getPriceOracle() returned zero).`);
    }
    cancel();

    // symbol lookup: configured tokens first, else on-chain symbol()
    const symbolByAsset = new Map();
    for (const [symbol, token] of Object.entries(network.tokens || {})) {
      if (token && token.address) symbolByAsset.set(String(token.address).toLowerCase(), symbol);
    }

    const usedAssets = [...usedIndexes]
      .map((idx) => ({ idx, asset: reservesList[idx] }))
      .filter((entry) => Boolean(entry.asset));

    const metaCalls = [];
    for (const { asset } of usedAssets) {
      metaCalls.push({ target: aave.pool, method: 'getConfiguration', iface: POOL_IFACE, args: [asset] });
      metaCalls.push({ target: dataProviderAddr, method: 'getReserveTokensAddresses', iface: DATA_PROVIDER_IFACE, args: [asset] });
      metaCalls.push({ target: oracleAddr, method: 'getAssetPrice', iface: ORACLE_IFACE, args: [asset] });
    }
    const metaResults = await chain.multicallRead(provider, metaCalls);
    if (!metaResults) throw new Error('Reserve metadata batch read failed (Multicall3 unavailable on this RPC?).');
    cancel();

    const metaByIndex = new Map();
    const unknownAssets = [];
    for (let i = 0; i < usedAssets.length; i += 1) {
      const { idx, asset } = usedAssets[i];
      const configRaw = metaResults[i * 3];
      const tokens = metaResults[i * 3 + 1];
      const price = metaResults[i * 3 + 2];
      if (!configRaw || !tokens || !price || BigInt(price[0]) === 0n) {
        errors.push({ stage: 'reserves', asset, message: 'reserve metadata or price unavailable' });
        continue;
      }
      const config = decodeReserveConfigBitmap(configRaw[0]);
      if (!config.active || config.paused) {
        errors.push({ stage: 'reserves', asset, message: 'reserve not active' });
        continue;
      }
      const symbol = symbolByAsset.get(asset);
      if (!symbol) unknownAssets.push(asset);
      metaByIndex.set(idx, {
        idx,
        asset,
        symbol: symbol || null,
        config,
        aToken: String(tokens[0]).toLowerCase(),
        stableDebtToken: String(tokens[1]).toLowerCase(),
        variableDebtToken: String(tokens[2]).toLowerCase(),
        priceUsd: BigInt(price[0]),
      });
    }

    // On-chain symbols for reserves outside the configured token table.
    if (unknownAssets.length > 0) {
      const symbolCalls = unknownAssets.map((asset) => ({ target: asset, method: 'symbol', iface: ERC20_IFACE, args: [] }));
      const symbolResults = await chain.multicallRead(provider, symbolCalls);
      if (symbolResults) {
        symbolResults.forEach((result, i) => {
          const meta = [...metaByIndex.values()].find((m) => m.asset === unknownAssets[i]);
          if (meta && result && typeof result[0] === 'string' && result[0]) meta.symbol = result[0];
        });
      }
    }
    for (const meta of metaByIndex.values()) {
      if (!meta.symbol) meta.symbol = shortAddress(meta.asset);
    }

    // eMode category data for survivors that use eMode (bonus + fee override).
    progress('emode', { users: survivors.length });
    const eModeCategories = [...new Set(survivors.map((s) => s.eModeCategory).filter((c) => c > 0))];
    const eModeByCategory = new Map();
    if (eModeCategories.length > 0) {
      const eModeCalls = eModeCategories.map((id) => ({ target: aave.pool, method: 'getEModeCategoryData', iface: EMODE_IFACE, args: [id] }));
      const eModeResults = await chain.multicallRead(provider, eModeCalls);
      if (eModeResults) {
        eModeResults.forEach((result, i) => {
          if (!result) return;
          const tuple = result[0];
          eModeByCategory.set(eModeCategories[i], {
            ltv: Number(tuple.ltv),
            liquidationThreshold: Number(tuple.liquidationThreshold),
            liquidationBonus: Number(tuple.liquidationBonus),
            priceSource: String(tuple.priceSource),
            label: String(tuple.label || ''),
          });
        });
      }
    }

    // --- balances -----------------------------------------------------------
    progress('balances', { users: survivors.length });
    const balanceCalls = [];
    const balanceKeys = [];
    for (const survivor of survivors) {
      const used = [...new Set([...survivor.borrowing, ...survivor.collateral])];
      for (const idx of used) {
        const meta = metaByIndex.get(idx);
        if (!meta) continue;
        balanceCalls.push({ target: meta.aToken, method: 'balanceOf', iface: ERC20_IFACE, args: [survivor.address] });
        balanceKeys.push({ user: survivor.address, idx, kind: 'aToken' });
        if (meta.stableDebtToken && meta.stableDebtToken !== ethers.ZeroAddress.toLowerCase()) {
          balanceCalls.push({ target: meta.stableDebtToken, method: 'balanceOf', iface: ERC20_IFACE, args: [survivor.address] });
          balanceKeys.push({ user: survivor.address, idx, kind: 'stableDebt' });
        }
        if (meta.variableDebtToken && meta.variableDebtToken !== ethers.ZeroAddress.toLowerCase()) {
          balanceCalls.push({ target: meta.variableDebtToken, method: 'balanceOf', iface: ERC20_IFACE, args: [survivor.address] });
          balanceKeys.push({ user: survivor.address, idx, kind: 'variableDebt' });
        }
      }
    }
    const balanceResults = balanceCalls.length > 0 ? await chain.multicallRead(provider, balanceCalls) : [];
    if (balanceCalls.length > 0 && !balanceResults) throw new Error('Balance batch read failed (Multicall3 unavailable on this RPC?).');
    cancel();

    const balances = new Map(); // user -> idx -> { aToken, stableDebt, variableDebt }
    const brokenUsers = new Set();
    balanceKeys.forEach((key, i) => {
      const result = balanceResults[i];
      if (!result) {
        brokenUsers.add(key.user);
        errors.push({ stage: 'balances', user: key.user, message: `balance read failed for reserve #${key.idx}` });
        return;
      }
      if (!balances.has(key.user)) balances.set(key.user, new Map());
      const perAsset = balances.get(key.user);
      if (!perAsset.has(key.idx)) perAsset.set(key.idx, { aToken: 0n, stableDebt: 0n, variableDebt: 0n });
      perAsset.get(key.idx)[key.kind] = BigInt(result[0]);
    });

    // --- estimates ----------------------------------------------------------
    progress('estimate', { users: survivors.length });
    const positions = [];
    for (const survivor of survivors) {
      if (brokenUsers.has(survivor.address)) continue;
      const perAsset = balances.get(survivor.address);
      if (!perAsset) continue;

      const eModeData = survivor.eModeCategory > 0 ? eModeByCategory.get(survivor.eModeCategory) || null : null;
      const pairs = [];

      for (const debtIdx of survivor.borrowing) {
        const debtMeta = metaByIndex.get(debtIdx);
        const debtBalances = perAsset.get(debtIdx);
        if (!debtMeta || !debtBalances) continue;
        const debtBalance = debtBalances.stableDebt + debtBalances.variableDebt;
        if (debtBalance <= 0n) continue;

        for (const collIdx of survivor.collateral) {
          if (collIdx === debtIdx) continue;
          const collMeta = metaByIndex.get(collIdx);
          const collBalances = perAsset.get(collIdx);
          if (!collMeta || !collBalances || collBalances.aToken <= 0n) continue;

          const eModeApplies =
            survivor.eModeCategory > 0 &&
            collMeta.config.eModeCategory === survivor.eModeCategory &&
            eModeData !== null;
          const liquidationBonusBps = BigInt(eModeApplies ? eModeData.liquidationBonus : collMeta.config.liquidationBonus);
          const protocolFeeBps = BigInt(eModeApplies ? 0 : collMeta.config.liquidationProtocolFee);
          if (liquidationBonusBps < BPS) continue; // never-seizable reserve (bonus <= 100%)

          const estimate = computeLiquidationEstimate({
            healthFactorE18: survivor.healthFactorE18,
            totalDebtBase: survivor.totalDebtBase,
            debt: { balance: debtBalance, decimals: debtMeta.config.decimals, priceUsd: debtMeta.priceUsd },
            collateral: { balance: collBalances.aToken, decimals: collMeta.config.decimals, priceUsd: collMeta.priceUsd },
            liquidationBonusBps,
            protocolFeeBps,
          });
          if (!estimate) continue;

          pairs.push({
            debt: {
              symbol: debtMeta.symbol,
              address: debtMeta.asset,
              decimals: debtMeta.config.decimals,
              priceUsd: priceToNumber(debtMeta.priceUsd),
              balance: String(debtBalance),
            },
            collateral: {
              symbol: collMeta.symbol,
              address: collMeta.asset,
              decimals: collMeta.config.decimals,
              priceUsd: priceToNumber(collMeta.priceUsd),
              balance: String(collBalances.aToken),
            },
            liquidationBonusBps: Number(liquidationBonusBps),
            protocolFeeBps: Number(protocolFeeBps),
            eModeBonusApplied: eModeApplies,
            ...estimate,
            debtToCover: String(estimate.debtToCover),
            seizedCollateral: String(estimate.seizedCollateral),
            bonusCollateral: String(estimate.bonusCollateral),
            protocolFee: String(estimate.protocolFee),
          });
        }
      }

      if (pairs.length === 0) continue;
      pairs.sort((a, b) => b.estimatedBonusUsd - a.estimatedBonusUsd);
      positions.push({
        user: ethers.getAddress(survivor.address),
        healthFactor: Math.round((Number(survivor.healthFactorE18) / 1e18) * 1e4) / 1e4,
        healthFactorE18: String(survivor.healthFactorE18),
        totalCollateralUsd: toUsdNumber(survivor.totalCollateralBase),
        totalDebtUsd: toUsdNumber(survivor.totalDebtBase),
        availableBorrowsUsd: toUsdNumber(survivor.availableBorrowsBase),
        liquidationThresholdBps: survivor.liquidationThreshold,
        ltvBps: survivor.ltv,
        eModeCategory: survivor.eModeCategory,
        eModeLabel: eModeData ? eModeData.label : null,
        lastActivityBlock: survivor.lastActivityBlock,
        pairs,
      });
    }

    positions.sort((a, b) => a.healthFactor - b.healthFactor);

    return {
      network: network.id,
      chainId: network.chainId,
      blockNumber: endBlock,
      range: { fromBlock: startBlock, toBlock: endBlock },
      scannedAt: new Date().toISOString(),
      discovery,
      candidates: candidates.length,
      positions,
      errors,
      caveats: CAVEATS,
    };
  } finally {
    unpin();
  }
}

module.exports = {
  SUPPLY_TOPIC,
  BORROW_TOPIC,
  WITHDRAW_TOPIC,
  REPAY_TOPIC,
  LIQUIDATION_TOPIC,
  ACTIVITY_TOPICS,
  OWNER_TOPIC_INDEX,
  EMODE_IFACE,
  CAVEATS,
  CLOSE_FACTOR_HF_THRESHOLD,
  CLOSE_FACTOR_DEFAULT_BPS,
  CLOSE_FACTOR_MAX_BPS,
  USD_PRICE_UNIT,
  decodeReserveConfigBitmap,
  decodeUserConfigBitmap,
  percentMul,
  percentDiv,
  computeLiquidationEstimate,
  parseHealthFactor,
  discoverOwners,
  scanLiquidations,
};
