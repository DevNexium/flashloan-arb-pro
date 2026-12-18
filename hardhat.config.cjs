'use strict';

/**
 * Minimal Hardhat config. Hardhat is used ONLY as a local in-memory EVM for the contract
 * test-suite (test/contract.test.js). The project itself compiles with scripts/compile.js
 * (solc-js) and does not run the Hardhat compiler.
 */

/** @type {import('hardhat/config').HardhatUserConfig} */
module.exports = {
  solidity: {
    version: '0.8.26',
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'paris',
    },
  },
  networks: {
    hardhat: {
      chainId: 31337,
    },
  },
  mocha: {
    timeout: 120000,
  },
};
