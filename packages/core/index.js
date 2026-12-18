'use strict';

// Compatibility package boundary for shared engine code. Existing CLI and Electron paths remain
// stable while new consumers can depend on the core surface instead of app internals.
module.exports = Object.freeze({
  amm: require('../../src/amm'),
  config: require('../../src/config'),
  chain: require('../../src/chain'),
  real: require('../../src/real'),
});
