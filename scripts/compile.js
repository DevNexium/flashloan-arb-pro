#!/usr/bin/env node
'use strict';

/**
 * Compiles contracts/FlashLoanArbitrage.sol with solc-js and writes artifacts/FlashLoanArbitrage.json.
 * Run: npm run compile
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const solc = require('solc');

const ROOT = path.resolve(__dirname, '..');
const SOURCE_NAME = 'FlashLoanArbitrage.sol';
const SOURCE_FILE = path.join(ROOT, 'contracts', SOURCE_NAME);
const ARTIFACT_DIR = path.join(ROOT, 'artifacts');
const ARTIFACT_FILE = path.join(ARTIFACT_DIR, 'FlashLoanArbitrage.json');

const COMPILER_SETTINGS = {
  optimizer: { enabled: true, runs: 200 },
  // "paris" avoids newer opcodes (PUSH0/MCOPY/TSTORE) so the bytecode runs on every EVM chain.
  evmVersion: 'paris',
  outputSelection: {
    '*': {
      '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.methodIdentifiers'],
    },
  },
};

function compile({ write = true, quiet = false } = {}) {
  const source = fs.readFileSync(SOURCE_FILE, 'utf8');
  const input = {
    language: 'Solidity',
    sources: { [SOURCE_NAME]: { content: source } },
    settings: COMPILER_SETTINGS,
  };

  let output;
  try {
    output = JSON.parse(solc.compile(JSON.stringify(input)));
  } catch (err) {
    throw new Error(`solc failed to run: ${err.message}`);
  }

  const diagnostics = output.errors || [];
  const errors = diagnostics.filter((d) => d.severity === 'error');
  if (errors.length > 0) {
    throw new Error(`Solidity compilation failed:\n${errors.map((e) => e.formattedMessage).join('\n')}`);
  }
  if (!quiet) {
    for (const d of diagnostics) console.warn(d.formattedMessage.trim());
  }

  const contract = output.contracts?.[SOURCE_NAME]?.FlashLoanArbitrage;
  if (!contract || !contract.evm?.bytecode?.object) {
    throw new Error('Compilation produced no bytecode for FlashLoanArbitrage');
  }

  const artifact = {
    contractName: 'FlashLoanArbitrage',
    sourceName: `contracts/${SOURCE_NAME}`,
    compiler: {
      version: solc.version(),
      evmVersion: COMPILER_SETTINGS.evmVersion,
      optimizer: COMPILER_SETTINGS.optimizer,
    },
    sourceHash: '0x' + crypto.createHash('sha256').update(source).digest('hex'),
    compiledAt: new Date().toISOString(),
    abi: contract.abi,
    bytecode: '0x' + contract.evm.bytecode.object,
    deployedBytecode: '0x' + contract.evm.deployedBytecode.object,
    methodIdentifiers: contract.evm.methodIdentifiers || {},
  };

  if (write) {
    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    fs.writeFileSync(ARTIFACT_FILE, JSON.stringify(artifact, null, 2));
  }
  return artifact;
}

/** Returns the compiled artifact, recompiling automatically when it is missing or stale. */
function loadArtifact({ quiet = true } = {}) {
  if (fs.existsSync(ARTIFACT_FILE)) {
    try {
      const artifact = JSON.parse(fs.readFileSync(ARTIFACT_FILE, 'utf8'));
      const sourceHash = '0x' + crypto.createHash('sha256').update(fs.readFileSync(SOURCE_FILE, 'utf8')).digest('hex');
      if (artifact.sourceHash === sourceHash && artifact.bytecode) return artifact;
    } catch {
      // fall through to recompile
    }
  }
  return compile({ write: true, quiet });
}

if (require.main === module) {
  const artifact = compile();
  const size = (artifact.deployedBytecode.length - 2) / 2;
  console.log(`Compiled FlashLoanArbitrage with solc ${artifact.compiler.version} (${artifact.compiler.evmVersion}, optimizer on)`);
  console.log(`Runtime bytecode: ${size} bytes (limit 24,576)`);
  console.log('Functions:');
  for (const [sig, selector] of Object.entries(artifact.methodIdentifiers)) {
    console.log(`  ${selector}  ${sig}`);
  }
  console.log(`Wrote ${path.relative(ROOT, ARTIFACT_FILE)}`);
}

module.exports = { compile, loadArtifact, ARTIFACT_FILE, SOURCE_FILE };
