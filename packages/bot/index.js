'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');
const { maskRpcUrl } = require('../../src/config');
const { V2_SWAP_TOPIC } = require('../../src/watcher');

const V2_SYNC_TOPIC = ethers.id('Sync(uint112,uint112)');
const V3_SWAP_TOPIC = ethers.id('Swap(address,address,int256,int256,uint160,uint128,int24)');

function parsePositiveInteger(value, name, fallback, max = 3600000) {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}.`);
  }
  return parsed;
}

/**
 * A headless, event-driven runtime. Collectors publish chain events; strategies consume normalized
 * events; executors receive decisions. The default executor is paper-only and never signs/sends.
 */
class BotRuntime extends EventEmitter {
  constructor({ provider, strategy, executor, stateDir, killSwitchPath, logPath, maxFailures = 5 }) {
    super();
    if (!provider || typeof provider.on !== 'function') throw new TypeError('A WebSocket-capable provider is required.');
    this.provider = provider;
    this.strategy = strategy || { onEvent: async () => null };
    this.executor = executor || { execute: async (decision) => ({ mode: 'paper', decision }) };
    this.stateDir = path.resolve(stateDir || path.join(process.cwd(), 'state', 'bot'));
    this.killSwitchPath = path.resolve(killSwitchPath || path.join(this.stateDir, 'KILL'));
    this.logPath = path.resolve(logPath || path.join(this.stateDir, 'events.jsonl'));
    this.maxFailures = parsePositiveInteger(maxFailures, 'maxFailures', 5, 100);
    this.failures = 0;
    this.startedAt = null;
    this.running = false;
    this._listeners = [];
  }

  async _record(type, fields = {}) {
    const event = { at: new Date().toISOString(), type, ...fields };
    await fs.promises.mkdir(path.dirname(this.logPath), { recursive: true });
    await fs.promises.appendFile(this.logPath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    this.emit('event', event);
    return event;
  }

  async _handle(event) {
    if (!this.running) return;
    if (fs.existsSync(this.killSwitchPath)) {
      await this.stop('kill-switch-file');
      return;
    }
    const started = Date.now();
    try {
      await this._record('collector-event', {
        eventType: event.type,
        blockNumber: event.blockNumber,
        address: event.address,
        topic: event.topic,
        transactionHash: event.transactionHash,
      });
      const decision = await this.strategy.onEvent(event);
      if (decision) {
        const result = await this.executor.execute(decision);
        await this._record('decision', { blockNumber: event.blockNumber, result, latencyMs: Date.now() - started });
      }
      this.failures = 0;
    } catch (error) {
      this.failures += 1;
      await this._record('stage-error', { stage: 'strategy-or-executor', message: safeErrorMessage(error).slice(0, 500), failures: this.failures });
      if (this.failures >= this.maxFailures) await this.stop('consecutive-failure-circuit-breaker');
    }
  }

  async start({ addresses = [], topics = [V2_SYNC_TOPIC, V2_SWAP_TOPIC, V3_SWAP_TOPIC] } = {}) {
    if (this.running) return this.status();
    if (fs.existsSync(this.killSwitchPath)) throw new Error('Bot kill switch is active. Remove the state/bot/KILL file to start.');
    await fs.promises.mkdir(this.stateDir, { recursive: true });
    this.running = true;
    this.startedAt = new Date().toISOString();
    const onBlock = (blockNumber) => void this._handle({ type: 'block', blockNumber }).catch((error) => this.emit('runtime-error', safeErrorMessage(error)));
    this.provider.on('block', onBlock);
    this._listeners.push(['block', onBlock]);
    for (const address of addresses) {
      const filter = { address: ethers.getAddress(address), topics: [topics] };
      const onLog = (log) => void this._handle({ type: 'pool-log', blockNumber: log.blockNumber, address: log.address, topic: log.topics[0], data: log.data, transactionHash: log.transactionHash }).catch((error) => this.emit('runtime-error', safeErrorMessage(error)));
      this.provider.on(filter, onLog);
      this._listeners.push([filter, onLog]);
    }
    await this._record('bot-started', { mode: 'paper', rpc: this.provider._flashloanRpcLabel || 'configured websocket RPC', subscriptions: addresses.length });
    return this.status();
  }

  async stop(reason = 'requested') {
    if (!this.running) return this.status();
    this.running = false;
    for (const [event, listener] of this._listeners.splice(0)) this.provider.off(event, listener);
    await this._record('bot-stopped', { reason });
    return this.status();
  }

  status() {
    return { running: this.running, mode: 'paper', startedAt: this.startedAt, failures: this.failures, killSwitchActive: fs.existsSync(this.killSwitchPath), logPath: this.logPath };
  }
}

function readEvents(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

function rpcLabel(url) { return maskRpcUrl(url); }
function safeErrorMessage(error) {
  return String(error?.message || error).replace(/https?:\/\/[^\s"'<>]+/gi, (url) => maskRpcUrl(url));
}

module.exports = { BotRuntime, readEvents, rpcLabel, safeErrorMessage, V2_SYNC_TOPIC, V2_SWAP_TOPIC, V3_SWAP_TOPIC, parsePositiveInteger };
