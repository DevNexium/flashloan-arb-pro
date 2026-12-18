'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { BotRuntime, readEvents, safeErrorMessage } = require('../packages/bot');

function tempState() { return fs.mkdtempSync(path.join(os.tmpdir(), 'flashloan-bot-')); }

test('headless bot subscribes and logs events without exposing websocket credentials', async () => {
  const dir = tempState();
  const provider = new EventEmitter();
  provider._flashloanRpcLabel = 'wss://provider.example/***';
  const runtime = new BotRuntime({ provider, stateDir: dir });
  await runtime.start();
  await runtime._handle({ type: 'block', blockNumber: 12 });
  await runtime.stop();
  const events = readEvents(path.join(dir, 'events.jsonl'));
  assert.equal(events[0].rpc, 'wss://provider.example/***');
  assert.equal(events.some((item) => item.type === 'decision'), false);
  assert.equal(runtime.status().running, false);
});

test('bot refuses startup with kill switch and trips its consecutive failure breaker', async () => {
  const dir = tempState();
  const provider = new EventEmitter();
  const runtime = new BotRuntime({ provider, stateDir: dir, maxFailures: 2, strategy: { onEvent: async () => { throw new Error('bad event'); } } });
  fs.writeFileSync(path.join(dir, 'KILL'), 'on');
  await assert.rejects(runtime.start(), /kill switch is active/i);
  fs.unlinkSync(path.join(dir, 'KILL'));
  await runtime.start();
  await runtime._handle({ type: 'block', blockNumber: 1 });
  await runtime._handle({ type: 'block', blockNumber: 2 });
  assert.equal(runtime.status().running, false);
  assert.ok(readEvents(path.join(dir, 'events.jsonl')).some((event) => event.reason === 'consecutive-failure-circuit-breaker'));
});

test('bot error messages mask RPC credentials', () => {
  const message = safeErrorMessage(new Error('failed https://rpc.example/key/SECRET?token=SECRET'));
  assert.ok(message.startsWith('failed https://rpc.example/'));
  assert.equal(message.includes('SECRET'), false);
});
