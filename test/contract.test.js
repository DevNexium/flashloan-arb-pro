'use strict';

/**
 * EVM contract tests: runs the real compiled FlashLoanArbitrage bytecode on a local
 * Hardhat EVM against mock Aave V3 / Uniswap V2 contracts. No real network is involved.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { findBestPlan, getAmountOut, flashPremium, balancerFlashFee } = require('../src/amm');
const { loadArtifact } = require('../scripts/compile');
const chain = require('../src/chain');
const { compileMocks, startHardhatNode, HARDHAT_KEYS } = require('./helpers/evm');

const PORT = Number(process.env.EVM_TEST_PORT || 8547);
const RPC = `http://127.0.0.1:${PORT}`;
const P = (v, d) => ethers.parseUnits(v, d);

let node;
let provider;
let owner;
let other;
let mocks;
let artifact;

before(async () => {
  mocks = compileMocks();
  artifact = loadArtifact();
  node = await startHardhatNode(PORT);
  // cacheTimeout: -1 disables ethers' short-lived RPC cache, which otherwise returns stale nonces
  // when many transactions are mined back-to-back on a local automining chain.
  provider = new ethers.JsonRpcProvider(RPC, 31337, { staticNetwork: true, cacheTimeout: -1 });
  owner = new ethers.Wallet(HARDHAT_KEYS[0], provider);
  other = new ethers.Wallet(HARDHAT_KEYS[1], provider);
});

after(async () => {
  if (provider) provider.destroy();
  if (node) await node.stop();
});

async function deploy(name, ...args) {
  const def = name === 'FlashLoanArbitrage' ? artifact : mocks[name];
  if (!def) throw new Error(`Unknown contract "${name}"`);
  const factory = new ethers.ContractFactory(def.abi, def.bytecode, owner);
  const contract = await factory.deploy(...args);
  await contract.waitForDeployment();
  return contract;
}

async function wait(txPromise) {
  const sent = await txPromise;
  return sent.wait();
}

const WETH_RES_A = P('1000', 18);
const USDC_RES_A = P('3000000', 6);
const WETH_RES_B = P('1200', 18);
const USDC_RES_B = P('3780000', 6);
const POOL_WETH = P('5000', 18);
const POOL_USDT = P('5000000', 6);

async function deployFixture() {
  const weth = await deploy('MockERC20', 'Wrapped Ether', 'WETH', 18);
  const usdc = await deploy('MockERC20', 'USD Coin', 'USDC', 6);
  const usdt = await deploy('MockUSDTLike');

  const routerA = await deploy('MockRouter', 30); // WETH cheap: 3,000 USDC per WETH
  const routerB = await deploy('MockRouter', 30); // WETH expensive: 3,150 USDC per WETH
  const routerC = await deploy('MockRouter', 30); // USDT pools for the USDT-style token test
  const routerD = await deploy('MockRouter', 30);

  const providerMock = await deploy('MockAddressesProvider');
  const pool = await deploy('MockAavePool');
  await wait(providerMock.setPool(await pool.getAddress()));

  const a = await routerA.getAddress();
  const b = await routerB.getAddress();
  const c = await routerC.getAddress();
  const d = await routerD.getAddress();
  const wethAddr = await weth.getAddress();
  const usdcAddr = await usdc.getAddress();
  const usdtAddr = await usdt.getAddress();

  // The deployer (owner) whitelists the initial routers in the constructor.
  const arb = await deploy('FlashLoanArbitrage', await providerMock.getAddress(), [a, b, c, d]);

  // Router A: 1000 WETH / 3,000,000 USDC
  await wait(weth.mint(a, WETH_RES_A));
  await wait(usdc.mint(a, USDC_RES_A));
  await wait(routerA.setReserve(wethAddr, WETH_RES_A));
  await wait(routerA.setReserve(usdcAddr, USDC_RES_A));

  // Router B: 1200 WETH / 3,780,000 USDC
  await wait(weth.mint(b, WETH_RES_B));
  await wait(usdc.mint(b, USDC_RES_B));
  await wait(routerB.setReserve(wethAddr, WETH_RES_B));
  await wait(routerB.setReserve(usdcAddr, USDC_RES_B));

  // Router C: 1000 WETH / 3,000,000 USDT-like ; Router D: 1200 WETH / 3,780,000 USDT-like
  await wait(weth.mint(c, WETH_RES_A));
  await wait(usdt.mint(c, USDC_RES_A));
  await wait(routerC.setReserve(wethAddr, WETH_RES_A));
  await wait(routerC.setReserve(usdtAddr, USDC_RES_A));
  await wait(weth.mint(d, WETH_RES_B));
  await wait(usdt.mint(d, USDC_RES_B));
  await wait(routerD.setReserve(wethAddr, WETH_RES_B));
  await wait(routerD.setReserve(usdtAddr, USDC_RES_B));

  // Flash loan liquidity held by the mock Aave pool
  await wait(weth.mint(await pool.getAddress(), POOL_WETH));
  await wait(usdt.mint(await pool.getAddress(), POOL_USDT));
  await wait(usdc.mint(await pool.getAddress(), P('5000000', 6)));

  return {
    weth, usdc, usdt, routerA, routerB, routerC, routerD, providerMock, pool, arb,
    addrs: {
      weth: wethAddr, usdc: usdcAddr, usdt: usdtAddr, a, b, c, d,
      pool: await pool.getAddress(), arb: await arb.getAddress(), provider: await providerMock.getAddress(),
    },
  };
}

function planX() {
  const pools = [
    { name: 'routerA', feeBps: 30, reserveX: WETH_RES_A, reserveY: USDC_RES_A },
    { name: 'routerB', feeBps: 30, reserveX: WETH_RES_B, reserveY: USDC_RES_B },
  ];
  return findBestPlan({ pools, direction: 'X', premiumBps: 5, maxAmount: P('200', 18) }).plan;
}

function planY() {
  const pools = [
    { name: 'routerC', feeBps: 30, reserveX: WETH_RES_A, reserveY: USDC_RES_A },
    { name: 'routerD', feeBps: 30, reserveX: WETH_RES_B, reserveY: USDC_RES_B },
  ];
  return findBestPlan({ pools, direction: 'Y', premiumBps: 5, maxAmount: P('600000', 6) }).plan;
}

async function latestDeadline(seconds = 600) {
  const block = await provider.getBlock('latest');
  return BigInt(block.timestamp + seconds);
}

async function paramsX(f, overrides = {}) {
  return {
    routerBuy: f.addrs.b,
    routerSell: f.addrs.a,
    pathBuy: [f.addrs.weth, f.addrs.usdc],
    pathSell: [f.addrs.usdc, f.addrs.weth],
    minProfit: 0n,
    deadline: await latestDeadline(),
    ...overrides,
  };
}

async function paramsY(f, overrides = {}) {
  return {
    routerBuy: f.addrs.c,
    routerSell: f.addrs.d,
    pathBuy: [f.addrs.usdt, f.addrs.weth],
    pathSell: [f.addrs.weth, f.addrs.usdt],
    minProfit: 0n,
    deadline: await latestDeadline(),
    ...overrides,
  };
}

function parseArbEvent(receipt) {
  const iface = new ethers.Interface(artifact.abi);
  for (const log of receipt.logs) {
    try {
      const parsed = iface.parseLog(log);
      if (parsed && parsed.name === 'ArbExecuted') return parsed;
    } catch {
      // not ours
    }
  }
  return null;
}

test('constructor wires Aave provider, pool and owner, and rejects bad providers', async () => {
  const f = await deployFixture();
  assert.equal((await f.arb.owner()).toLowerCase(), owner.address.toLowerCase());
  assert.equal((await f.arb.POOL()).toLowerCase(), f.addrs.pool.toLowerCase());
  assert.equal((await f.arb.ADDRESSES_PROVIDER()).toLowerCase(), f.addrs.provider.toLowerCase());

  const Factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, owner);
  await assert.rejects(Factory.deploy(ethers.ZeroAddress, []), /zero provider/);
  await assert.rejects(Factory.deploy(owner.address, []), /provider not a contract/);

  const emptyProvider = await deploy('MockAddressesProvider');
  await assert.rejects(Factory.deploy(await emptyProvider.getAddress(), []), /bad pool/);

  // Constructor router whitelist accepts only contracts and never the zero address.
  await assert.rejects(Factory.deploy(f.addrs.provider, [ethers.ZeroAddress]), /revert|BadParams|invalid/i);
  await assert.rejects(Factory.deploy(f.addrs.provider, [owner.address]), /revert|BadParams|invalid/i);
  assert.equal(await f.arb.isRouterAllowed(f.addrs.a), true);
  assert.equal(await f.arb.isRouterAllowed(other.address), false);
});

test('profitable arbitrage: exact profit to owner, flash loan repaid, event emitted', async () => {
  const f = await deployFixture();
  const plan = planX();
  assert.equal(plan.leg1.pool.name, 'routerB', 'first swap must sell WETH on the expensive pool');
  assert.equal(plan.leg2.pool.name, 'routerA', 'second swap must buy WETH back on the cheap pool');
  assert.ok(plan.netProfit > 0n);

  // Require exactly the modelled profit on-chain: the tx passes only if on-chain maths match exactly.
  const params = await paramsX(f, { minProfit: plan.netProfit });

  const poolBefore = await f.weth.balanceOf(f.addrs.pool);
  const receipt = await wait(f.arb.executeArbitrage(f.addrs.weth, plan.amountIn, params));
  assert.equal(receipt.status, 1);

  assert.equal(await f.weth.balanceOf(owner.address), plan.netProfit, 'owner receives exactly the JS-modelled profit');
  assert.equal(await f.weth.balanceOf(f.addrs.arb), 0n, 'contract keeps nothing');
  assert.equal(await f.usdc.balanceOf(f.addrs.arb), 0n, 'no intermediate token left behind');
  assert.equal((await f.weth.balanceOf(f.addrs.pool)) - poolBefore, plan.premium, 'pool received amount + premium');

  const ev = parseArbEvent(receipt);
  assert.ok(ev, 'ArbExecuted event must be emitted');
  assert.equal(ev.args.asset.toLowerCase(), f.addrs.weth.toLowerCase());
  assert.equal(ev.args.amount, plan.amountIn);
  assert.equal(ev.args.premium, plan.premium);
  assert.equal(ev.args.profit, plan.netProfit);

  // Router reserves moved exactly as the AMM model predicted.
  const wethInB = (await f.routerB.reserveOf(f.addrs.weth)) - WETH_RES_B;
  const usdcOutB = USDC_RES_B - (await f.routerB.reserveOf(f.addrs.usdc));
  const wethOutA = WETH_RES_A - (await f.routerA.reserveOf(f.addrs.weth));
  assert.equal(wethInB, plan.amountIn);
  assert.equal(usdcOutB, plan.out1);
  assert.equal(wethOutA, plan.out2);

  // Gas sanity: must fit comfortably in the CLI's default estimation budget.
  assert.ok(receipt.gasUsed < 500000n, `gas used ${receipt.gasUsed} should be below 500k`);
});

test('minProfit guard reverts atomically with NotProfitable and changes no balances', async () => {
  const f = await deployFixture();
  const plan = planX();
  const required = plan.netProfit + 1n;
  const params = await paramsX(f, { minProfit: required });
  const iface = new ethers.Interface(artifact.abi);

  let simErr;
  try {
    await f.arb.executeArbitrage.staticCall(f.addrs.weth, plan.amountIn, params);
  } catch (err) {
    simErr = err;
  }
  assert.ok(simErr, 'staticCall must revert');
  const decoded = chain.decodeRevert(iface, simErr);
  assert.equal(decoded.name, 'NotProfitable');
  assert.deepEqual(decoded.args, [plan.netProfit.toString(), required.toString()]);

  // Send a real (reverting) transaction with an explicit gas limit.
  // Hardhat reports the revert at send time (with the same revert data); other nodes mine it
  // with status 0 and throw from wait(). Either way the transaction must not change any state.
  const data = iface.encodeFunctionData('executeArbitrage', [f.addrs.weth, plan.amountIn, params]);
  let reverted = false;
  let revertInfo = null;
  try {
    const sent = await owner.sendTransaction({ to: f.addrs.arb, data, gasLimit: 1000000n });
    const receipt = await sent.wait();
    reverted = receipt.status === 0;
  } catch (err) {
    revertInfo = chain.decodeRevert(iface, err);
    reverted = Boolean(err.receipt && err.receipt.status === 0) || revertInfo.name === 'NotProfitable';
  }
  assert.ok(reverted, 'transaction must revert on-chain');
  if (revertInfo && revertInfo.name === 'NotProfitable') {
    assert.deepEqual(revertInfo.args, [plan.netProfit.toString(), required.toString()]);
  }

  assert.equal(await f.weth.balanceOf(owner.address), 0n);
  assert.equal(await f.weth.balanceOf(f.addrs.arb), 0n);
  assert.equal(await f.weth.balanceOf(f.addrs.pool), POOL_WETH);
  assert.equal(await f.weth.balanceOf(f.addrs.b), WETH_RES_B);
  assert.equal(await f.usdc.balanceOf(f.addrs.a), USDC_RES_A);
});

test('access control: only owner can execute or sweep, only the pool can call back', async () => {
  const f = await deployFixture();
  const plan = planX();
  const params = await paramsX(f);
  const iface = new ethers.Interface(artifact.abi);

  let err;
  try {
    await f.arb.connect(other).executeArbitrage.staticCall(f.addrs.weth, plan.amountIn, params);
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.equal(chain.decodeRevert(iface, err).name, 'NotOwner');

  // Calling the flash-loan callback directly (not from the Aave pool) must fail.
  err = null;
  try {
    await f.arb.connect(owner).executeOperation.staticCall(f.addrs.weth, 1n, 0n, f.addrs.arb, '0x');
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.equal(chain.decodeRevert(iface, err).name, 'NotPool');

  err = null;
  try {
    await f.arb.connect(other).sweep.staticCall(f.addrs.weth);
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.equal(chain.decodeRevert(iface, err).name, 'NotOwner');

  err = null;
  try {
    await f.arb.connect(other).sweepNative.staticCall();
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.equal(chain.decodeRevert(iface, err).name, 'NotOwner');
});

test('attacker-initiated flash loan with receiver = contract reverts with NotInitiator and moves nothing', async () => {
  const f = await deployFixture();
  const plan = planX();
  const params = await paramsX(f, { minProfit: plan.netProfit });
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ['(address,address,address[],address[],uint256,uint256)'],
    [[params.routerBuy, params.routerSell, params.pathBuy, params.pathSell, params.minProfit, params.deadline]]
  );
  const iface = new ethers.Interface(artifact.abi);

  const poolWethBefore = await f.weth.balanceOf(f.addrs.pool);
  const arbWethBefore = await f.weth.balanceOf(f.addrs.arb);
  const routerBBefore = await f.routerB.reserveOf(f.addrs.weth);
  let err;
  try {
    await f.pool.connect(other).flashLoanSimple.staticCall(f.addrs.arb, f.addrs.weth, plan.amountIn, encoded, 0);
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'attacker-initiated flash loan must revert (initiator is the attacker, not the contract)');
  assert.equal(chain.decodeRevert(iface, err).name, 'NotInitiator');

  // Also send it as an explicit transaction so the full revert (including the token transfer to
  // the receiver) is exercised; nothing may move.
  try {
    const sent = await f.pool.connect(other).flashLoanSimple(f.addrs.arb, f.addrs.weth, plan.amountIn, encoded, 0, {
      gasLimit: 1000000n,
    });
    const receipt = await sent.wait();
    assert.equal(receipt.status, 0, 'attacker flash loan must not succeed');
  } catch (e) {
    // Hardhat may reject at send time with the bubbled custom error; accept either form.
    const decoded = chain.decodeRevert(iface, e);
    assert.ok(decoded.name === 'NotInitiator' || /revert/i.test(String(e.message)), `unexpected error: ${e.message}`);
  }

  assert.equal(await f.weth.balanceOf(f.addrs.pool), poolWethBefore);
  assert.equal(await f.weth.balanceOf(f.addrs.arb), arbWethBefore);
  assert.equal(await f.routerB.reserveOf(f.addrs.weth), routerBBefore);
  assert.equal(await f.weth.balanceOf(owner.address), 0n);
});

test('executeOperation rejects a pool callback without an in-flight executeArbitrage', async () => {
  const f = await deployFixture();
  const plan = planX();
  const params = await paramsX(f);
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ['(address,address,address[],address[],uint256,uint256)'],
    [[params.routerBuy, params.routerSell, params.pathBuy, params.pathSell, params.minProfit, params.deadline]]
  );
  const iface = new ethers.Interface(artifact.abi);

  // msg.sender is the pool and initiator is the contract, so only the in-flight flag can reject this.
  let err;
  try {
    await f.pool.connect(owner).rawExecuteOperation.staticCall(
      f.addrs.arb,
      f.addrs.weth,
      plan.amountIn,
      0n,
      f.addrs.arb,
      encoded
    );
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'raw pool callback outside executeArbitrage must revert');
  assert.equal(chain.decodeRevert(iface, err).name, 'NotInFlight');
  assert.equal(await f.weth.balanceOf(owner.address), 0n);
});

test('executeOperation rejects callback params that differ from what executeArbitrage encoded', async () => {
  const f = await deployFixture();
  const plan = planX();
  const params = await paramsX(f, { minProfit: plan.netProfit });
  const iface = new ethers.Interface(artifact.abi);

  await wait(f.pool.setTamperParams(true));
  let err;
  try {
    await f.arb.executeArbitrage.staticCall(f.addrs.weth, plan.amountIn, params);
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'tampered callback params must revert');
  assert.equal(chain.decodeRevert(iface, err).name, 'BadParams');
});

test('parameter validation rejects malformed routes with BadParams', async () => {
  const f = await deployFixture();
  const plan = planX();
  const iface = new ethers.Interface(artifact.abi);
  const base = await paramsX(f);

  const cases = [
    ['same router', { routerSell: base.routerBuy }],
    ['expired deadline', { deadline: 1n }],
    ['pathBuy does not start with asset', { pathBuy: [f.addrs.usdc, f.addrs.usdc] }],
    ['pathSell does not end with asset', { pathSell: [f.addrs.usdc, f.addrs.usdc] }],
    ['mid tokens differ', { pathSell: [f.addrs.weth, f.addrs.weth] }],
    ['zero router', { routerBuy: ethers.ZeroAddress }],
    ['path too short', { pathBuy: [f.addrs.weth] }],
  ];

  for (const [label, override] of cases) {
    let err;
    try {
      await f.arb.executeArbitrage.staticCall(f.addrs.weth, plan.amountIn, { ...base, ...override });
    } catch (e) {
      err = e;
    }
    assert.ok(err, `${label}: expected a revert`);
    assert.equal(chain.decodeRevert(iface, err).name, 'BadParams', `${label}: expected BadParams`);
  }

  // Zero amount is rejected before touching the flash loan.
  let err;
  try {
    await f.arb.executeArbitrage.staticCall(f.addrs.weth, 0n, base);
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.equal(chain.decodeRevert(iface, err).name, 'BadParams');
});

test('USDT-style token (no return values, approve requires reset to zero) works end-to-end', async () => {
  const f = await deployFixture();
  const plan = planY();
  assert.equal(plan.leg1.pool.name, 'routerC', 'first swap: buy WETH with borrowed USDT on the cheap pool');
  assert.equal(plan.leg2.pool.name, 'routerD', 'second swap: sell WETH for USDT on the expensive pool');
  assert.ok(plan.netProfit > 0n);

  const params = await paramsY(f, { minProfit: plan.netProfit });
  const receipt = await wait(f.arb.executeArbitrage(f.addrs.usdt, plan.amountIn, params));
  assert.equal(receipt.status, 1);

  assert.equal(await f.usdt.balanceOf(owner.address), plan.netProfit);
  assert.equal(await f.usdt.balanceOf(f.addrs.arb), 0n);
  assert.equal(await f.weth.balanceOf(f.addrs.arb), 0n);
  assert.equal(await f.usdt.balanceOf(f.addrs.pool), POOL_USDT + plan.premium);

  const ev = parseArbEvent(receipt);
  assert.ok(ev);
  assert.equal(ev.args.profit, plan.netProfit);
  assert.equal(ev.args.asset.toLowerCase(), f.addrs.usdt.toLowerCase());
});

test('pre-existing contract balances are protected and sweep recovers tokens and native currency', async () => {
  const f = await deployFixture();
  const plan = planX();

  // Someone sends 3 WETH and 1 ETH to the contract before the trade.
  await wait(f.weth.mint(f.addrs.arb, P('3', 18)));
  await wait(owner.sendTransaction({ to: f.addrs.arb, value: P('1', 18) }));

  const params = await paramsX(f, { minProfit: plan.netProfit });
  const receipt = await wait(f.arb.executeArbitrage(f.addrs.weth, plan.amountIn, params));
  assert.equal(receipt.status, 1);

  // Only the trading profit is forwarded; the pre-existing 3 WETH stays in the contract.
  assert.equal(await f.weth.balanceOf(owner.address), plan.netProfit);
  assert.equal(await f.weth.balanceOf(f.addrs.arb), P('3', 18));

  const before = await f.weth.balanceOf(owner.address);
  await wait(f.arb.sweep(f.addrs.weth));
  assert.equal(await f.weth.balanceOf(owner.address), before + P('3', 18));
  assert.equal(await f.weth.balanceOf(f.addrs.arb), 0n);

  const ethBefore = await provider.getBalance(owner.address);
  const sweepReceipt = await wait(f.arb.sweepNative());
  const gasCost = sweepReceipt.gasUsed * sweepReceipt.gasPrice;
  const ethAfter = await provider.getBalance(owner.address);
  assert.equal(ethAfter - ethBefore + gasCost, P('1', 18));
  assert.equal(await provider.getBalance(f.addrs.arb), 0n);
});

test('pre-existing intermediate-token balance is not spent by the arbitrage', async () => {
  const f = await deployFixture();
  const plan = planX(); // borrow WETH -> mid USDC on routerB -> back to WETH on routerA
  assert.equal(plan.leg1.pool.name, 'routerB');
  assert.equal(plan.leg2.pool.name, 'routerA');
  assert.ok(plan.netProfit > 0n);

  // Someone sends 25,000 USDC (the intermediate token) to the contract before the trade.
  const preexistingUsdc = P('25000', 6);
  await wait(f.usdc.mint(f.addrs.arb, preexistingUsdc));
  assert.equal(await f.usdc.balanceOf(f.addrs.arb), preexistingUsdc);

  const params = await paramsX(f, { minProfit: plan.netProfit });
  const receipt = await wait(f.arb.executeArbitrage(f.addrs.weth, plan.amountIn, params));
  assert.equal(receipt.status, 1);

  // Only leg 1's USDC output was routed through leg 2: the pre-existing USDC stays untouched.
  assert.equal(await f.usdc.balanceOf(f.addrs.arb), preexistingUsdc, 'pre-existing intermediate balance must not be spent');
  assert.equal(await f.weth.balanceOf(owner.address), plan.netProfit, 'profit matches the model without the pre-existing USDC');
  assert.equal(await f.routerA.reserveOf(f.addrs.usdc), USDC_RES_A + plan.out1, 'routerA received only the first swap output');
  assert.equal(await f.routerB.reserveOf(f.addrs.usdc), USDC_RES_B - plan.out1, 'routerB sent only the first swap output');

  const ev = parseArbEvent(receipt);
  assert.ok(ev);
  assert.equal(ev.args.profit, plan.netProfit);
  assert.equal(ev.args.asset.toLowerCase(), f.addrs.weth.toLowerCase());

  // The untouched intermediate balance is still recoverable by the owner.
  await wait(f.arb.sweep(f.addrs.usdc));
  assert.equal(await f.usdc.balanceOf(f.addrs.arb), 0n);
  assert.equal(await f.usdc.balanceOf(owner.address), preexistingUsdc);
});

test('zero intermediate output reverts with BadParams and leaves balances unchanged', async () => {
  const f = await deployFixture();
  const plan = planX();

  // A router with a 100% fee pulls the borrowed WETH but delivers zero USDC on leg 1.
  const zeroRouter = await deploy('MockRouter', 10000);
  const zeroAddr = await zeroRouter.getAddress();
  await wait(zeroRouter.setReserve(f.addrs.weth, WETH_RES_B));
  await wait(zeroRouter.setReserve(f.addrs.usdc, USDC_RES_B));
  await wait(f.arb.setRouterAllowed(zeroAddr, true));

  const preexistingUsdc = P('100', 6);
  await wait(f.usdc.mint(f.addrs.arb, preexistingUsdc));

  const params = await paramsX(f, { routerBuy: zeroAddr });
  const iface = new ethers.Interface(artifact.abi);
  let err;
  try {
    await f.arb.executeArbitrage.staticCall(f.addrs.weth, plan.amountIn, params);
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'zero intermediate output must revert');
  assert.equal(chain.decodeRevert(iface, err).name, 'BadParams');

  assert.equal(await f.usdc.balanceOf(f.addrs.arb), preexistingUsdc, 'pre-existing intermediate balance stays untouched');
  assert.equal(await f.weth.balanceOf(f.addrs.arb), 0n);
  assert.equal(await f.weth.balanceOf(owner.address), 0n);
});

test('chain helpers: simulateExecute and sendExecute drive the deployed contract', async () => {
  const f = await deployFixture();
  const plan = planX();
  const okParams = await paramsX(f, { minProfit: plan.netProfit });

  const sim = await chain.simulateExecute({
    provider, artifact, contractAddress: f.addrs.arb, from: owner.address, asset: f.addrs.weth, amount: plan.amountIn, params: okParams,
  });
  assert.equal(sim.ok, true);
  assert.equal(sim.profit, plan.netProfit);

  const badParams = await paramsX(f, { minProfit: plan.netProfit + 1n });
  const simFail = await chain.simulateExecute({
    provider, artifact, contractAddress: f.addrs.arb, from: owner.address, asset: f.addrs.weth, amount: plan.amountIn, params: badParams,
  });
  assert.equal(simFail.ok, false);
  assert.equal(simFail.revert.name, 'NotProfitable');
  assert.deepEqual(simFail.revert.args, [plan.netProfit.toString(), (plan.netProfit + 1n).toString()]);

  const sent = await chain.sendExecute({
    signer: owner, artifact, contractAddress: f.addrs.arb, asset: f.addrs.weth, amount: plan.amountIn, params: okParams,
  });
  assert.equal(sent.status, 1);
  assert.ok(sent.event, 'ArbExecuted event parsed from receipt');
  assert.equal(sent.event.profit, plan.netProfit);
  assert.equal(sent.feeWei, sent.gasUsed * sent.effectiveGasPrice);
  assert.equal(await f.weth.balanceOf(owner.address), plan.netProfit);
});

test('Step 5: estimateExecuteGas uses eth_estimateGas on the real entry point and sendExecute honors explicit fees', async () => {
  const f = await deployFixture();
  const plan = planX();
  const okParams = await paramsX(f, { minProfit: plan.netProfit });

  // eth_estimateGas on the legacy Aave entry point returns a sane gas figure.
  const gas = await chain.estimateExecuteGas({
    provider,
    artifact,
    contractAddress: f.addrs.arb,
    from: owner.address,
    asset: f.addrs.weth,
    amount: plan.amountIn,
    params: okParams,
  });
  assert.ok(gas > 100_000n && gas < 1_000_000n, `unexpected eth_estimateGas result ${gas}`);

  // The same helper selects the Balancer entry point when flashProvider === 'balancer'.
  await installBalancerVault({ feePercentage: 0n });
  await wait(f.weth.mint(BALANCER_VAULT, POOL_WETH));
  const balProfit = plan.out2 - plan.amountIn;
  const balParams = await paramsX(f, { minProfit: balProfit });
  const balGas = await chain.estimateExecuteGas({
    provider,
    artifact,
    contractAddress: f.addrs.arb,
    from: owner.address,
    asset: f.addrs.weth,
    amount: plan.amountIn,
    params: balParams,
    flashProvider: 'balancer',
  });
  assert.ok(balGas > 100_000n && balGas < 1_000_000n, `unexpected Balancer eth_estimateGas result ${balGas}`);

  // A reverting call propagates the decoded custom error (so callers can fall back with a reason).
  const badParams = await paramsX(f, { minProfit: plan.netProfit + 1n });
  let revertErr;
  try {
    await chain.estimateExecuteGas({
      provider,
      artifact,
      contractAddress: f.addrs.arb,
      from: owner.address,
      asset: f.addrs.weth,
      amount: plan.amountIn,
      params: badParams,
    });
  } catch (e) {
    revertErr = e;
  }
  assert.ok(revertErr, 'estimateExecuteGas must throw when the call reverts');
  assert.equal(revertErr.revert.name, 'NotProfitable');
  assert.deepEqual(revertErr.revert.args, [plan.netProfit.toString(), (plan.netProfit + 1n).toString()]);

  // Per-chain fee handling: EIP-1559 sends an explicit type-2 tx (maxFeePerGas + maxPriorityFeePerGas).
  const feeInfo = await chain.getFeeInfo(provider);
  assert.equal(feeInfo.eip1559, true, 'local Hardhat blocks have a live baseFeePerGas');
  const maxFeePerGas = feeInfo.maxFeePerGas + 10_000_000_000n;
  const maxPriorityFeePerGas = feeInfo.maxPriorityFeePerGas + 1_000_000_000n;
  const sent1559 = await chain.sendExecute({
    signer: owner,
    artifact,
    contractAddress: f.addrs.arb,
    asset: f.addrs.weth,
    amount: plan.amountIn,
    params: okParams,
    maxFeePerGas,
    maxPriorityFeePerGas,
  });
  assert.equal(sent1559.status, 1);
  assert.equal(sent1559.event.profit, plan.netProfit);
  const tx1559 = await provider.getTransaction(sent1559.txHash);
  assert.equal(tx1559.type, 2);
  assert.equal(tx1559.maxFeePerGas, maxFeePerGas);
  assert.equal(tx1559.maxPriorityFeePerGas, maxPriorityFeePerGas);
  const block1559 = await provider.getBlock(sent1559.blockNumber);
  assert.equal(sent1559.effectiveGasPrice, block1559.baseFeePerGas + maxPriorityFeePerGas);
  assert.equal(sent1559.feeWei, sent1559.gasUsed * sent1559.effectiveGasPrice);

  // Legacy chains (e.g. BSC) send an explicit type-0 tx with gasPrice. A fresh fixture is needed
  // because the profitable arbitrage above already moved both pools to their no-arb price.
  const f2 = await deployFixture();
  const legacyGasPrice = feeInfo.maxFeePerGas + 20_000_000_000n;
  const sentLegacy = await chain.sendExecute({
    signer: owner,
    artifact,
    contractAddress: f2.addrs.arb,
    asset: f2.addrs.weth,
    amount: plan.amountIn,
    params: await paramsX(f2, { minProfit: plan.netProfit }),
    gasPrice: legacyGasPrice,
  });
  assert.equal(sentLegacy.status, 1);
  const txLegacy = await provider.getTransaction(sentLegacy.txHash);
  assert.equal(txLegacy.type, 0);
  assert.equal(txLegacy.gasPrice, legacyGasPrice);
  assert.equal(sentLegacy.effectiveGasPrice, legacyGasPrice);
});

// ---------------------------------------------------------------------------------------------
// Step 3: router whitelist + generic V2/V3 swap-leg entry point
// ---------------------------------------------------------------------------------------------

function v2Leg(f, overrides = {}) {
  return {
    kind: 0,
    router: f.addrs.b,
    tokenIn: f.addrs.weth,
    tokenOut: f.addrs.usdc,
    fee: 0,
    amountOutMin: 0n,
    ...overrides,
  };
}

function v3Leg(router, tokenIn, tokenOut, fee, amountOutMin = 0n) {
  return { kind: 1, router, tokenIn, tokenOut, fee, amountOutMin };
}

test('router whitelist: owner-only, rejects zero/EOA, and blocks unlisted routers on both entry points', async () => {
  const f = await deployFixture();
  const iface = new ethers.Interface(artifact.abi);
  const plan = planX();

  const expectRevert = async (fn, name, args) => {
    let err;
    try {
      await fn();
    } catch (e) {
      err = e;
    }
    assert.ok(err, `expected ${name}`);
    const decoded = chain.decodeRevert(iface, err);
    assert.equal(decoded.name, name);
    if (args) assert.deepEqual(decoded.args, args);
  };

  await expectRevert(() => f.arb.connect(other).setRouterAllowed.staticCall(other.address, true), 'NotOwner');
  await expectRevert(() => f.arb.setRouterAllowed.staticCall(ethers.ZeroAddress, true), 'BadParams');
  // An EOA cannot be whitelisted because it has no contract code.
  await expectRevert(() => f.arb.setRouterAllowed.staticCall(other.address, true), 'BadParams');

  // Revoking an allowed router takes effect for both legacy and advanced paths.
  await wait(f.arb.setRouterAllowed(f.addrs.b, false));
  assert.equal(await f.arb.isRouterAllowed(f.addrs.b), false);
  await expectRevert(
    () => f.arb.executeArbitrage.staticCall(f.addrs.weth, plan.amountIn, paramsXFor(f)),
    'RouterNotAllowed',
    [f.addrs.b]
  );

  const adv = {
    legs: [
      v2Leg(f, { router: f.addrs.b }),
      v2Leg(f, { router: f.addrs.a, tokenIn: f.addrs.usdc, tokenOut: f.addrs.weth }),
    ],
    minProfit: 0n,
    deadline: BigInt((await provider.getBlock('latest')).timestamp + 600),
  };
  await expectRevert(
    () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, plan.amountIn, adv),
    'RouterNotAllowed',
    [f.addrs.b]
  );

  // A fresh V3 router is also denied until the owner explicitly enables it.
  const v3 = await deploy('MockV3Router');
  const v3Addr = await v3.getAddress();
  await wait(v3.setReserve(f.addrs.weth, 3000, WETH_RES_B));
  await wait(v3.setReserve(f.addrs.usdc, 3000, USDC_RES_B));
  assert.equal(await f.arb.isRouterAllowed(v3Addr), false);
  adv.legs[0] = v3Leg(v3Addr, f.addrs.weth, f.addrs.usdc, 3000);
  await expectRevert(
    () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, plan.amountIn, adv),
    'RouterNotAllowed',
    [v3Addr]
  );

  // Enabling a real contract succeeds and emits the event; re-enabling the revoked router too.
  await wait(f.arb.setRouterAllowed(v3Addr, true));
  await wait(f.arb.setRouterAllowed(f.addrs.b, true));
  assert.equal(await f.arb.isRouterAllowed(v3Addr), true);
  const receipt = await wait(f.arb.setRouterAllowed(f.addrs.c, false));
  const ev = receipt.logs
    .map((log) => {
      try {
        return iface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((e) => e && e.name === 'RouterAllowed');
  assert.ok(ev);
  assert.equal(ev.args.router.toLowerCase(), f.addrs.c.toLowerCase());
  assert.equal(ev.args.allowed, false);
});

function paramsXFor(f) {
  // Sync helper used by staticCall paths where we only need valid routing fields.
  return {
    routerBuy: f.addrs.b,
    routerSell: f.addrs.a,
    pathBuy: [f.addrs.weth, f.addrs.usdc],
    pathSell: [f.addrs.usdc, f.addrs.weth],
    minProfit: 0n,
    deadline: 9_999_999_999n,
  };
}

test('executeArbitrageAdvanced supports V3->V2, V2->V3 and V3->V3 across fee tiers', async () => {
  const f = await deployFixture();
  const v3 = await deploy('MockV3Router');
  const v3Addr = await v3.getAddress();
  await wait(f.arb.setRouterAllowed(v3Addr, true));

  // Same V3 router, two different fee tiers with different prices (fee 500 = 5 bps cheap,
  // fee 3000 = 30 bps expensive). Reserves mirror routerB (expensive USDC) and routerA (cheap USDC).
  await wait(v3.setReserve(f.addrs.weth, 3000, WETH_RES_B));
  await wait(v3.setReserve(f.addrs.usdc, 3000, USDC_RES_B));
  await wait(v3.setReserve(f.addrs.weth, 500, WETH_RES_A));
  await wait(v3.setReserve(f.addrs.usdc, 500, USDC_RES_A));
  await wait(v3.setReserve(f.addrs.weth, 4000, WETH_RES_B));
  await wait(v3.setReserve(f.addrs.usdc, 4000, USDC_RES_B));
  await wait(v3.setReserve(f.addrs.weth, 2500, WETH_RES_A));
  await wait(v3.setReserve(f.addrs.usdc, 2500, USDC_RES_A));
  await wait(f.weth.mint(v3Addr, 2n * (WETH_RES_A + WETH_RES_B)));
  await wait(f.usdc.mint(v3Addr, 2n * (USDC_RES_A + USDC_RES_B)));

  // Keep pre-existing balances in the contract to prove the advanced path never spends them either.
  const preWeth = P('0.5', 18);
  const preUsdc = P('100', 6);
  await wait(f.weth.mint(f.addrs.arb, preWeth));
  await wait(f.usdc.mint(f.addrs.arb, preUsdc));

  const amount = P('10', 18);
  const premium = flashPremium(amount, 5);
  const deadline = await latestDeadline();

  async function expectAdvancedProfit(label, legs, reserves) {
    // Model the whole chain: every hop floors its own output, and each leg here sits on its own
    // router, so the reserves observed by leg i are the ones passed in.
    const outs = [];
    let current = amount;
    for (let i = 0; i < legs.length; i += 1) {
      const r = reserves[i];
      current = getAmountOut(current, r.reserveIn, r.reserveOut, r.feeBps);
      outs.push(current);
    }
    const out2 = outs[outs.length - 1];
    const profit = out2 - amount - premium;
    assert.ok(profit > 0n, `${label}: expected positive modelled profit`);

    const ownerBefore = await f.weth.balanceOf(owner.address);
    const params = {
      legs: legs.map((leg, i) => ({ ...leg, amountOutMin: outs[i] - 1n })),
      minProfit: profit,
      deadline,
    };
    const receipt = await wait(f.arb.executeArbitrageAdvanced(f.addrs.weth, amount, params));
    assert.equal(receipt.status, 1, label);

    assert.equal((await f.weth.balanceOf(owner.address)) - ownerBefore, profit, `${label}: exact profit forwarded`);
    assert.equal(await f.weth.balanceOf(f.addrs.arb), preWeth, `${label}: pre-existing WETH untouched`);
    assert.equal(await f.usdc.balanceOf(f.addrs.arb), preUsdc, `${label}: pre-existing USDC untouched`);
    const ev = parseArbEvent(receipt);
    assert.ok(ev, `${label}: ArbExecuted emitted`);
    assert.equal(ev.args.profit, profit);
    assert.equal(ev.args.premium, premium);
    assert.equal(ev.args.asset.toLowerCase(), f.addrs.weth.toLowerCase());
  }

  // V3 (fee 3000, expensive USDC) -> V2 routerA (cheap USDC): WETH -> USDC -> WETH.
  await expectAdvancedProfit(
    'V3->V2',
    [
      v3Leg(v3Addr, f.addrs.weth, f.addrs.usdc, 3000),
      v2Leg(f, { router: f.addrs.a, tokenIn: f.addrs.usdc, tokenOut: f.addrs.weth }),
    ],
    [
      { reserveIn: WETH_RES_B, reserveOut: USDC_RES_B, feeBps: 30 },
      { reserveIn: USDC_RES_A, reserveOut: WETH_RES_A, feeBps: 30 },
    ]
  );

  // V2 routerB (expensive USDC) -> V3 fee 500 (cheap USDC): WETH -> USDC -> WETH.
  // This uses a fresh fee tier and routerB, so initial A/B reserves still describe the trade.
  await expectAdvancedProfit(
    'V2->V3',
    [
      v2Leg(f, { router: f.addrs.b }),
      v3Leg(v3Addr, f.addrs.usdc, f.addrs.weth, 500),
    ],
    [
      { reserveIn: WETH_RES_B, reserveOut: USDC_RES_B, feeBps: 30 },
      { reserveIn: USDC_RES_A, reserveOut: WETH_RES_A, feeBps: 5 },
    ]
  );

  // V3 fee 4000 (40 bps, expensive) -> V3 fee 2500 (25 bps, cheap): same router in both legs
  // is allowed by the advanced entry point across distinct fee tiers.
  await expectAdvancedProfit(
    'V3->V3 fee tiers',
    [
      v3Leg(v3Addr, f.addrs.weth, f.addrs.usdc, 4000),
      v3Leg(v3Addr, f.addrs.usdc, f.addrs.weth, 2500),
    ],
    [
      { reserveIn: WETH_RES_B, reserveOut: USDC_RES_B, feeBps: 40 },
      { reserveIn: USDC_RES_A, reserveOut: WETH_RES_A, feeBps: 25 },
    ]
  );
});

test('executeArbitrageAdvanced runs a three-leg WETH -> USDC -> USDT -> WETH cycle', async () => {
  const f = await deployFixture();

  // Third pool: USDC/USDT at parity so the triangle closes. Each leg runs on its own router,
  // so every leg observes its initial reserves (the same assumption the model makes).
  const routerE = await deploy('MockRouter', 30);
  const e = await routerE.getAddress();
  await wait(f.usdc.mint(e, P('1000000', 6)));
  await wait(f.usdt.mint(e, P('1000000', 6)));
  await wait(routerE.setReserve(f.addrs.usdc, P('1000000', 6)));
  await wait(routerE.setReserve(f.addrs.usdt, P('1000000', 6)));
  await wait(f.arb.setRouterAllowed(e, true));

  const amount = P('2', 18);
  const premium = flashPremium(amount, 5);
  const deadline = await latestDeadline();

  const legs = [
    // Borrow WETH and sell it where USDC is richest (routerB: 3,150 USDC/WETH).
    v2Leg(f, { router: f.addrs.b, tokenIn: f.addrs.weth, tokenOut: f.addrs.usdc }),
    // Cross to USDT at parity on the fresh routerE.
    v2Leg(f, { router: e, tokenIn: f.addrs.usdc, tokenOut: f.addrs.usdt }),
    // Buy WETH back where it is cheapest in USDT (routerC: 3,000 USDT/WETH).
    v2Leg(f, { router: f.addrs.c, tokenIn: f.addrs.usdt, tokenOut: f.addrs.weth }),
  ];
  const reserves = [
    { reserveIn: WETH_RES_B, reserveOut: USDC_RES_B, feeBps: 30 },
    { reserveIn: P('1000000', 6), reserveOut: P('1000000', 6), feeBps: 30 },
    { reserveIn: USDC_RES_A, reserveOut: WETH_RES_A, feeBps: 30 }, // routerC holds 3,000,000 USDT / 1,000 WETH
  ];

  const outs = [];
  let current = amount;
  for (let i = 0; i < legs.length; i += 1) {
    current = getAmountOut(current, reserves[i].reserveIn, reserves[i].reserveOut, reserves[i].feeBps);
    outs.push(current);
  }
  const profit = outs[outs.length - 1] - amount - premium;
  assert.ok(profit > 0n, 'three-leg cycle must model a positive profit');

  const ownerBefore = await f.weth.balanceOf(owner.address);
  const receipt = await wait(
    f.arb.executeArbitrageAdvanced(f.addrs.weth, amount, {
      legs: legs.map((leg, i) => ({ ...leg, amountOutMin: outs[i] - 1n })),
      minProfit: profit,
      deadline,
    })
  );
  assert.equal(receipt.status, 1);

  assert.equal((await f.weth.balanceOf(owner.address)) - ownerBefore, profit, 'exact profit forwarded');
  assert.equal(await f.weth.balanceOf(f.addrs.arb), 0n, 'contract keeps no WETH');
  assert.equal(await f.usdc.balanceOf(f.addrs.arb), 0n, 'no USDC left behind');
  assert.equal(await f.usdt.balanceOf(f.addrs.arb), 0n, 'no USDT left behind');
  const ev = parseArbEvent(receipt);
  assert.ok(ev, 'ArbExecuted emitted');
  assert.equal(ev.args.profit, profit);
  assert.equal(ev.args.premium, premium);
  assert.equal(ev.args.asset.toLowerCase(), f.addrs.weth.toLowerCase());
});

test('executeArbitrageAdvanced validates legs, enforces amountOutMin, and keeps reverts atomic', async () => {
  const f = await deployFixture();
  const iface = new ethers.Interface(artifact.abi);
  const v3 = await deploy('MockV3Router');
  const v3Addr = await v3.getAddress();
  await wait(v3.setReserve(f.addrs.weth, 3000, WETH_RES_B));
  await wait(v3.setReserve(f.addrs.usdc, 3000, USDC_RES_B));
  await wait(f.weth.mint(v3Addr, WETH_RES_B));
  await wait(f.usdc.mint(v3Addr, USDC_RES_B));
  await wait(f.arb.setRouterAllowed(v3Addr, true));

  const amount = P('10', 18);
  const base = {
    legs: [
      v3Leg(v3Addr, f.addrs.weth, f.addrs.usdc, 3000),
      v2Leg(f, { router: f.addrs.a, tokenIn: f.addrs.usdc, tokenOut: f.addrs.weth }),
    ],
    minProfit: 0n,
    deadline: await latestDeadline(),
  };

  const expectRevert = async (tx, name, args) => {
    let err;
    try {
      await tx();
    } catch (e) {
      err = e;
    }
    assert.ok(err, `expected revert ${name}`);
    const decoded = chain.decodeRevert(iface, err);
    assert.equal(decoded.name, name);
    if (args) assert.deepEqual(decoded.args, args);
  };

  // Swaps one leg of the base cycle while keeping everything else intact.
  const withLeg = (index, overrides) => ({
    ...base,
    legs: base.legs.map((leg, i) => (i === index ? { ...leg, ...overrides } : leg)),
  });

  const invalid = [
    ['zero amount', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, 0n, base)],
    ['expired deadline', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, { ...base, deadline: 1n })],
    ['zero legs', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, { ...base, legs: [] })],
    ['fewer than two legs', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, { ...base, legs: [base.legs[0]] })],
    ['more legs than MAX_LEGS', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, { ...base, legs: Array.from({ length: 9 }, () => base.legs[0]) })],
    ['leg1 tokenIn != asset', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { tokenIn: f.addrs.usdc }))],
    ['leg1 tokenOut == asset', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { tokenOut: f.addrs.weth }))],
    ['leg2 tokenIn != leg1 tokenOut', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(1, { tokenIn: f.addrs.weth }))],
    ['leg2 tokenOut != asset', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(1, { tokenOut: f.addrs.usdc }))],
    ['same leg tokens', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { tokenOut: f.addrs.weth }))],
    ['broken chain between legs', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, {
      ...base,
      legs: [
        base.legs[0], // WETH -> USDC
        v2Leg(f, { router: f.addrs.a, tokenIn: f.addrs.usdt, tokenOut: f.addrs.usdc }), // USDT -> USDC breaks the chain
        v2Leg(f, { router: f.addrs.c, tokenIn: f.addrs.usdc, tokenOut: f.addrs.weth }),
      ],
    })],
    ['intermediate leg ends on the borrowed asset', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, {
      ...base,
      legs: [
        base.legs[0], // WETH -> USDC
        v2Leg(f, { router: f.addrs.a, tokenIn: f.addrs.usdc, tokenOut: f.addrs.weth }), // back to WETH too early
        v2Leg(f, { router: f.addrs.b, tokenIn: f.addrs.weth, tokenOut: f.addrs.usdt }),
        v2Leg(f, { router: f.addrs.c, tokenIn: f.addrs.usdt, tokenOut: f.addrs.weth }),
      ],
    })],
    ['zero router', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { router: ethers.ZeroAddress }))],
    ['zero tokenIn', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { tokenIn: ethers.ZeroAddress }))],
    ['zero tokenOut', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { tokenOut: ethers.ZeroAddress }))],
    ['unknown kind', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { kind: 2 }))],
    ['V2 with non-zero fee', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(1, { fee: 3000 }))],
    ['V3 with zero fee', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { fee: 0 }))],
    ['V3 fee >= 1e6', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { fee: 1_000_000 }))],
    ['V3 fee not whole bps', () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { fee: 150 }))],
  ];
  for (const [label, tx] of invalid) {
    await expectRevert(tx, 'BadParams');
  }

  // minProfit above actual reverts with NotProfitable and moves nothing.
  const paramsHighProfit = { ...base, minProfit: P('1000', 18) };
  const poolBefore = await f.weth.balanceOf(f.addrs.pool);
  const ownerBefore = await f.weth.balanceOf(owner.address);
  await expectRevert(
    () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, paramsHighProfit),
    'NotProfitable'
  );
  assert.equal(await f.weth.balanceOf(f.addrs.pool), poolBefore);
  assert.equal(await f.weth.balanceOf(owner.address), ownerBefore);

  // Route still reverts if the router itself fails amountOutMin...
  const out1 = getAmountOut(amount, WETH_RES_B, USDC_RES_B, 30);
  let err;
  try {
    await f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { amountOutMin: out1 + 1n }));
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'high amountOutMin must revert');

  // ...and the contract re-checks the actual balance delta when a router skips its own check.
  await wait(v3.setSkipMinOutCheck(true));
  await expectRevert(
    () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { amountOutMin: out1 + 1n })),
    'InsufficientOutput',
    [out1.toString(), (out1 + 1n).toString()]
  );

  // The same router returning zero output is rejected as BadParams, leaving balances unchanged.
  await wait(v3.setReserve(f.addrs.weth, 4000, WETH_RES_B));
  await wait(v3.setReserve(f.addrs.usdc, 4000, 1n));
  await expectRevert(
    () => f.arb.executeArbitrageAdvanced.staticCall(f.addrs.weth, amount, withLeg(0, { fee: 4000 })),
    'BadParams'
  );
});

test('chain.quoteV3ExactInputSingle matches the mock V3 pool quote (QuoterV2 ABI)', async () => {
  const f = await deployFixture();
  const v3 = await deploy('MockV3Router');
  const v3Addr = await v3.getAddress();
  await wait(v3.setReserve(f.addrs.weth, 3000, WETH_RES_B));
  await wait(v3.setReserve(f.addrs.usdc, 3000, USDC_RES_B));
  const quoter = await deploy('MockQuoterV2', v3Addr);
  const quoterAddr = await quoter.getAddress();

  const amountIn = P('2', 18);
  const expected = getAmountOut(amountIn, WETH_RES_B, USDC_RES_B, 30);
  const quoted = await chain.quoteV3ExactInputSingle({
    provider,
    quoter: quoterAddr,
    tokenIn: f.addrs.weth,
    tokenOut: f.addrs.usdc,
    amountIn,
    fee: 3000,
  });
  assert.equal(quoted, expected);
  assert.equal(await v3.quote(f.addrs.weth, f.addrs.usdc, amountIn, 3000), expected);
  assert.equal(
    await chain.quoteV3ExactInputSingle({
      provider,
      quoter: quoterAddr,
      tokenIn: f.addrs.weth,
      tokenOut: f.addrs.usdc,
      amountIn: 0n,
      fee: 3000,
    }),
    0n
  );
});

// ---------------------------------------------------------------------------------------------
// Step 4: Balancer V2 Vault flash-loan provider
// ---------------------------------------------------------------------------------------------

const BALANCER_VAULT = '0xBA12222222228d8Ba445958a75a0704d566BF2C8';

/**
 * Deploys a MockProtocolFeesCollector + MockBalancerVault and installs the Vault runtime code at
 * the canonical Balancer Vault address via hardhat_setCode. Immutables stay embedded in the code,
 * so flashLoan/getProtocolFeesCollector behave exactly like the real Vault interface.
 */
