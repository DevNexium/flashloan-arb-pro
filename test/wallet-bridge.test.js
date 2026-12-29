'use strict';

/**
 * Tests for the local MetaMask wallet bridge (app/wallet-bridge.js).
 *
 * The bridge runs a real HTTP server on 127.0.0.1 and is driven here by `fetch` + a small fake browser client
 * that mimics app/wallet-bridge/bridge.js (long-poll -> answer via window.ethereum -> POST result). No real
 * MetaMask extension or network access is involved.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { WalletBridge, normaliseChainId, toHexQuantity } = require('../app/wallet-bridge');

const BRIDGE_DIR = path.join(__dirname, '..', 'app', 'wallet-bridge');
const ACCOUNT = '0x7a3F9c2B1d4E5F60718293A4B5c6d7e8F9012345';
const OTHER = '0x1111111111111111111111111111111111111111';
const TX_HASH = `0x${'ab'.repeat(32)}`;
const SEPOLIA_HEX = '0xaa36a7';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeBridge(opts = {}) {
  const opened = [];
  const bridge = new WalletBridge({
    dir: BRIDGE_DIR,
    openExternal: async (url) => {
      opened.push(url);
    },
    pollTimeoutMs: 150,
    requestTimeoutMs: 2000,
    ...opts,
  });
  return { bridge, opened };
}

async function api(bridge, pathname, { method = 'GET', body, token = bridge.token, origin, host } = {}) {
  const headers = {};
  if (token !== null) headers['x-bridge-token'] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (origin) headers.origin = origin;
  if (host) headers.host = host;
  const res = await fetch(`${bridge.baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON response
  }
  return { status: res.status, headers: res.headers, text, json };
}

/**
 * Fake browser bridge page: long-polls the bridge, answers each queued JSON-RPC request with `handlers[method]`
 * and posts the result (or error) back. Mirrors the real app/wallet-bridge/bridge.js protocol.
 */
