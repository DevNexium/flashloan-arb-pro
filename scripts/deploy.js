#!/usr/bin/env node
'use strict';

/**
 * Deploys FlashLoanArbitrage to the configured network.
 *
 *   node scripts/deploy.js --network base            -> dry run (no key needed, shows what would happen)
 *   node scripts/deploy.js --network base --execute  -> real deployment (CONFIRM_REAL=yes + PRIVATE_KEY required)
 *   Default network is Base; ethereum, bsc, polygon, arbitrum, sepolia are also accepted.
 *
 * The contract owner is the deploying wallet (msg.sender in the constructor).
 */

const { ethers } = require('ethers');
const { getNetwork, resolveRpc, DEFAULT_NETWORK, enabledVenues } = require('../src/config');
const { c, rule } = require('../src/logger');
const { fmtAmount, fmtGwei } = require('../src/format');
const chain = require('../src/chain');
const { loadArtifact } = require('./compile');

const BOOLEAN_FLAGS = new Set(['execute', 'help', 'json']);

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument "${arg}"`);
    let key = arg.slice(2);
    let value;
    const eq = key.indexOf('=');
    if (eq !== -1) {
      value = key.slice(eq + 1);
      key = key.slice(0, eq);
    } else if (BOOLEAN_FLAGS.has(key)) {
      value = true;
    } else {
      value = argv[i + 1];
      if (value === undefined) throw new Error(`Missing value for --${key}`);
      i += 1;
    }
    flags[key.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = value;
  }
  return flags;
}

async function main(argv = []) {
  const flags = parseFlags(argv);
  if (flags.help) {
    console.log('Usage: node scripts/deploy.js [--network base|ethereum|bsc|polygon|arbitrum|sepolia] [--rpc <url>] [--execute]');
    console.log('Deploys FlashLoanArbitrage.sol. Dry run unless --execute is passed (needs CONFIRM_REAL=yes + PRIVATE_KEY).');
    return;
  }

  const network = getNetwork(flags.network || process.env.CHAIN || DEFAULT_NETWORK);
  const provider = await chain.createProvider(network, flags.rpc);
  const artifact = loadArtifact();
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, provider);
  const providerAddress = network.aave.addressesProvider;
  const routers = enabledVenues(network).map((d) => d.router);
  const deployData = factory.getDeployTransaction(providerAddress, routers).data;

  const [block, gasPrice] = await Promise.all([chain.readLatestBlock(provider), chain.getGasPrice(provider)]);
  let pool = null;
  try {
    pool = await new ethers.Contract(providerAddress, ['function getPool() view returns (address)'], provider).getPool();
  } catch {
    // reported below
  }
  const routerChecks = [];
  for (const dex of enabledVenues(network)) {
    const code = await provider.getCode(dex.router);
    routerChecks.push({ name: dex.name, router: dex.router, ok: code !== '0x' });
  }
  const badRouter = routerChecks.find((r) => !r.ok);

  console.log('');
  console.log(c.bold(`  DEPLOY FlashLoanArbitrage - ${network.label} (chain ${network.chainId})`));
  rule();
  console.log(`  RPC                  : ${resolveRpc(network, flags.rpc)}`);
  console.log(`  Block                : ${block.number}   gas price ${fmtGwei(gasPrice)}`);
  console.log(`  Compiler             : solc ${artifact.compiler.version} (${artifact.compiler.evmVersion}, optimizer on)`);
  console.log(`  Aave provider        : ${providerAddress}`);
  console.log(`  Aave V3 Pool (getPool): ${pool || 'UNREADABLE - check the network config / RPC'}`);
  console.log(`  Expected POOL()      : ${network.aave.pool}${pool && pool.toLowerCase() === network.aave.pool.toLowerCase() ? c.green('  (matches config)') : c.red('  (MISMATCH!)')}`);
  console.log(`  Contract owner       : the deploying wallet`);
  console.log(`  Constructor arg 1    : addressesProvider = ${providerAddress}`);
  console.log(`  Constructor arg 2    : initialRouters (${routerChecks.length} whitelisted)`);
  for (const r of routerChecks) {
    console.log(`    - ${r.name.padEnd(16)} ${r.router} ${r.ok ? c.green('(code present)') : c.red('(NO CODE!)')}`);
  }

  if (!pool || pool.toLowerCase() !== network.aave.pool.toLowerCase()) {
    throw new Error('Aave provider.getPool() does not match the configured Pool; refusing to continue');
  }
  if (badRouter) {
    throw new Error(`${badRouter.name} router ${badRouter.router} has no contract code on ${network.id}; refusing to continue`);
  }

  let estimate = null;
  const privateKey = (process.env.PRIVATE_KEY || '').trim();
  if (privateKey) {
    const wallet = chain.createWallet(provider, privateKey);
    const address = await wallet.getAddress();
    try {
      estimate = await provider.estimateGas({ from: address, data: deployData });
    } catch (err) {
      console.log(c.yellow(`  Gas estimate failed (wallet may have no ${network.nativeSymbol}): ${err.shortMessage || err.message}`));
    }
    console.log(`  Deployer wallet      : ${address}`);
    if (estimate !== null) {
      const cost = estimate * gasPrice;
      console.log(`  Estimated deployment : ${estimate.toLocaleString('en-US')} gas = ${fmtAmount(cost, 18, { maxFrac: 8 })} ${network.nativeSymbol}`);
    }
  } else {
    console.log(c.dim('  PRIVATE_KEY not set: skipping deployer address and gas estimate.'));
  }

  const execute = flags.execute === true;
  if (!execute) {
    console.log('');
    console.log(c.bold('  DRY RUN - no transaction sent.'));
    console.log(c.dim('  To deploy for real: set PRIVATE_KEY and CONFIRM_REAL=yes in .env, then add --execute.'));
    console.log(c.dim('  Tip: test the deployment on a testnet or local fork first.'));
    console.log('');
    return { executed: false, network: network.id, pool };
  }

  if (process.env.CONFIRM_REAL !== 'yes') {
    throw new Error('Real deployment requires CONFIRM_REAL=yes in your environment (.env). Nothing was sent.');
  }
  if (!privateKey) {
    throw new Error('PRIVATE_KEY is required for --execute');
  }

  const wallet = chain.createWallet(provider, privateKey);
  const address = await wallet.getAddress();
  const balance = await provider.getBalance(address);
  const gasLimit = estimate !== null ? (estimate * 125n) / 100n + 20000n : 1500000n;
  const budget = gasLimit * gasPrice;
  if (balance < budget) {
    throw new Error(
      `Wallet ${address} has ${fmtAmount(balance, 18, { maxFrac: 6 })} ${network.nativeSymbol} but needs about ${fmtAmount(budget, 18, { maxFrac: 6 })} ${network.nativeSymbol} for deployment gas`
    );
  }

  console.log('');
  console.log(c.yellow(`  Broadcasting deployment from ${address} ...`));
  const deployer = factory.connect(wallet);
  const contract = await deployer.deploy(providerAddress, routers, { gasLimit });
  const deploymentTx = contract.deploymentTransaction();
  await contract.waitForDeployment();
  const deployedAddress = await contract.getAddress();

  const [owner, contractPool] = await Promise.all([contract.owner(), contract.POOL()]);
  const receipt = deploymentTx ? await deploymentTx.wait(1) : null;
  const explorer = network.explorerTx ? `${network.explorerTx}${deploymentTx.hash}` : null;

  console.log('');
  console.log(c.green(c.bold('  CONTRACT DEPLOYED')));
  rule();
  console.log(`  Contract address : ${deployedAddress}`);
  console.log(`  Deployment tx    : ${deploymentTx.hash}`);
  if (explorer) console.log(`  Explorer         : ${explorer}`);
  if (receipt) {
    console.log(`  Block            : ${receipt.blockNumber}   gas used ${receipt.gasUsed.toLocaleString('en-US')}   fee ${fmtAmount(receipt.gasUsed * receipt.gasPrice, 18, { maxFrac: 8 })} ${network.nativeSymbol}`);
  }
  console.log(`  Owner            : ${owner}  (${owner.toLowerCase() === address.toLowerCase() ? 'matches deployer' : 'UNEXPECTED'})`);
  console.log(`  POOL()           : ${contractPool}  (${contractPool.toLowerCase() === network.aave.pool.toLowerCase() ? 'matches config' : 'UNEXPECTED'})`);
  console.log('');
  console.log(c.bold('  Next steps:'));
  console.log(`    1. Put CONTRACT_ADDRESS=${deployedAddress} into .env`);
  console.log('    2. Dry-run a trade:  node scripts/cli.js real run --pair <BASE/QUOTE>');
  console.log('    3. When ready:       node scripts/cli.js real run --pair <BASE/QUOTE> --execute');
  console.log('');

  return { executed: true, network: network.id, address: deployedAddress, txHash: deploymentTx.hash, owner, pool: contractPool };
}

module.exports = { main };

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(c.red(`\n  Error: ${err.message}\n`));
    process.exitCode = 1;
  });
}