async function installBalancerVault({ feePercentage = 0n, behavior = 0 } = {}) {
  const collector = await deploy('MockProtocolFeesCollector', BALANCER_VAULT, feePercentage);
  const collectorAddress = await collector.getAddress();
  const mock = await deploy('MockBalancerVault', collectorAddress, behavior);
  const code = await provider.getCode(await mock.getAddress());
  await provider.send('hardhat_setCode', [BALANCER_VAULT, code]);
  const vault = new ethers.Contract(BALANCER_VAULT, mocks.MockBalancerVault.abi, owner);
  return { collector, collectorAddress, vault };
}

test('executeArbitrageBalancer borrows from the Balancer Vault, repays it, and forwards exact profit', async () => {
  const f = await deployFixture();
  await installBalancerVault({ feePercentage: 0n });
  await wait(f.weth.mint(BALANCER_VAULT, POOL_WETH));
  const plan = planX();
  const profit = plan.out2 - plan.amountIn; // zero live Balancer fee
  assert.ok(profit > 0n);

  const aavePoolBefore = await f.weth.balanceOf(f.addrs.pool);
  const vaultBefore = await f.weth.balanceOf(BALANCER_VAULT);
  const receipt = await wait(
    f.arb.executeArbitrageBalancer(f.addrs.weth, plan.amountIn, await paramsX(f, { minProfit: profit }))
  );
  assert.equal(receipt.status, 1);

  assert.equal(await f.weth.balanceOf(owner.address), profit, 'owner receives exact profit');
  assert.equal((await f.weth.balanceOf(BALANCER_VAULT)) - vaultBefore, 0n, 'zero-fee Vault repaid in full');
  assert.equal(await f.weth.balanceOf(f.addrs.arb), 0n, 'contract keeps nothing');
  assert.equal(await f.usdc.balanceOf(f.addrs.arb), 0n, 'no intermediate token left behind');
  assert.equal(await f.weth.balanceOf(f.addrs.pool), aavePoolBefore, 'Aave pool untouched');

  const ev = parseArbEvent(receipt);
  assert.ok(ev, 'ArbExecuted emitted');
  assert.equal(ev.args.asset.toLowerCase(), f.addrs.weth.toLowerCase());
  assert.equal(ev.args.amount, plan.amountIn);
  assert.equal(ev.args.premium, 0n);
  assert.equal(ev.args.profit, profit);
});

