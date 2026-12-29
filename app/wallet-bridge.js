'use strict';

/**
 * Local MetaMask wallet bridge.
 *
 * Electron cannot reach a browser extension's `window.ethereum` directly, so the app runs a tiny HTTP server
 * on 127.0.0.1 and opens a bridge page in the user's normal browser. There the real MetaMask extension injects
 * its provider and the page relays JSON-RPC requests (accounts, chain switch, transactions) back here.
 *
 *   Electron main ──(queue request)──► bridge page (browser) ──► window.ethereum (MetaMask extension)
 *   Electron main ◄──(POST result)──── bridge page
 *
 * Security:
 *   - listens on 127.0.0.1 only, random port
 *   - every /api/* call needs the per-session random token (kept in the URL fragment so it never reaches a
 *     server log or Referer header)
 *   - no CORS headers: other websites cannot read or post to the API
 *   - this process never sees a private key or a seed phrase; MetaMask only returns the public account
 *     address, signatures/transaction hashes after the user approves each prompt.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_BODY_BYTES = 128 * 1024;
const POLL_TIMEOUT_MS = 20000;
const BROWSER_FRESH_MS = 40000; // a long-poll that just timed out reconnects within a few ms
const DEFAULT_TIMEOUT_MS = 180000;

function normaliseChainId(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'bigint') return Number(value);
  const s = String(value === undefined || value === null ? '' : value).trim();
  if (/^0x[0-9a-fA-F]+$/.test(s)) return Number(BigInt(s));
  if (/^\d+$/.test(s)) return Number(s);
  return null;
}

function toHexQuantity(value) {
  if (typeof value === 'bigint') return `0x${value.toString(16)}`;
  if (typeof value === 'number') return `0x${Math.trunc(value).toString(16)}`;
  const s = String(value).trim();
  if (/^0x[0-9a-fA-F]+$/.test(s)) return s;
  if (/^\d+$/.test(s)) return `0x${BigInt(s).toString(16)}`;
  throw new Error(`Invalid quantity: ${value}`);
}

function rpcError(message, code) {
  const err = new Error(message);
  if (code !== undefined && code !== null) err.code = code;
  return err;
}

class WalletBridge {
  /**
   * @param {object} opts
   * @param {string} opts.dir        folder holding index.html + bridge.js
   * @param {(url: string) => Promise<void>} [opts.openExternal]  opens the bridge URL in the user's browser
   * @param {number} [opts.pollTimeoutMs]
   * @param {number} [opts.requestTimeoutMs]
   */
  constructor({ dir, openExternal, pollTimeoutMs = POLL_TIMEOUT_MS, requestTimeoutMs = DEFAULT_TIMEOUT_MS, log = () => {} } = {}) {
    this.dir = dir;
    this.openExternal = openExternal || null;
    this.pollTimeoutMs = pollTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.log = log;
    this.token = crypto.randomBytes(24).toString('hex');
    this.server = null;
    this.port = null;
    this.seq = 0;
    this.session = 0;
    this.queue = [];
    this.waiters = [];
    this.pending = new Map();
    this.account = null;
    this.chainId = null;
    this.providerName = null;
    this.targetChainId = null;
    this.lastPollAt = 0;
    this.lastRequestAt = 0;
    this.lastResultAt = 0;
    this._starting = null;
    this._connections = new Set();
  }

  // -------------------------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------------------------

  async ensureStarted() {
    if (this.server && this.port) return;
    if (this._starting) return this._starting;
    this._starting = new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._handle(req, res).catch((err) => {
          this.log(`wallet bridge handler error: ${err && err.message ? err.message : err}`);
          this._sendJson(res, 500, { ok: false, error: 'internal error' });
        });
      });
      server.on('connection', (socket) => {
        this._connections.add(socket);
        socket.on('close', () => this._connections.delete(socket));
      });
      server.once('error', (err) => {
        this._starting = null;
        reject(new Error(`Could not start the local wallet bridge server: ${err.message}`));
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        this.server = server;
        this.port = addr.port;
        this._starting = null;
        resolve();
      });
    });
    return this._starting;
  }

  get baseUrl() {
    return this.port ? `http://127.0.0.1:${this.port}` : null;
  }

  /**
   * URL to open in the user's browser. The token lives in the fragment (#token=...) so it is not sent as a
   * path/query; the optional `chain` fragment entry tells the bridge page which network it is expected to be
   * on (Base / Ethereum / Arbitrum / Sepolia). Without it the page keeps its Sepolia default.
   */
  get url() {
    if (!this.port) return null;
    const chain = this.targetChainId ? `&chain=${this.targetChainId}` : '';
    return `${this.baseUrl}/#token=${this.token}${chain}`;
  }

  async open() {
    await this.ensureStarted();
    if (this.openExternal) await this.openExternal(this.url);
    return this.url;
  }

  isBrowserConnected() {
    return Boolean(this.lastPollAt && Date.now() - this.lastPollAt < BROWSER_FRESH_MS);
  }

  getStatus() {
    return {
      running: Boolean(this.server && this.port),
      browserConnected: this.isBrowserConnected(),
      provider: this.providerName,
      connected: Boolean(this.account),
      account: this.account,
      chainId: this.chainId,
      pending: this.pending.size > 0,
      lastPollAt: this.lastPollAt || null,
    };
  }

  disconnect() {
    // Invalidate the browser session: rotate the token so an old bridge tab can no longer poll or push status.
    this.session += 1;
    this.token = crypto.randomBytes(24).toString('hex');
    this.account = null;
    this.chainId = null;
    this.providerName = null;
    this.targetChainId = null;
    this.lastPollAt = 0;
    this.lastRequestAt = 0;
    this.lastResultAt = 0;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(rpcError('Wallet disconnected. Connect MetaMask again.', 'NOT_CONNECTED'));
    }
    this.pending.clear();
    this.queue = [];
    for (const w of this.waiters.splice(0)) w.resolve();
    return this.getStatus();
  }

  async close() {
    for (const w of this.waiters.splice(0)) w.resolve();
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(rpcError('Wallet bridge closed.', 'BRIDGE_CLOSED'));
    }
    this.pending.clear();
    this.queue = [];
    for (const socket of this._connections) socket.destroy();
    this._connections.clear();
    const server = this.server;
    this.server = null;
    this.port = null;
    if (server) await new Promise((resolve) => server.close(() => resolve()));
  }

  // -------------------------------------------------------------------------------------------
  // High-level wallet operations (used by the app backend / IPC)
  // -------------------------------------------------------------------------------------------

  /**
   * Asks MetaMask for accounts and makes sure it is on `chainId` (switching or adding the chain if needed).
   * Opens the bridge page in the browser when needed.
   */
  async connect({ chainId, chainName = 'Sepolia', nativeSymbol = 'ETH', rpcUrl, explorerUrl } = {}) {
    await this.ensureStarted();
    const target = normaliseChainId(chainId) || 1;
    // Record the target before opening the page so the bridge tab shows the right expected network.
    this.targetChainId = target;
    if (!this.isBrowserConnected() || !this._hasRecentContact()) {
      await this.open();
    }
    const accounts = await this.request('eth_requestAccounts', [], { timeoutMs: 180000 });
    const list = Array.isArray(accounts) ? accounts : [accounts];
    const account = list.find((a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a));
    if (!account) throw rpcError('MetaMask did not return an account.', 'NO_ACCOUNT');

    let current = normaliseChainId(await this.request('eth_chainId', []));
    if (current !== target) {
      const hex = `0x${target.toString(16)}`;
      try {
        await this.request('wallet_switchEthereumChain', [{ chainId: hex }], { timeoutMs: 120000 });
      } catch (err) {
        if (err && (Number(err.code) === 4902 || /unrecognized chain|not been added|add.*chain/i.test(String(err.message)))) {
          await this.request(
            'wallet_addEthereumChain',
            [
              {
                chainId: hex,
                chainName,
                nativeCurrency: { name: nativeSymbol, symbol: nativeSymbol, decimals: 18 },
                rpcUrls: rpcUrl ? [rpcUrl] : [],
                blockExplorerUrls: explorerUrl ? [explorerUrl] : [],
              },
            ],
            { timeoutMs: 120000 }
          );
        } else {
          throw err;
        }
      }
      current = normaliseChainId(await this.request('eth_chainId', []));
      if (current !== target) {
        throw rpcError(`MetaMask is on chain ${current === null ? 'unknown' : current}, but chain ${target} is required. Switch networks in MetaMask and try again.`, 'WRONG_CHAIN');
      }
    }
    this.account = account;
    this.chainId = current;
    return { account, chainId: current, accounts: list };
  }

  /** Sends a transaction through MetaMask (the user confirms it in the extension). Resolves with the tx hash. */
  async sendTransaction(tx = {}) {
    if (!this.account) throw rpcError('Connect MetaMask first.', 'NOT_CONNECTED');
    const payload = { from: tx.from || this.account };
    // No "to" means a contract deployment (contract creation); otherwise it must be a valid address.
    if (tx.to !== undefined && tx.to !== null) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(tx.to))) throw rpcError('Transaction has an invalid "to" address.', 'BAD_TX');
      payload.to = tx.to;
    }
    if (tx.data) payload.data = String(tx.data);
    if (tx.value !== undefined && tx.value !== null && String(tx.value) !== '0' && String(tx.value) !== '0x0') {
      payload.value = toHexQuantity(tx.value);
    }
    if (tx.gas) payload.gas = toHexQuantity(tx.gas);
    const hash = await this.request('eth_sendTransaction', [payload], { timeoutMs: 240000 });
    if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      throw rpcError('MetaMask returned an invalid transaction hash.', 'BAD_TX_HASH');
    }
    return hash;
  }

  _hasRecentContact() {
    const t = Math.max(this.lastPollAt || 0, this.lastResultAt || 0);
    return Boolean(t && Date.now() - t < BROWSER_FRESH_MS);
  }

  // -------------------------------------------------------------------------------------------
  // Request queue (Electron -> browser)
  // -------------------------------------------------------------------------------------------

  request(method, params = [], { timeoutMs = this.requestTimeoutMs } = {}) {
    if (!this.server) return Promise.reject(rpcError('Wallet bridge is not running.', 'BRIDGE_CLOSED'));
    const id = ++this.seq;
    this.lastRequestAt = Date.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const idx = this.queue.findIndex((q) => q.id === id);
        if (idx !== -1) this.queue.splice(idx, 1);
        reject(
          rpcError(
            `MetaMask did not answer "${method}" in time. Keep the wallet bridge tab open in your browser and approve the request in MetaMask.`,
            'TIMEOUT'
          )
        );
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve, reject, timer, method });
      this.queue.push({ id, method, params });
      this._wakeWaiter();
    });
  }

  _wakeWaiter() {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve();
  }

  _deliverResult(id, result, error) {
    const p = this.pending.get(id);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(id);
    this.lastResultAt = Date.now();
    if (error) {
      const message = error.message || String(error);
      p.reject(rpcError(message, error.code));
    } else {
      p.resolve(result);
    }
    return true;
  }

  // -------------------------------------------------------------------------------------------
  // HTTP handling (browser bridge page)
  // -------------------------------------------------------------------------------------------

  _sendJson(res, status, body) {
    if (res.writableEnded || res.destroyed) return;
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(text);
  }

  _sendFile(res, file, type, extraHeaders = {}) {
    if (res.writableEnded || res.destroyed) return;
    let data;
    try {
      data = fs.readFileSync(file);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    });
    res.end(data);
  }

  _readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error('Request body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (chunks.length === 0) return resolve({});
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(parsed && typeof parsed === 'object' ? parsed : {});
        } catch {
          reject(new Error('Invalid JSON body'));
        }
      });
      req.on('error', reject);
    });
  }

  _tokenOk(req) {
    const given = String(req.headers['x-bridge-token'] || '');
    const a = Buffer.from(given);
    const b = Buffer.from(this.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  async _handle(req, res) {
    const expectedHost = `127.0.0.1:${this.port}`;
    const origin = req.headers.origin;
    if (req.headers.host !== expectedHost || (origin && origin !== this.baseUrl)) {
      this._sendJson(res, 403, { ok: false, error: 'forbidden origin' });
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const method = req.method || 'GET';

    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      this._sendFile(res, path.join(this.dir, 'index.html'), 'text/html; charset=utf-8', {
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'Referrer-Policy': 'no-referrer',
      });
      return;
    }
    if (method === 'GET' && url.pathname === '/bridge.js') {
      this._sendFile(res, path.join(this.dir, 'bridge.js'), 'text/javascript; charset=utf-8');
      return;
    }
    if (!url.pathname.startsWith('/api/')) {
      this._sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }
    if (!this._tokenOk(req)) {
      this._sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/poll') {
      await this._handlePoll(res);
      return;
    }
    if (method === 'POST' && url.pathname === '/api/result') {
      const body = await this._readJson(req);
      const id = Number(body.id);
      const delivered = this._deliverResult(id, body.result, body.error || null);
      this._sendJson(res, 200, { ok: true, delivered });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/hello') {
      const session = this.session;
      const body = await this._readJson(req);
      // Re-check after reading the body: disconnect() may have rotated the token in the meantime.
      if (session !== this.session || !this._tokenOk(req)) {
        this._sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      this.lastPollAt = Date.now();
      if (typeof body.provider === 'string' && body.provider) this.providerName = body.provider.slice(0, 60);
      this._applyStatus(body);
      this._sendJson(res, 200, { ok: true, chainId: this.chainId });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/status') {
      const session = this.session;
      const body = await this._readJson(req);
      if (session !== this.session || !this._tokenOk(req)) {
        this._sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      this._applyStatus(body);
      this._sendJson(res, 200, { ok: true });
      return;
    }
    this._sendJson(res, 404, { ok: false, error: 'not found' });
  }

  _applyStatus(body) {
    if (body && Object.prototype.hasOwnProperty.call(body, 'account')) {
      const a = body.account;
      this.account = typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) ? a : null;
    }
    if (body && Object.prototype.hasOwnProperty.call(body, 'chainId')) {
      this.chainId = normaliseChainId(body.chainId);
    }
    if (typeof body.provider === 'string' && body.provider) this.providerName = body.provider.slice(0, 60);
  }

  async _handlePoll(res) {
    const session = this.session;
    this.lastPollAt = Date.now();
    if (this.queue.length > 0) {
      const item = this.queue.shift();
      this._sendJson(res, 200, { request: item });
      return;
    }
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        resolve();
      };
      const waiter = { resolve: finish };
      const timer = setTimeout(finish, this.pollTimeoutMs);
      if (timer.unref) timer.unref();
      this.waiters.push(waiter);
      res.on('close', finish);
    });
    // A poll started before disconnect() must never receive requests queued for the next session.
    if (session !== this.session) {
      this._sendJson(res, 200, { request: null });
      return;
    }
    this.lastPollAt = Date.now();
    if (res.writableEnded || res.destroyed) return;
    const item = this.queue.shift() || null;
    this._sendJson(res, 200, { request: item });
  }
}

module.exports = { WalletBridge, normaliseChainId, toHexQuantity };