function attachBrowser(bridge, handlers = {}) {
  const seen = [];
  let stopped = false;
  const done = (async () => {
    while (!stopped) {
      let res;
      try {
        res = await fetch(`${bridge.baseUrl}/api/poll`, { headers: { 'x-bridge-token': bridge.token } });
      } catch {
        if (stopped) break;
        await sleep(10);
        continue;
      }
      const body = await res.json().catch(() => null);
      const req = body && body.request;
      if (!req) continue;
      seen.push(req);
      let reply;
      try {
        const handler = handlers[req.method];
        if (!handler) throw Object.assign(new Error(`Unsupported method ${req.method}`), { code: 4200 });
        const result = await handler(req.params || [], req);
        reply = { id: req.id, result };
      } catch (err) {
        reply = {
          id: req.id,
          error: { code: err && err.code !== undefined ? err.code : -32000, message: (err && err.message) || String(err) },
        };
      }
      try {
        await fetch(`${bridge.baseUrl}/api/result`, {
          method: 'POST',
          headers: { 'x-bridge-token': bridge.token, 'content-type': 'application/json' },
          body: JSON.stringify(reply),
        });
      } catch {
        if (stopped) break;
      }
    }
  })();
  return {
    seen,
    async stop() {
      stopped = true;
      await bridge.close();
      await done;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

test('normaliseChainId and toHexQuantity accept decimals, hex strings, numbers and bigints', () => {
  assert.equal(normaliseChainId('0xaa36a7'), 11155111);
  assert.equal(normaliseChainId('0x1'), 1);
  assert.equal(normaliseChainId('11155111'), 11155111);
  assert.equal(normaliseChainId(11155111), 11155111);
  assert.equal(normaliseChainId(11155111n), 11155111);
  assert.equal(normaliseChainId('  0xAA36A7 '), 11155111);
  assert.equal(normaliseChainId(''), null);
  assert.equal(normaliseChainId(null), null);
  assert.equal(normaliseChainId(undefined), null);
  assert.equal(normaliseChainId('ethereum'), null);
  assert.equal(normaliseChainId(-1), -1); // callers compare against the expected chain id, never trust it

  assert.equal(toHexQuantity(0n), '0x0');
  assert.equal(toHexQuantity(255n), '0xff');
  assert.equal(toHexQuantity(21000), '0x5208');
  assert.equal(toHexQuantity('1000000000000000000'), '0xde0b6b3a7640000');
  assert.equal(toHexQuantity('0x2a'), '0x2a');
  assert.throws(() => toHexQuantity('abc'), /Invalid quantity/);
  assert.throws(() => toHexQuantity(null), /Invalid quantity/);
});

// ---------------------------------------------------------------------------------------------
// HTTP surface + token gating
// ---------------------------------------------------------------------------------------------

test('bridge serves the static page with a strict CSP and rejects /api calls without the session token', async () => {
  const { bridge } = makeBridge();
  await bridge.ensureStarted();
  try {
    assert.match(bridge.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(bridge.token, /^[0-9a-f]{48}$/);
    assert.equal(bridge.url, `${bridge.baseUrl}/#token=${bridge.token}`);

    // Bridge page
    const page = await fetch(`${bridge.baseUrl}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /connect-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(page.headers.get('access-control-allow-origin'), null, 'no CORS headers: other sites cannot call the API');
    const html = await page.text();
    assert.match(html, /wallet|MetaMask/i);
    assert.equal(html.includes(bridge.token), false, 'the session token is only in the URL fragment, never in the page');

    // Script
    const js = await fetch(`${bridge.baseUrl}/bridge.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    const script = await js.text();
    assert.match(script, /eth_requestAccounts/);
    assert.match(script, /x-bridge-token/);
    assert.equal(js.headers.get('access-control-allow-origin'), null);

    // Unknown paths
    assert.equal((await api(bridge, '/nope', { token: null })).status, 404);
    assert.equal((await api(bridge, '/api/nope')).status, 404);

    // Every /api endpoint requires the token.
    for (const [pathname, method, body] of [
      ['/api/poll', 'GET', undefined],
      ['/api/result', 'POST', { id: 1, result: 'x' }],
      ['/api/hello', 'POST', { provider: 'MetaMask' }],
      ['/api/status', 'POST', { account: ACCOUNT }],
    ]) {
      const missing = await api(bridge, pathname, { method, body, token: null });
      assert.equal(missing.status, 401, `${pathname} must reject requests without a token`);
      assert.deepEqual(missing.json, { ok: false, error: 'unauthorized' });
      const wrong = await api(bridge, pathname, { method, body, token: 'f'.repeat(48) });
      assert.equal(wrong.status, 401, `${pathname} must reject a wrong token`);
      const short = await api(bridge, pathname, { method, body, token: 'abc' });
      assert.equal(short.status, 401);
    }

    // Nothing above marked the browser as connected.
    const status = bridge.getStatus();
    assert.equal(status.running, true);
    assert.equal(status.browserConnected, false);
    assert.equal(status.connected, false);
    assert.equal(status.account, null);
    assert.equal(status.chainId, null);
    assert.equal(status.pending, false);
  } finally {
    await bridge.close();
  }
});

test('bridge rejects requests with a mismatched Host or Origin header', async (t) => {
  const { bridge } = makeBridge();
  await bridge.ensureStarted();
  t.after(() => bridge.close());

  const wrongOrigin = await api(bridge, '/api/poll', { origin: 'http://attacker.example' });
  assert.equal(wrongOrigin.status, 403);
  const wrongHost = await new Promise((resolve, reject) => {
    const req = http.get({
      hostname: '127.0.0.1',
      port: bridge.port,
      path: '/api/poll',
      headers: { host: `localhost:${bridge.port}`, 'x-bridge-token': bridge.token },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
  });
  assert.equal(wrongHost, 403);
});

test('open() starts the bridge and hands the tokenised URL to the browser opener', async () => {
  const { bridge, opened } = makeBridge();
  try {
    assert.equal(bridge.getStatus().running, false);
    const url = await bridge.open();
    assert.equal(url, bridge.url);
    assert.deepEqual(opened, [bridge.url]);
    assert.ok(bridge.url.includes(`#token=${bridge.token}`), 'the token must live in the fragment, not the query/path');
    assert.equal(bridge.getStatus().running, true);
    // Calling open again reuses the same server / token.
    await bridge.open();
    assert.equal(opened.length, 2);
    assert.equal(opened[1], opened[0]);
  } finally {
    await bridge.close();
  }
});

test('bridge URL carries the expected chain id in the fragment only when a network is targeted', async () => {
  const { bridge, opened } = makeBridge();
  try {
    await bridge.ensureStarted();
    assert.equal(bridge.targetChainId, null);
    assert.equal(bridge.url, `${bridge.baseUrl}/#token=${bridge.token}`);

    // The chain hint lives in the fragment next to the token (never in the path/query/logs).
    bridge.targetChainId = 8453; // Base
    assert.equal(bridge.url, `${bridge.baseUrl}/#token=${bridge.token}&chain=8453`);
    bridge.targetChainId = 42161; // Arbitrum One
    assert.equal(bridge.url, `${bridge.baseUrl}/#token=${bridge.token}&chain=42161`);
    const url = await bridge.open();
    assert.equal(url, bridge.url);
    assert.deepEqual(opened, [url]);

    // disconnect() clears the targeted chain as well as the wallet session.
    bridge.disconnect();
    assert.equal(bridge.targetChainId, null);
    assert.equal(bridge.url, `${bridge.baseUrl}/#token=${bridge.token}`);
    assert.equal(bridge.url.includes('&chain='), false);
  } finally {
    await bridge.close();
  }
});

test('bridge page script knows the supported trade chains and defaults a missing/unknown chain to Sepolia', async () => {
  const { bridge } = makeBridge();
  await bridge.ensureStarted();
  try {
    const script = await (await fetch(`${bridge.baseUrl}/bridge.js`)).text();
    for (const id of ['8453', '1', '42161', '11155111']) {
      assert.ok(script.includes(`${id}:`), `bridge.js must know chain ${id}`);
    }
    assert.match(script, /hashParams\.get\('chain'\)/);
    assert.match(script, /const DEFAULT_CHAIN = CHAINS\[11155111\]/);
    assert.match(script, /const TARGET = \(Number\.isFinite\(requestedChainId\) && CHAINS\[requestedChainId\]\) \|\| DEFAULT_CHAIN;/);
    const html = await (await fetch(`${bridge.baseUrl}/`)).text();
    assert.match(html, /id="target-chain"/);
  } finally {
    await bridge.close();
  }
});

test('hello/status relay push account, chain and provider into the bridge status', async () => {
  const { bridge } = makeBridge();
  await bridge.ensureStarted();
  try {
    const hello = await api(bridge, '/api/hello', {
      method: 'POST',
      body: { provider: 'io.metamask', account: ACCOUNT, chainId: SEPOLIA_HEX },
    });
    assert.equal(hello.status, 200);
    assert.deepEqual(hello.json, { ok: true, chainId: 11155111 });

    let status = bridge.getStatus();
    assert.equal(status.browserConnected, true);
    assert.equal(status.connected, true);
    assert.equal(status.account, ACCOUNT);
    assert.equal(status.chainId, 11155111);
    assert.equal(status.provider, 'io.metamask');
    assert.equal(typeof status.lastPollAt, 'number');

    // chainChanged / accountsChanged push status updates.
    const switched = await api(bridge, '/api/status', { method: 'POST', body: { chainId: '0x1', account: null } });
    assert.deepEqual(switched.json, { ok: true });
    status = bridge.getStatus();
    assert.equal(status.account, null);
    assert.equal(status.connected, false);
    assert.equal(status.chainId, 1);
    assert.equal(status.provider, 'io.metamask');

    // Invalid values are normalised instead of trusted.
    await api(bridge, '/api/status', { method: 'POST', body: { account: 'not-an-address', chainId: 'garbage' } });
    status = bridge.getStatus();
    assert.equal(status.account, null);
    assert.equal(status.chainId, null);
    await api(bridge, '/api/status', { method: 'POST', body: { account: ACCOUNT, chainId: 11155111, provider: 'x'.repeat(200) } });
    status = bridge.getStatus();
    assert.equal(status.account, ACCOUNT);
    assert.equal(status.chainId, 11155111);
    assert.equal(status.provider.length, 60, 'provider label is truncated');

    // disconnect() clears account + chain locally.
    const cleared = bridge.disconnect();
    assert.equal(cleared.account, null);
    assert.equal(cleared.chainId, null);
    assert.equal(cleared.connected, false);
  } finally {
    await bridge.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Request relay
// ---------------------------------------------------------------------------------------------

test('request -> poll -> result relays values and errors, tracks pending and wakes long polls', async () => {
  const { bridge } = makeBridge();
  await bridge.ensureStarted();
  try {
    // A request made while the browser is on an idle long-poll wakes it immediately.
    const idlePoll = api(bridge, '/api/poll');
    await sleep(25);
    const pendingReq = bridge.request('eth_chainId', []);
    assert.equal(bridge.getStatus().pending, true);

    const poll = await idlePoll;
    assert.equal(poll.status, 200);
    assert.equal(poll.json.request.method, 'eth_chainId');
    assert.deepEqual(poll.json.request.params, []);
    const id = poll.json.request.id;

    const delivered = await api(bridge, '/api/result', { method: 'POST', body: { id, result: SEPOLIA_HEX } });
    assert.deepEqual(delivered.json, { ok: true, delivered: true });
    assert.equal(await pendingReq, SEPOLIA_HEX);
    assert.equal(bridge.getStatus().pending, false);

    // Results for unknown / already-answered requests are acknowledged but not delivered twice.
    const again = await api(bridge, '/api/result', { method: 'POST', body: { id, result: '0x1' } });
    assert.deepEqual(again.json, { ok: true, delivered: false });
    const unknown = await api(bridge, '/api/result', { method: 'POST', body: { id: 999999, result: '0x1' } });
    assert.deepEqual(unknown.json, { ok: true, delivered: false });

    // A JSON-RPC error (e.g. MetaMask 4001 rejection) rejects the pending promise with code + message.
    const rejecting = bridge.request('eth_sendTransaction', [{ from: ACCOUNT }]);
    const rejection = assert.rejects(
      () => rejecting,
      (err) => err.code === 4001 && err.message === 'User rejected the request.'
    );
    const pollErr = await api(bridge, '/api/poll');
    const reqErr = pollErr.json.request;
    assert.equal(reqErr.method, 'eth_sendTransaction');
    await api(bridge, '/api/result', {
      method: 'POST',
      body: { id: reqErr.id, error: { code: 4001, message: 'User rejected the request.' } },
    });
    await rejection;
    assert.equal(bridge.getStatus().pending, false);

    // Requests are delivered in order, one per poll, and the poll body can be inspected.
    const a = bridge.request('eth_accounts', []);
    const b = bridge.request('net_version', []);
    const pollA = await api(bridge, '/api/poll');
    const pollB = await api(bridge, '/api/poll');
    assert.equal(pollA.json.request.method, 'eth_accounts');
    assert.equal(pollB.json.request.method, 'net_version');
    await api(bridge, '/api/result', { method: 'POST', body: { id: pollA.json.request.id, result: [ACCOUNT] } });
    await api(bridge, '/api/result', { method: 'POST', body: { id: pollB.json.request.id, result: '11155111' } });
    assert.deepEqual(await a, [ACCOUNT]);
    assert.equal(await b, '11155111');

    // An idle poll times out empty after pollTimeoutMs.
    const empty = await api(bridge, '/api/poll');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json, { request: null });
  } finally {
    await bridge.close();
  }
});

// ---------------------------------------------------------------------------------------------
// High-level wallet operations
// ---------------------------------------------------------------------------------------------

test('connect() opens the bridge when needed, requests accounts and switches MetaMask to Sepolia', async () => {
  const { bridge, opened } = makeBridge({ pollTimeoutMs: 120 });
  await bridge.ensureStarted();
  let chain = '0x1';
  const browser = attachBrowser(bridge, {
    eth_requestAccounts: async () => [ACCOUNT],
    eth_chainId: async () => chain,
    wallet_switchEthereumChain: async ([arg]) => {
      chain = arg.chainId;
      return null;
    },
  });
  try {
    const res = await bridge.connect({
      chainId: 11155111,
      chainName: 'Sepolia',
      nativeSymbol: 'ETH',
      rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
      explorerUrl: 'https://sepolia.etherscan.io/',
    });
    assert.deepEqual(res, { account: ACCOUNT, chainId: 11155111, accounts: [ACCOUNT] });
    assert.deepEqual(opened, [bridge.url], 'connect must open the bridge page when the browser has not connected yet');

    const methods = browser.seen.map((r) => r.method);
    assert.deepEqual(methods, ['eth_requestAccounts', 'eth_chainId', 'wallet_switchEthereumChain', 'eth_chainId']);
    const switchCall = browser.seen.find((r) => r.method === 'wallet_switchEthereumChain');
    assert.deepEqual(switchCall.params, [{ chainId: SEPOLIA_HEX }]);

    const status = bridge.getStatus();
    assert.equal(status.connected, true);
    assert.equal(status.account, ACCOUNT);
    assert.equal(status.chainId, 11155111);
    assert.equal(status.browserConnected, true);
    assert.equal(status.pending, false);
  } finally {
    await browser.stop();
  }
});

test('connect() targets Base when asked and puts the chain hint in the opened bridge URL', async () => {
  const { bridge, opened } = makeBridge({ pollTimeoutMs: 120 });
  await bridge.ensureStarted();
  let chain = '0x1';
  const browser = attachBrowser(bridge, {
    eth_requestAccounts: async () => [ACCOUNT],
    eth_chainId: async () => chain,
    wallet_switchEthereumChain: async ([arg]) => {
      chain = arg.chainId;
      return null;
    },
  });
  try {
    const res = await bridge.connect({
      chainId: 8453,
      chainName: 'Base',
      nativeSymbol: 'ETH',
      rpcUrl: 'https://base-rpc.publicnode.com',
      explorerUrl: 'https://basescan.org/',
    });
    assert.deepEqual(res, { account: ACCOUNT, chainId: 8453, accounts: [ACCOUNT] });
    assert.equal(bridge.targetChainId, 8453);
    assert.equal(opened.length, 1);
    assert.ok(opened[0].endsWith(`#token=${bridge.token}&chain=8453`), 'the bridge tab must learn the expected chain (Base) from the URL fragment');
    assert.equal(opened[0], bridge.url);

    const switchCall = browser.seen.find((r) => r.method === 'wallet_switchEthereumChain');
    assert.deepEqual(switchCall.params, [{ chainId: '0x2105' }], 'Base chain id 8453 must be sent as 0x2105');
    assert.equal(bridge.getStatus().chainId, 8453);
  } finally {
    await browser.stop();
  }
});

test('connect() adds Sepolia via wallet_addEthereumChain when MetaMask does not know the chain (4902)', async () => {
  const { bridge } = makeBridge({ pollTimeoutMs: 120 });
  await bridge.ensureStarted();
  let chain = '0x1';
  let addParams = null;
  const browser = attachBrowser(bridge, {
    eth_requestAccounts: async () => [ACCOUNT],
    eth_chainId: async () => chain,
    wallet_switchEthereumChain: async () => {
      throw Object.assign(new Error('Unrecognized chain ID "0xaa36a7". Try adding the chain using wallet_addEthereumChain first.'), { code: 4902 });
    },
    wallet_addEthereumChain: async ([arg]) => {
      addParams = arg;
      chain = arg.chainId;
      return null;
    },
  });
  try {
    const res = await bridge.connect({
      chainId: 11155111,
      chainName: 'Sepolia',
      nativeSymbol: 'ETH',
      rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
      explorerUrl: 'https://sepolia.etherscan.io/',
    });
    assert.equal(res.account, ACCOUNT);
    assert.equal(res.chainId, 11155111);
    assert.deepEqual(addParams, {
      chainId: '0xaa36a7',
      chainName: 'Sepolia',
      nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
      rpcUrls: ['https://ethereum-sepolia-rpc.publicnode.com'],
      blockExplorerUrls: ['https://sepolia.etherscan.io/'],
    });
    assert.deepEqual(
      browser.seen.map((r) => r.method),
      ['eth_requestAccounts', 'eth_chainId', 'wallet_switchEthereumChain', 'wallet_addEthereumChain', 'eth_chainId']
    );
  } finally {
    await browser.stop();
  }
});

test('connect() fails clearly on no account, a rejected prompt, or a chain that stays wrong', async () => {
  // 1) No account returned
  {
    const { bridge } = makeBridge({ pollTimeoutMs: 120 });
    await bridge.ensureStarted();
    const browser = attachBrowser(bridge, { eth_requestAccounts: async () => [] });
    try {
      await assert.rejects(
        () => bridge.connect({ chainId: 11155111 }),
        (err) => err.code === 'NO_ACCOUNT' && /MetaMask did not return an account\./.test(err.message)
      );
    } finally {
      await browser.stop();
    }
  }

  // 2) User rejects the accounts prompt (4001) — propagated untouched so the backend can map it.
  {
    const { bridge } = makeBridge({ pollTimeoutMs: 120 });
    await bridge.ensureStarted();
    const browser = attachBrowser(bridge, {
      eth_requestAccounts: async () => {
        throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
      },
    });
    try {
      await assert.rejects(
        () => bridge.connect({ chainId: 11155111 }),
        (err) => err.code === 4001 && /User rejected/.test(err.message)
      );
    } finally {
      await browser.stop();
    }
  }

  // 3) Switch claims to succeed but MetaMask is still on another chain
  {
    const { bridge } = makeBridge({ pollTimeoutMs: 120 });
    await bridge.ensureStarted();
    const browser = attachBrowser(bridge, {
      eth_requestAccounts: async () => [ACCOUNT],
      eth_chainId: async () => '0x1',
      wallet_switchEthereumChain: async () => null,
    });
    try {
      await assert.rejects(
        () => bridge.connect({ chainId: 11155111 }),
        (err) => err.code === 'WRONG_CHAIN' && /MetaMask is on chain 1, but chain 11155111 is required\./.test(err.message)
      );
      assert.equal(bridge.getStatus().connected, false, 'a failed connect must not mark the wallet as connected');
    } finally {
      await browser.stop();
    }
  }

  // 4) A non-4902 switch error is surfaced as-is
  {
    const { bridge } = makeBridge({ pollTimeoutMs: 120 });
    await bridge.ensureStarted();
    const browser = attachBrowser(bridge, {
      eth_requestAccounts: async () => [ACCOUNT],
      eth_chainId: async () => '0x1',
      wallet_switchEthereumChain: async () => {
        throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
      },
    });
    try {
      await assert.rejects(
        () => bridge.connect({ chainId: 11155111 }),
        (err) => err.code === 4001
      );
    } finally {
      await browser.stop();
    }
  }
});

test('sendTransaction builds MetaMask payloads for calls and contract creation (no "to") and validates input', async () => {
  const { bridge } = makeBridge({ pollTimeoutMs: 120 });
  await bridge.ensureStarted();
  let nextResponse = TX_HASH;
  let failWith = null;
  const browser = attachBrowser(bridge, {
    eth_sendTransaction: async () => {
      if (failWith) throw failWith;
      return nextResponse;
    },
  });
  try {
    // Not connected yet
    await assert.rejects(
      () => bridge.sendTransaction({ to: ACCOUNT, data: '0x' }),
      (err) => err.code === 'NOT_CONNECTED' && /Connect MetaMask first\./.test(err.message)
    );
    assert.equal(browser.seen.length, 0);

    // Connect status via the bridge page hello/status channel.
    await api(bridge, '/api/status', { method: 'POST', body: { account: ACCOUNT, chainId: SEPOLIA_HEX } });

    // 1) Regular contract call with value + gas (bigint values become hex quantities).
    assert.equal(
      await bridge.sendTransaction({ from: ACCOUNT, to: OTHER, data: '0xdeadbeef', value: 10n ** 18n, gas: 21000n }),
      TX_HASH
    );
    let sent = browser.seen.at(-1);
    assert.equal(sent.method, 'eth_sendTransaction');
    assert.deepEqual(sent.params, [
      { from: ACCOUNT, to: OTHER, data: '0xdeadbeef', value: '0xde0b6b3a7640000', gas: '0x5208' },
    ]);

    // 2) Contract creation (deploy): no "to" field, zero/absent value is omitted, from defaults to the connected account.
    nextResponse = `0x${'cd'.repeat(32)}`;
    assert.equal(await bridge.sendTransaction({ data: '0x6080604052', value: '0x0', gas: 1500000n }), nextResponse);
    sent = browser.seen.at(-1);
    assert.equal('to' in sent.params[0], false, 'a deploy transaction must not include "to"');
    assert.equal('value' in sent.params[0], false);
    assert.deepEqual(sent.params[0], { from: ACCOUNT, data: '0x6080604052', gas: '0x16e360' });

    // 3) Fee-less faucet / wrap calls
    nextResponse = TX_HASH;
    await bridge.sendTransaction({ to: OTHER, data: '0x12345678', value: 50000000000000000 });
    sent = browser.seen.at(-1);
    assert.deepEqual(sent.params[0], { from: ACCOUNT, to: OTHER, data: '0x12345678', value: '0xb1a2bc2ec50000' });

    // 4) Invalid "to" is rejected locally without asking MetaMask.
    const before = browser.seen.length;
    await assert.rejects(
      () => bridge.sendTransaction({ to: '0x1234', data: '0x' }),
      (err) => err.code === 'BAD_TX' && /invalid "to" address/.test(err.message)
    );
    assert.equal(browser.seen.length, before);

    // 5) MetaMask returning a malformed hash is rejected.
    nextResponse = '0x1234';
    await assert.rejects(
      () => bridge.sendTransaction({ to: OTHER, data: '0x' }),
      (err) => err.code === 'BAD_TX_HASH' && /invalid transaction hash/.test(err.message)
    );

    // 6) MetaMask errors (e.g. user rejected 4001) propagate with their code + message.
    failWith = Object.assign(new Error('User rejected the request.'), { code: 4001 });
    await assert.rejects(
      () => bridge.sendTransaction({ to: OTHER, data: '0x' }),
      (err) => err.code === 4001 && err.message === 'User rejected the request.'
    );
  } finally {
    await browser.stop();
  }
});

// ---------------------------------------------------------------------------------------------
// Timeouts, close and closed-bridge behaviour
// ---------------------------------------------------------------------------------------------

test('requests time out, close rejects pending work and a closed bridge rejects new requests', async () => {
  // Not started yet
  {
    const { bridge } = makeBridge();
    await assert.rejects(
      () => bridge.request('eth_chainId', []),
      (err) => err.code === 'BRIDGE_CLOSED' && /not running/.test(err.message)
    );
    await assert.rejects(
      () => bridge.sendTransaction({ to: ACCOUNT, data: '0x' }),
      (err) => err.code === 'NOT_CONNECTED'
    );
  }

  // Timeout when no browser is polling
  {
    const { bridge } = makeBridge({ requestTimeoutMs: 80 });
    await bridge.ensureStarted();
    try {
      await assert.rejects(
        () => bridge.request('eth_chainId', []),
        (err) => err.code === 'TIMEOUT' && /MetaMask did not answer "eth_chainId" in time/.test(err.message)
      );
      assert.equal(bridge.getStatus().pending, false);
      // The timed-out request was removed from the queue: the next poll is empty.
      const poll = await api(bridge, '/api/poll');
      assert.deepEqual(poll.json, { request: null });
    } finally {
      await bridge.close();
    }
  }

  // close() while a request is in flight rejects it and stops the server
  {
    const { bridge } = makeBridge({ pollTimeoutMs: 2000, requestTimeoutMs: 60000 });
    await bridge.ensureStarted();
    const pending = bridge.request('eth_accounts', []);
    assert.equal(bridge.getStatus().pending, true);
    const polling = api(bridge, '/api/poll').catch(() => null); // a long-poll that will be cut by close()
    await sleep(20);
    const baseUrl = bridge.baseUrl;
    await bridge.close();
    await assert.rejects(
      () => pending,
      (err) => err.code === 'BRIDGE_CLOSED' && /Wallet bridge closed\./.test(err.message)
    );
    await polling;
    assert.equal(bridge.getStatus().running, false);
    assert.equal(bridge.getStatus().pending, false);
    assert.equal(bridge.port, null);
    assert.equal(bridge.server, null);
    await assert.rejects(
      () => bridge.request('eth_chainId', []),
      (err) => err.code === 'BRIDGE_CLOSED'
    );
    await assert.rejects(() => fetch(`${baseUrl}/`), /fetch failed|ECONNREFUSED/i);

    // close() is idempotent
    await bridge.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Session invalidation on disconnect
// ---------------------------------------------------------------------------------------------

test('disconnect() rotates the token, rejects pending requests, clears the queue and invalidates the old session', async () => {
  const { bridge } = makeBridge({ pollTimeoutMs: 120, requestTimeoutMs: 60000 });
  await bridge.ensureStarted();
  const oldToken = bridge.token;
  try {
    // Simulate a connected bridge tab via hello.
    const hello = await api(bridge, '/api/hello', {
      method: 'POST',
      body: { provider: 'io.metamask', account: ACCOUNT, chainId: SEPOLIA_HEX },
    });
    assert.equal(hello.status, 200);

    // One request delivered to the browser but unanswered, one still queued, and a long-poll waiter.
    const inFlight = bridge.request('eth_accounts', []);
    const queued = bridge.request('eth_chainId', []);
    const pollInFlight = await api(bridge, '/api/poll');
    assert.equal(pollInFlight.json.request.method, 'eth_accounts');
    const pollQueued = await api(bridge, '/api/poll');
    assert.equal(pollQueued.json.request.method, 'eth_chainId');
    assert.equal(bridge.getStatus().pending, true);

    const waiter = api(bridge, '/api/poll');
    await sleep(25); // let the long-poll reach the waiter list

    const inFlightRej = assert.rejects(
      () => inFlight,
      (err) => err.code === 'NOT_CONNECTED' && /Wallet disconnected\. Connect MetaMask again\./.test(err.message)
    );
    const queuedRej = assert.rejects(
      () => queued,
      (err) => err.code === 'NOT_CONNECTED' && /Wallet disconnected\. Connect MetaMask again\./.test(err.message)
    );

    const cleared = bridge.disconnect();
    // Queue a next-session request synchronously before the woken stale poll resumes.
    const nextRequest = bridge.request('eth_blockNumber', []);
    const newToken = bridge.token;

    // Token rotated; local wallet state cleared.
    assert.notEqual(newToken, oldToken);
    assert.match(newToken, /^[0-9a-f]{48}$/);
    assert.equal(cleared.connected, false);
    assert.equal(cleared.account, null);
    assert.equal(cleared.chainId, null);
    assert.equal(cleared.provider, null);
    assert.equal(cleared.pending, false);
    assert.equal(cleared.browserConnected, false);
    assert.equal(cleared.lastPollAt, null);

    await inFlightRej;
    await queuedRej;

    // The stale pre-disconnect poll is woken with no request and must not consume next-session work.
    const stalePoll = await waiter;
    assert.equal(stalePoll.status, 200);
    assert.deepEqual(stalePoll.json, { request: null });
    const freshPoll = await api(bridge, '/api/poll', { token: newToken });
    assert.equal(freshPoll.status, 200);
    assert.equal(freshPoll.json.request.method, 'eth_blockNumber');
    const delivered = await api(bridge, '/api/result', {
      method: 'POST',
      token: newToken,
      body: { id: freshPoll.json.request.id, result: '0x10' },
    });
    assert.deepEqual(delivered.json, { ok: true, delivered: true });
    assert.equal(await nextRequest, '0x10');

    // Every old-token API call is rejected with 401 and cannot change status.
    for (const [pathname, method, body] of [
      ['/api/poll', 'GET', undefined],
      ['/api/hello', 'POST', { provider: 'io.metamask', account: OTHER, chainId: '0x1' }],
      ['/api/status', 'POST', { account: OTHER, chainId: '0x1' }],
      ['/api/result', 'POST', { id: 1, result: 'x' }],
    ]) {
      const stale = await api(bridge, pathname, { method, body, token: oldToken });
      assert.equal(stale.status, 401, `${pathname} with the pre-disconnect token must be unauthorized`);
    }
    let status = bridge.getStatus();
    assert.equal(status.account, null);
    assert.equal(status.chainId, null);
    assert.equal(status.provider, null);

    // Reconnect with the rotated token; stale old-token pushes still cannot repopulate account/chain.
    const reconnect = await api(bridge, '/api/status', {
      method: 'POST',
      token: newToken,
      body: { account: ACCOUNT, chainId: SEPOLIA_HEX },
    });
    assert.equal(reconnect.status, 200);
    assert.equal(bridge.getStatus().account, ACCOUNT);
    assert.equal(bridge.getStatus().chainId, 11155111);
    const staleHello = await api(bridge, '/api/hello', {
      method: 'POST',
      token: oldToken,
      body: { provider: 'old-tab', account: OTHER, chainId: '0x1' },
    });
    assert.equal(staleHello.status, 401);
    const staleStatus = await api(bridge, '/api/status', {
      method: 'POST',
      token: oldToken,
      body: { account: OTHER, chainId: '0x1' },
    });
    assert.equal(staleStatus.status, 401);
    status = bridge.getStatus();
    assert.equal(status.account, ACCOUNT);
    assert.equal(status.chainId, 11155111);
  } finally {
    await bridge.close();
  }
});

test('disconnect() during a slow /api/hello or /api/status body rejects it without repopulating state', async () => {
  const { bridge } = makeBridge();
  await bridge.ensureStarted();
  try {
    // Sends the first half of a JSON body, waits until the handler has passed auth and is reading the body,
    // then lets the caller disconnect before the rest of the body arrives.
    async function slowPost(pathname, token, firstPart, restPart) {
      let entered;
      const enteredP = new Promise((resolve) => {
        entered = resolve;
      });
      const hadOwn = Object.prototype.hasOwnProperty.call(bridge, '_readJson');
      const original = bridge._readJson;
      bridge._readJson = async function patched(req) {
        entered();
        return original.call(bridge, req);
      };
      let releaseBody;
      const releaseP = new Promise((resolve) => {
        releaseBody = resolve;
      });
      const responseP = new Promise((resolve, reject) => {
        const u = new URL(bridge.baseUrl);
        const req = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: pathname,
            method: 'POST',
            headers: { 'x-bridge-token': token, 'content-type': 'application/json' },
          },
          (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              text += chunk;
            });
            res.on('end', () => {
              let json = null;
              try {
                json = JSON.parse(text);
              } catch {
                // non-JSON response
              }
              resolve({ status: res.statusCode, json, text });
            });
          }
        );
        req.on('error', reject);
        req.write(firstPart, () => {
          releaseP.then(() => req.end(restPart));
        });
      });
      const response = responseP;
      const enteredResult = enteredP.then(() => {
        if (hadOwn) bridge._readJson = original;
        else delete bridge._readJson;
      });
      return { entered: enteredResult, release: releaseBody, response };
    }

    // Establish session 1 via status.
    const firstSession = await api(bridge, '/api/status', {
      method: 'POST',
      body: { provider: 'MetaMask', account: ACCOUNT, chainId: SEPOLIA_HEX },
    });
    assert.equal(firstSession.status, 200);
    const token1 = bridge.token;

    // Slow /api/hello from session 1: disconnect before its body arrives, reconnect, then release it.
    const slowHello = await slowPost('/api/hello', token1, '{"provider":"old-tab",', `"account":"${OTHER}","chainId":"0x1"}`);
    await slowHello.entered;
    const cleared = bridge.disconnect();
    assert.equal(cleared.account, null);
    const token2 = bridge.token;
    const reconnect1 = await api(bridge, '/api/status', {
      method: 'POST',
      token: token2,
      body: { provider: 'MetaMask', account: ACCOUNT, chainId: SEPOLIA_HEX },
    });
    assert.equal(reconnect1.status, 200);
    slowHello.release();
    const staleHello = await slowHello.response;
    assert.equal(staleHello.status, 401);
    assert.deepEqual(staleHello.json, { ok: false, error: 'unauthorized' });
    let status = bridge.getStatus();
    assert.equal(status.account, ACCOUNT);
    assert.equal(status.chainId, 11155111);
    assert.equal(status.provider, 'MetaMask');

    // Slow /api/status from session 2: disconnect before its body arrives, reconnect, then release it.
    const slowStatus = await slowPost('/api/status', token2, '{"account":"', `${OTHER}","chainId":"0x1","provider":"old-tab"}`);
    await slowStatus.entered;
    bridge.disconnect();
    const token3 = bridge.token;
    const reconnect2 = await api(bridge, '/api/status', {
      method: 'POST',
      token: token3,
      body: { provider: 'MetaMask', account: ACCOUNT, chainId: SEPOLIA_HEX },
    });
    assert.equal(reconnect2.status, 200);
    slowStatus.release();
    const staleStatus = await slowStatus.response;
    assert.equal(staleStatus.status, 401);
    assert.deepEqual(staleStatus.json, { ok: false, error: 'unauthorized' });
    status = bridge.getStatus();
    assert.equal(status.account, ACCOUNT);
    assert.equal(status.chainId, 11155111);
    assert.equal(status.provider, 'MetaMask');
  } finally {
    await bridge.close();
  }
});