test('executeArbitrageAdvancedBalancer charges the live collector fee (FixedPoint.mulUp rounding)', async () => {
  const f = await deployFixture();
  const feePercentage = 1n; // 1e-18 fixed point -> 10 WETH * 1 / 1e18 = 10 wei rounded up
  await installBalancerVault({ feePercentage });
  await wait(f.weth.mint(BALANCER_VAULT, POOL_WETH));

  const amount = P('10', 18);
  const out1 = getAmountOut(amount, WETH_RES_B, USDC_RES_B, 30);
  const out2 = getAmountOut(out1, USDC_RES_A, WETH_RES_A, 30);
  const fee = balancerFlashFee(amount, feePercentage);
  assert.equal(fee, 10n, 'fee must round up to the nearest wei');
  const profit = out2 - amount - fee;
  assert.ok(profit > 0n);

  const params = {
    legs: [
      { kind: 0, router: f.addrs.b, tokenIn: f.addrs.weth, tokenOut: f.addrs.usdc, fee: 0, amountOutMin: out1 - 1n },
      { kind: 0, router: f.addrs.a, tokenIn: f.addrs.usdc, tokenOut: f.addrs.weth, fee: 0, amountOutMin: out2 - 1n },
    ],
    minProfit: profit,
    deadline: await latestDeadline(),
  };
  const ownerBefore = await f.weth.balanceOf(owner.address);
  const vaultBefore = await f.weth.balanceOf(BALANCER_VAULT);
  const receipt = await wait(f.arb.executeArbitrageAdvancedBalancer(f.addrs.weth, amount, params));
  assert.equal(receipt.status, 1);

  assert.equal((await f.weth.balanceOf(owner.address)) - ownerBefore, profit, 'exact net profit forwarded');
  assert.equal((await f.weth.balanceOf(BALANCER_VAULT)) - vaultBefore, fee, 'Vault keeps exactly the flash fee');
  assert.equal(await f.weth.balanceOf(f.addrs.arb), 0n);
  const ev = parseArbEvent(receipt);
  assert.ok(ev);
  assert.equal(ev.args.premium, fee);
  assert.equal(ev.args.profit, profit);
});

