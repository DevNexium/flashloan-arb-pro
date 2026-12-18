'use strict';

/**
 * Browser side of the MetaMask wallet bridge (served by app/wallet-bridge.js on 127.0.0.1).
 *
 * - discovers the injected wallet through EIP-6963 (prefers MetaMask) with window.ethereum fallback
 * - long-polls the desktop app for JSON-RPC requests and forwards them to the wallet
 * - never sees or stores any key material
 */

(function () {
  const SEPOLIA = { chainId: '0xaa36a7', chainName: 'Sepolia', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 } };
  const token = new URLSearchParams(String(window.location.hash || '').replace(/^#/, '')).get('token') || '';
  const headers = { 'content-type': 'application/json', 'x-bridge-token': token };

  const $ = (id) => document.getElementById(id);
  const state = {
    eth: null,
    info: null,
    account: null,
    chainId: null,
    fatal: false,
    announced: [],
    busy: false,
    log: [],
  };

  function truncateMiddle(text, head = 10, tail = 8) {
    const s = String(text || '');
    if (s.length <= head + tail + 1) return s;
    return `${s.slice(0, head)}\u2026${s.slice(-tail)}`;
  }

  function chainLabel(chainId) {
    if (!chainId) return '\u2014';
    if (chainId === 11155111) return 'Sepolia (11155111)';
    if (chainId === 1) return 'Ethereum mainnet (1)';
    return `Chain ${chainId}`;
  }

  function setPill(text, kind) {
    const pill = $('status-pill');
    pill.textContent = text;
    pill.className = `pill ${kind || ''}`.trim();
  }

  function render() {
    const provName = state.info && state.info.name ? state.info.name : null;
    $('provider-name').textContent = provName || 'Not detected';
    $('account').textContent = state.account ? truncateMiddle(state.account, 12, 10) : 'Not connected';
    $('account').title = state.account || '';
    $('chain').textContent = chainLabel(state.chainId);

    $('fatal').hidden = !state.fatal;
    if (state.fatal) $('fatal').textContent = state.fatal;

    if (state.fatal) {
      setPill('Stopped', 'bad');
      $('connect-btn').disabled = true;
      $('switch-btn').disabled = true;
      return;
    }
    const ready = Boolean(state.eth && state.account && state.chainId === 11155111);
    if (!state.eth) setPill('No wallet found', 'bad');
    else if (!state.account) setPill('Wallet detected \u2014 click Connect', 'warn');
    else if (state.chainId !== 11155111) setPill('Switch to Sepolia', 'warn');
    else setPill('Ready \u2014 connected to Sepolia', 'ok');

    $('connect-btn').disabled = !state.eth || state.busy;
    $('connect-btn').textContent = state.account ? 'Re-connect / switch account' : 'Connect MetaMask';
    $('switch-btn').disabled = !state.eth || state.busy || state.chainId === 11155111;
    $('provider-line').textContent = state.eth
      ? `${provName || 'Injected wallet'} is available in this browser. The desktop app will ask it to sign transactions; you approve each one in the wallet popup.`
      : 'No EVM wallet was found in this browser. Install the MetaMask extension, unlock it, then click "Re-detect wallet".';
    void ready;
  }

  function renderLog() {
    const list = $('log');
    while (list.firstChild) list.removeChild(list.firstChild);
    if (state.log.length === 0) {
      const li = document.createElement('li');
      li.textContent = 'No requests yet. Start an action in the desktop app \u2014 it will show up here.';
      list.appendChild(li);
      return;
    }
    for (const item of state.log) {
      const li = document.createElement('li');
      if (item.state) li.className = item.state;
      const text = document.createElement('span');
      text.textContent = item.text;
      const time = document.createElement('span');
      time.className = 'time';
      time.textContent = item.time;
      li.appendChild(text);
      li.appendChild(time);
      list.appendChild(li);
    }
  }

  function addLog(text, kind) {
    const now = new Date();
    const stamp = now.toTimeString().slice(0, 8);
    state.log.unshift({ text, state: kind || '', time: stamp, id: Date.now() + Math.random() });
    if (state.log.length > 12) state.log.length = 12;
    renderLog();
  }

  /** Starts a "waiting for MetaMask" entry; any still-active entry from before is marked as interrupted. */
  function updateActiveLog(text) {
    for (const item of state.log) {
      if (item.active) {
        item.active = false;
        if (item.state === 'active') item.state = 'fail';
      }
    }
    state.log.unshift({ text, state: 'active', time: new Date().toTimeString().slice(0, 8), active: true });
    if (state.log.length > 12) state.log.length = 12;
    renderLog();
  }

  /** Completes the currently active entry with the final outcome. */
  function finishActiveLog(text, kind) {
    const active = state.log.find((l) => l.active);
    if (active) {
      active.active = false;
      active.text = text;
      active.state = kind;
    } else {
      state.log.unshift({ text, state: kind, time: new Date().toTimeString().slice(0, 8) });
      if (state.log.length > 12) state.log.length = 12;
    }
    renderLog();
  }

  async function postJson(path, body) {
    const res = await fetch(path, { method: 'POST', headers, body: JSON.stringify(body || {}), cache: 'no-store' });
    if (!res.ok) throw new Error(`bridge HTTP ${res.status}`);
    return res.json().catch(() => ({}));
  }

  async function pushStatus() {
    try {
      await postJson('/api/status', { account: state.account, chainId: state.chainId, provider: state.info ? state.info.name : null });
    } catch {
      // the desktop app may have closed; polling will surface a fatal error
    }
  }

  async function pushHello() {
    try {
      await postJson('/api/hello', { account: state.account, chainId: state.chainId, provider: state.info ? state.info.name : null });
    } catch {
      // ignore
    }
  }

  function describeRequest(req) {
    switch (req.method) {
      case 'eth_requestAccounts':
        return 'Waiting for you in MetaMask: connect your account';
      case 'eth_chainId':
      case 'eth_accounts':
        return 'Reading wallet state\u2026';
      case 'wallet_switchEthereumChain':
        return 'Waiting for you in MetaMask: switch to Sepolia';
      case 'wallet_addEthereumChain':
        return 'Waiting for you in MetaMask: add Sepolia';
      case 'eth_sendTransaction':
        return 'Waiting for you in MetaMask: review and confirm the transaction';
      default:
        return `Waiting for you in MetaMask: ${req.method}`;
    }
  }

  function friendlyError(err) {
    if (!err) return 'Unknown wallet error';
    const code = err.code !== undefined ? err.code : null;
    if (code === 4001) return 'Request rejected in MetaMask.';
    const msg = String(err.message || err.shortMessage || err);
    return msg.length > 300 ? `${msg.slice(0, 297)}\u2026` : msg;
  }

  // ---- provider discovery (EIP-6963, then window.ethereum) -------------------------------------

  function chooseProvider() {
    const mm = state.announced.find((d) => d.info && d.info.rdns === 'io.metamask');
    const pick = mm || state.announced[0];
    if (pick) return { eth: pick.provider, info: { name: pick.info.name || 'Injected wallet', rdns: pick.info.rdns || '' } };
    if (window.ethereum) {
      return {
        eth: window.ethereum,
        info: { name: window.ethereum.isMetaMask ? 'MetaMask' : window.ethereum.name || 'Injected wallet', rdns: '' },
      };
    }
    return null;
  }

  function attachProvider(eth) {
    if (state.eth === eth) return;
    if (state.eth && state.eth.removeListener) {
      try {
        state.eth.removeListener('accountsChanged', onAccountsChanged);
        state.eth.removeListener('chainChanged', onChainChanged);
      } catch {
        // ignore
      }
    }
    state.eth = eth;
    if (eth && eth.on) {
      eth.on('accountsChanged', onAccountsChanged);
      eth.on('chainChanged', onChainChanged);
    }
  }

  function onAccountsChanged(accounts) {
    state.account = Array.isArray(accounts) && accounts[0] ? accounts[0] : null;
    render();
    pushStatus();
  }

  function onChainChanged(chainIdHex) {
    const n = Number(BigInt(chainIdHex));
    state.chainId = Number.isFinite(n) ? n : null;
    render();
    pushStatus();
  }

  async function detectProvider() {
    const picked = chooseProvider();
    if (!picked) {
      state.eth = null;
      state.info = null;
      state.account = null;
      state.chainId = null;
      render();
      return;
    }
    const changed = state.eth !== picked.eth;
    state.info = picked.info;
    attachProvider(picked.eth);
    if (!changed && state.account !== null) {
      render();
      return;
    }
    try {
      const accounts = await picked.eth.request({ method: 'eth_accounts' });
      const chainHex = await picked.eth.request({ method: 'eth_chainId' });
      state.account = Array.isArray(accounts) && accounts[0] ? accounts[0] : null;
      const n = Number(BigInt(chainHex));
      state.chainId = Number.isFinite(n) ? n : null;
    } catch {
      state.account = null;
      state.chainId = null;
    }
    render();
    await pushHello();
  }

  window.addEventListener('eip6963:announceProvider', (event) => {
    if (event.detail && event.detail.provider) {
      state.announced.push(event.detail);
      detectProvider();
    }
  });

  // ---- button actions -------------------------------------------------------------------------

  async function onConnect() {
    if (!state.eth || state.busy) return;
    state.busy = true;
    render();
    try {
      const accounts = await state.eth.request({ method: 'eth_requestAccounts' });
      state.account = Array.isArray(accounts) && accounts[0] ? accounts[0] : null;
      const chainHex = await state.eth.request({ method: 'eth_chainId' });
      const n = Number(BigInt(chainHex));
      state.chainId = Number.isFinite(n) ? n : null;
      addLog(state.account ? `Connected ${truncateMiddle(state.account, 8, 6)} on ${chainLabel(state.chainId)}` : 'No account returned', state.account ? 'done' : 'fail');
      await pushStatus();
    } catch (err) {
      addLog(friendlyError(err), 'fail');
    } finally {
      state.busy = false;
      render();
    }
  }

  async function onSwitch() {
    if (!state.eth || state.busy) return;
    state.busy = true;
    render();
    try {
      try {
        await state.eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: SEPOLIA.chainId }] });
      } catch (err) {
        if (Number(err && err.code) === 4902) {
          await state.eth.request({
            method: 'wallet_addEthereumChain',
            params: [{ ...SEPOLIA, rpcUrls: ['https://ethereum-sepolia-rpc.publicnode.com'], blockExplorerUrls: ['https://sepolia.etherscan.io'] }],
          });
        } else {
          throw err;
        }
      }
      const chainHex = await state.eth.request({ method: 'eth_chainId' });
      state.chainId = Number(BigInt(chainHex));
      addLog(`Switched to ${chainLabel(state.chainId)}`, 'done');
      await pushStatus();
    } catch (err) {
      addLog(friendlyError(err), 'fail');
    } finally {
      state.busy = false;
      render();
    }
  }

  // ---- request relay --------------------------------------------------------------------------

  async function handleRequest(req) {
    updateActiveLog(describeRequest(req));
    try {
      if (!state.eth) {
        const err = new Error('MetaMask is not available in this browser. Install or unlock the MetaMask extension, then try again.');
        err.code = 4900;
        throw err;
      }
      const result = await state.eth.request({ method: req.method, params: req.params || [] });
      if (req.method === 'eth_requestAccounts' && Array.isArray(result) && result[0]) {
        state.account = result[0];
        try {
          const chainHex = await state.eth.request({ method: 'eth_chainId' });
          state.chainId = Number(BigInt(chainHex));
        } catch {
          // keep old value
        }
        render();
        await pushStatus();
      }
      await postJson('/api/result', { id: req.id, result });
      const doneText =
        req.method === 'eth_sendTransaction'
          ? `Transaction submitted: ${truncateMiddle(result, 10, 8)}`
          : req.method === 'eth_requestAccounts'
            ? `Account connected: ${truncateMiddle(state.account || '', 8, 6)}`
            : `${req.method} completed`;
      finishActiveLog(doneText, 'done');
    } catch (err) {
      const message = friendlyError(err);
      try {
        await postJson('/api/result', { id: req.id, error: { code: err && err.code !== undefined ? err.code : null, message } });
      } catch {
        // desktop app went away
      }
      finishActiveLog(message, 'fail');
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function pollLoop() {
    while (!state.fatal) {
      let res;
      try {
        res = await fetch('/api/poll', { headers, cache: 'no-store' });
      } catch {
        await sleep(1200);
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        state.fatal = 'Invalid or expired bridge token. Close this tab and click "Connect MetaMask" in the desktop app again.';
        render();
        return;
      }
      if (!res.ok) {
        await sleep(800);
        continue;
      }
      let data;
      try {
        data = await res.json();
      } catch {
        await sleep(400);
        continue;
      }
      if (data && data.request) await handleRequest(data.request);
    }
  }

  function init() {
    if (!token) {
    state.fatal = 'Missing bridge token. Open this page from the Flashloan-Arb-Pro desktop app (Connect MetaMask).';
      render();
      return;
    }
    $('connect-btn').addEventListener('click', onConnect);
    $('switch-btn').addEventListener('click', onSwitch);
    $('retry-btn').addEventListener('click', () => {
      state.announced = [];
      window.dispatchEvent(new Event('eip6963:requestProvider'));
      detectProvider();
    });
    render();
    renderLog();
    window.dispatchEvent(new Event('eip6963:requestProvider'));
    detectProvider();
    // Some extension versions inject window.ethereum slightly after DOMContentLoaded.
    setTimeout(detectProvider, 600);
    pollLoop();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
