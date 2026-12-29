#!/usr/bin/env node
'use strict';

// Measure the same isolated, deterministic UI used by the smoke harness.
process.env.FLASHLOAN_ARB_UI_BENCH = '1';
require('./smoke-app');