test('receiveFlashLoan enforces Vault caller, in-flight state, params hash, fee match, no reentrancy, and callback completion', async () => {
  const f = await deployFixture();
  const iface = new ethers.Interface(artifact.abi);
  const decode = (err) => {
    assert.ok(err, 'expected a revert');
    return chain.decodeRevert(iface, err);
  };
  const expect = async (fn, name, args) => {
    let err;
    try {
      await fn();
    } catch (e) {
      err = e;
    }
    const dec = decode(err);
    assert.equal(dec.name, name);
    if (args) assert.deepEqual(dec.args, args);
  };
  const amount = P('10', 18);
  const plan = planX();

  // 1) Only the canonical Vault may call the callback.
  await expect(() => f.arb.receiveFlashLoan.staticCall([f.addrs.weth], [amount], [0n], '0x'), 'NotVault');

  // 2) A callback from the Vault outside an owner execute call is rejected.
  let bal = await installBalancerVault({ feePercentage: 0n });
  await expect(() => bal.vault.rawReceive(f.addrs.arb, [f.addrs.weth], [amount], [0n], '0x'), 'NotInFlight');

  // 3) Vault-provided fee must equal the fee recomputed from ProtocolFeesCollector.
  await wait(f.weth.mint(BALANCER_VAULT, POOL_WETH));
  bal = await installBalancerVault({ feePercentage: 0n, behavior: 1 });
  const params = await paramsX(f, { minProfit: 0n });
  await expect(() => f.arb.executeArbitrageBalancer.staticCall(f.addrs.weth, plan.amountIn, params), 'FeeMismatch', ['1', '0']);

  // 4) Tampered callback params fail the asset/amount/params hash binding.
  bal = await installBalancerVault({ feePercentage: 0n, behavior: 2 });
  await expect(() => f.arb.executeArbitrageBalancer.staticCall(f.addrs.weth, plan.amountIn, params), 'BadParams');

  // 5) A second callback from the Vault reverts (callbackRan guard).
  bal = await installBalancerVault({ feePercentage: 0n, behavior: 3 });
  await expect(() => f.arb.executeArbitrageBalancer.staticCall(f.addrs.weth, plan.amountIn, params), 'Reentrancy');

  // 6) A Vault that returns without calling back reverts CallbackNotExecuted.
  bal = await installBalancerVault({ feePercentage: 0n, behavior: 4 });
  await expect(() => f.arb.executeArbitrageBalancer.staticCall(f.addrs.weth, plan.amountIn, params), 'CallbackNotExecuted');

  // 7) A collector reporting more than the Vault's 1% cap is rejected.
  bal = await installBalancerVault({ feePercentage: 10n ** 16n + 1n });
  await expect(() => f.arb.executeArbitrageBalancer.staticCall(f.addrs.weth, plan.amountIn, params), 'BadParams');
});

test('chain.getBalancerFlashFee and getBalancerFlashLiquidity read and validate the live Vault/collector', async () => {
  const f = await deployFixture();
  const feePercentage = 3n * 10n ** 14n; // 0.03%
  const bal = await installBalancerVault({ feePercentage });
  const net = { id: 'test', balancer: { vault: BALANCER_VAULT, protocolFeesCollector: bal.collectorAddress } };
  const amount = P('123.456789', 18);

  const info = await chain.getBalancerFlashFee(provider, net, amount);
  assert.equal(info.feePercentage, feePercentage);
  assert.equal(info.fee, balancerFlashFee(amount, feePercentage));
  assert.equal(info.vault.toLowerCase(), BALANCER_VAULT.toLowerCase());
  assert.equal(info.collector.toLowerCase(), bal.collectorAddress.toLowerCase());

  await wait(f.weth.mint(BALANCER_VAULT, P('10', 18)));
  const liq = await chain.getBalancerFlashLiquidity(provider, net, f.addrs.weth);
  assert.equal(liq.liquidity, P('10', 18));

  await assert.rejects(
    () =>
      chain.getBalancerFlashFee(
        provider,
        { id: 'test', balancer: { vault: BALANCER_VAULT, protocolFeesCollector: f.addrs.a } },
        amount
      ),
    /does not match config/
  );
  await wait(bal.collector.setFlashLoanFeePercentage(10n ** 16n + 1n));
  await assert.rejects(() => chain.getBalancerFlashFee(provider, net, amount), /exceeds the 1% Vault cap/);

  // Zero amount yields zero fee while still reading/validating the live percentage.
  await wait(bal.collector.setFlashLoanFeePercentage(feePercentage));
  const zero = await chain.getBalancerFlashFee(provider, net, 0n);
  assert.equal(zero.fee, 0n);
  assert.equal(zero.feePercentage, feePercentage);
});
