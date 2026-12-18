'use strict';

/**
 * Renderer for the Flashloan-Arb-Pro trading console.
 *
 * Everything here is presentation + input validation. Chain reads, route optimisation, eth_call simulation,
 * receipt tracking and MetaMask signing all happen in the main process (app/main.js -> app/backend.js +
 * app/wallet-bridge.js), reached through the narrow window.api bridge in preload.js. The renderer never holds
 * a private key and never talks to the network directly (CSP: connect-src 'none').
 *
 * No innerHTML is used with dynamic data; every value is inserted with textContent / createTextNode.
 */

(function () {
  const api = window.api;
  const $ = (id) => document.getElementById(id);
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SEPOLIA_CHAIN_ID = 11155111;
  const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

  function emptyWallet() {
    return {
      connected: false,
      account: null,
      chainId: null,
      bridge: { running: false, browserConnected: false, pending: false, provider: null },
    };
  }

  const state = {
    info: null,
    mode: 'scan',
    theme: 'dark',
    language: 'en',
    networkId: 'ethereum',
    testnet: null,
    testnetLoadedAt: 0,
    wallet: emptyWallet(),
    arb: { pair: null, asset: '', preview: null, previewKey: null, exec: null },
    scan: null,
    scanError: null,
    scanHistory: [],
    dry: null,
    selectedPairs: new Set(),
    busy: {},
    polling: false,
    pendingTimer: null,
    pendingPolls: 0,
    req: { testnet: 0, scan: 0, dry: 0, preview: 0, exec: 0 },
  };

  let readyResolve = null;
  let routeSceneDispose = null;
  let routeRenderToken = 0;
  const readyPromise = new Promise((resolve) => {
    readyResolve = resolve;
  });

  // -----------------------------------------------------------------------------------------------
  // Preferences (best effort; the app works fine without localStorage)
  // -----------------------------------------------------------------------------------------------
  const store = {
    get(key, fallback) {
      try {
        const v = window.localStorage.getItem(`flashloan-arb:${key}`);
        return v === null ? fallback : v;
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        window.localStorage.setItem(`flashloan-arb:${key}`, String(value));
      } catch {
        // ignore
      }
    },
  };

  // -----------------------------------------------------------------------------------------------
  // DOM helpers
  // -----------------------------------------------------------------------------------------------
  function append(node, children) {
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
    }
  }

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'dataset') Object.assign(node.dataset, v);
        else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected' || k === 'value') node[k] = v;
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    append(node, children);
    return node;
  }

  function svgNode(tag, attrs, ...children) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null) continue;
        node.setAttribute(k, String(v));
      }
    }
    append(node, children);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  function setText(id, text) {
    $(id).textContent = text === undefined || text === null || text === '' ? '\u2014' : String(text);
  }

  // -----------------------------------------------------------------------------------------------
  // Formatting
  // -----------------------------------------------------------------------------------------------
  function withPlus(s) {
    if (s === null || s === undefined) return '\u2014';
    const str = String(s);
    if (str.startsWith('-') || str.startsWith('>') || str.startsWith('<')) return str;
    if (/^[0.,]+$/.test(str)) return str;
    return `+${str}`;
  }

  /** Sign class for a raw integer string (may be negative, zero or positive). */
  function signClassRaw(raw) {
    if (raw === null || raw === undefined) return '';
    const s = String(raw);
    if (s.startsWith('-')) return 'neg';
    if (/^(0+|0x0*)$/.test(s)) return '';
    return 'pos';
  }

  function isPositiveRaw(raw) {
    if (raw === null || raw === undefined) return false;
    const s = String(raw);
    return /^\d+$/.test(s) && !/^0+$/.test(s);
  }

  function toNum(human) {
    const n = Number(String(human).replace(/,/g, ''));
    return Number.isFinite(n) ? n : 0;
  }

  function fmtDateTime(iso) {
    const d = new Date(iso);
    if (!iso || Number.isNaN(d.getTime())) return '\u2014';
    return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function fmtTime(iso) {
    const d = new Date(iso);
    if (!iso || Number.isNaN(d.getTime())) return '\u2014';
    return d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  }

  function fmtPctValue(n, digits = 2) {
    const v = Number(n);
    return Number.isFinite(v) ? `${v.toFixed(digits)}%` : '\u2014';
  }

  function shortRoute(route) {
    return String(route || '').replace(/\s*->\s*/g, ' \u2192 ');
  }

  function shortAddress(address, head = 6, tail = 4) {
    const s = String(address || '');
    if (!s) return '\u2014';
    if (s.length <= head + tail + 2) return s;
    return `${s.slice(0, head)}\u2026${s.slice(-tail)}`;
  }

  /** Compact number for chart axes and chips (token units, no currency symbol). */
  function compactNum(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || Math.abs(n) < 0.0000001) return '0';
    const abs = Math.abs(n);
    const sign = n < 0 ? '-' : '';
    if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(2)}k`;
    if (abs >= 100) return `${sign}${abs.toFixed(1)}`;
    if (abs >= 1) return `${sign}${abs.toFixed(3)}`;
    if (abs >= 0.001) return `${sign}${abs.toFixed(4)}`;
    return `${sign}${abs.toPrecision(3)}`;
  }

  function hostOf(url) {
    try {
      return new URL(String(url)).host;
    } catch {
      return String(url || '');
    }
  }

  // -----------------------------------------------------------------------------------------------
  // Toast / busy state / button syncing
  // -----------------------------------------------------------------------------------------------
  let toastTimer = null;
  function toast(message, kind = 'info') {
    const node = $('toast');
    node.textContent = message;
    node.className = `toast toast-${kind}`;
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(
      () => {
        node.hidden = true;
      },
      kind === 'error' ? 9000 : 5000
    );
  }

  function isConnected() {
    return Boolean(state.wallet.account);
  }

  function onSepolia() {
    return Boolean(state.wallet.account) && Number(state.wallet.chainId) === SEPOLIA_CHAIN_ID;
  }

  function wrongChain() {
    return isConnected() && Number(state.wallet.chainId) !== SEPOLIA_CHAIN_ID;
  }

  function updatePill() {
    const pill = $('status-pill');
    const busy = state.busy;
    if (busy.connect) {
      pill.textContent = 'Waiting for MetaMask\u2026';
      pill.className = 'pill pill-busy';
    } else if (busy.execute) {
      pill.textContent = 'Waiting for receipt\u2026';
      pill.className = 'pill pill-busy';
    } else if (busy.deploy || busy.wrap || busy.faucet) {
      pill.textContent = 'Waiting for receipt\u2026';
      pill.className = 'pill pill-busy';
    } else if (busy.refresh || busy.preview || busy.scan || busy.dry) {
      pill.textContent = 'Working\u2026';
      pill.className = 'pill pill-busy';
    } else if (state.mode === 'testnet' && state.testnet && state.testnet.rpcError) {
      pill.textContent = 'RPC unreachable';
      pill.className = 'pill pill-error';
    } else {
      pill.textContent = 'Idle';
      pill.className = 'pill pill-idle';
    }
  }

  function setBusy(key, on) {
    state.busy[key] = Boolean(on);
    updatePill();
    refreshButtons();
  }

  /** Can the preview currently on screen be executed as-is? */
  function canExecuteNow() {
    const a = state.arb;
    if (!isConnected() || !onSepolia()) return false;
    const v = state.testnet;
    const c = v && v.contract;
    if (!c || !c.address || !c.deployed) return false;
    if (c.ownerMatches === false) return false;
    const p = a.preview;
    if (!p || p.ok === false || p.reason !== 'route') return false;
    if (!p.contractSimulation) return false;
    if (!isPositiveRaw(p.minProfitRaw)) return false;
    if (!isPositiveRaw(p.simulatedProfitRaw) || !isPositiveRaw(p.expectedNetProfitRaw)) return false;
    if (p.netAfterGasPositive === false) return false;
    if (a.previewKey === null || a.previewKey !== arbInputKey()) return false;
    return true;
  }

  function refreshButtons() {
    const connected = isConnected();
    const sepolia = onSepolia();
    const connectBusy = Boolean(state.busy.connect);
    const connectLabel = connectBusy ? 'Check MetaMask\u2026' : !connected ? 'Connect MetaMask' : sepolia ? 'Reconnect' : 'Switch to Sepolia';

    const connectBtn = $('wallet-connect-btn');
    connectBtn.textContent = connectLabel;
    connectBtn.disabled = connectBusy;
    $('onboard-connect-btn').textContent = connectBusy ? 'Waiting for MetaMask\u2026' : 'Connect MetaMask';
    $('onboard-connect-btn').disabled = connectBusy;
    $('wallet-forget-btn').disabled = connectBusy || !connected;

    const toggles = [
      ['scan-btn', 'scan', 'Scan live pools', 'Scanning\u2026'],
      ['dry-run-btn', 'dry', 'Dry run', 'Simulating\u2026'],
      ['refresh-btn', 'refresh', 'Refresh', 'Refreshing\u2026'],
      ['wrap-btn', 'wrap', 'Wrap ETH', 'Wrapping\u2026'],
      ['arb-preview-btn', 'preview', 'Preview route (eth_call)', 'Simulating\u2026'],
    ];
    for (const [id, key, idle, working] of toggles) {
      const btn = $(id);
      btn.disabled = Boolean(state.busy[key]);
      btn.textContent = state.busy[key] ? working : idle;
    }
    // Wallet actions also need the right chain.
    $('wrap-btn').disabled = Boolean(state.busy.wrap) || !sepolia;

    const v = state.testnet;
    const c = v && v.contract;
    const deployBtn = $('deploy-btn');
    if (state.busy.deploy) deployBtn.textContent = 'Deploying\u2026 confirm in MetaMask';
    else if (!connected) deployBtn.textContent = 'Connect MetaMask to deploy';
    else if (!sepolia) deployBtn.textContent = 'Switch MetaMask to Sepolia';
    else if (c && c.address) deployBtn.textContent = 'Redeploy contract';
    else deployBtn.textContent = 'Deploy contract';
    deployBtn.disabled = Boolean(state.busy.deploy) || !sepolia || connectBusy;

    const execBtn = $('arb-execute-btn');
    execBtn.textContent = state.busy.exec ? 'Waiting for MetaMask / receipt\u2026' : 'Execute via MetaMask';
    const canExec = canExecuteNow() && !state.busy.exec;
    execBtn.disabled = !canExec;
    if (!state.busy.exec) {
      if (!connected) execBtn.title = 'Connect MetaMask first.';
      else if (!sepolia) execBtn.title = 'Switch MetaMask to Sepolia first.';
      else if (!c || !c.address || !c.deployed) execBtn.title = 'Deploy and verify the contract first.';
      else if (c.ownerMatches === false) execBtn.title = 'The connected account is not the contract owner.';
      else if (!state.arb.preview || state.arb.preview.reason !== 'route') execBtn.title = 'Run a preview first.';
      else if (!canExecuteNow()) execBtn.title = 'Preview the current inputs again (or the simulation was not profitable).';
      else execBtn.title = 'Send this transaction on Sepolia and confirm it in MetaMask.';
    }

    for (const btn of document.querySelectorAll('.faucet-btn')) {
      btn.disabled = Boolean(state.busy.faucet) || !sepolia;
      btn.textContent = state.busy.faucet ? 'Minting\u2026' : btn.dataset.label || 'Mint';
    }
  }

  // -----------------------------------------------------------------------------------------------
  // Navigation / sidebar
  // -----------------------------------------------------------------------------------------------
  const MODE_COPY = {
    testnet: {
      title: 'Testnet',
      subtitle: 'Sepolia \u00b7 real on-chain trades signed by your MetaMask \u00b7 no real money',
      safety:
        'Testnet only: transactions are signed by your MetaMask on Sepolia and cost worthless test ETH. Real mainnet execution is CLI-only and requires --execute, CONFIRM_REAL=yes, PRIVATE_KEY and CONTRACT_ADDRESS.',
    },
    scan: {
      title: 'Live scan \u2014 read only',
      subtitle: 'Live pool data from public RPCs \u00b7 scans and dry runs only \u00b7 no private key, nothing is sent',
      safety:
        'Read-only workspace: this window never signs or broadcasts a transaction in Live scan mode. Guarded mainnet execution stays in the CLI (real run --execute).',
    },
    routes3d: {
      title: 'Routes 3D',
      subtitle: 'Explore actual pools and liquidity sources from your latest scan',
      safety: 'Visualization of read-only scan data. Node sizing and route details use reported values only; no trade has been executed.',
    },
  };

  const MODE_COPY_FA = {
    testnet: {
      title: 'تست‌نت',
      subtitle: 'سپولیا · تراکنش زنجیره‌ای با امضای MetaMask · بدون پول واقعی',
      safety: 'فقط تست‌نت: تراکنش‌ها با MetaMask روی سپولیا امضا می‌شوند و از ETH آزمایشی استفاده می‌کنند. اجرای Mainnet فقط از CLI و با کنترل‌های ایمنی فعال است.',
    },
    scan: {
      title: 'اسکن زنده · فقط‌خواندنی',
      subtitle: 'دادهٔ زندهٔ استخرها · اسکن و شبیه‌سازی · بدون امضا و ارسال تراکنش',
      safety: 'این فضا فقط‌خواندنی است و تراکنشی امضا یا منتشر نمی‌کند.',
    },
    routes3d: {
      title: 'مسیرها · سه‌بعدی',
      subtitle: 'نمایش استخرها و منابع نقدینگی بر پایهٔ آخرین اسکن',
      safety: 'نمایش داده‌های اسکن فقط‌خواندنی؛ اندازهٔ گره‌ها و جزئیات مسیر فقط از داده‌های گزارش‌شده استفاده می‌کنند.',
    },
  };

  function applyAppearance() {
    document.documentElement.dataset.theme = state.theme;
    document.documentElement.lang = state.language;
    document.documentElement.dir = state.language === 'fa' ? 'rtl' : 'ltr';
    $('appearance-theme').value = state.theme;
    $('appearance-language').value = state.language;
    const persian = state.language === 'fa';
    const translations = persian
      ? { workspace: 'فضای کاری', network: 'شبکه', testnet: 'تست‌نت', safety: 'ایمنی', settings: 'تنظیمات', openState: 'باز کردن پوشهٔ داده', testnetMode: 'تست‌نت', testnetSub: 'سپولیا · تراکنش آزمایشی با MetaMask', scanMode: 'اسکن زنده', scanSub: 'Mainnet و L2 · فقط‌خواندنی' }
      : { workspace: 'Workspace', network: 'Network', testnet: 'Testnet', safety: 'Safety', settings: 'Settings', openState: 'Open state folder', testnetMode: 'Testnet', testnetSub: 'Sepolia · real trades via MetaMask', scanMode: 'Live scan', scanSub: 'Mainnet & L2s · read-only' };
    const labels = document.querySelectorAll('.sidebar .side-label');
    if (labels[0]) labels[0].textContent = translations.workspace;
    if (labels[1]) labels[1].textContent = translations.network;
    if (labels[2]) labels[2].textContent = translations.testnet;
    if (labels[3]) labels[3].textContent = translations.safety;
    $('settings-btn').textContent = translations.settings;
    $('open-state-btn').textContent = translations.openState;
    const testnetButton = document.querySelector('.mode-btn[data-mode="testnet"]');
    const scanButton = document.querySelector('.mode-btn[data-mode="scan"]');
    const routesButton = document.querySelector('.mode-btn[data-mode="routes3d"]');
    testnetButton.querySelector('.mode-title').textContent = translations.testnetMode;
    testnetButton.querySelector('.mode-sub').textContent = translations.testnetSub;
    scanButton.querySelector('.mode-title').textContent = translations.scanMode;
    scanButton.querySelector('.mode-sub').textContent = translations.scanSub;
    routesButton.querySelector('.mode-title').textContent = persian ? 'مسیرها · سه‌بعدی' : 'Routes 3D';
    routesButton.querySelector('.mode-sub').textContent = persian ? 'نمایش داده‌های آخرین اسکن' : 'Explore the latest scan data';
    syncModeUI();
  }

  function syncModeUI() {
    for (const btn of document.querySelectorAll('.mode-btn')) {
      const active = btn.dataset.mode === state.mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    $('testnet-view').hidden = state.mode !== 'testnet';
    $('scan-view').hidden = state.mode !== 'scan';
    $('routes3d-view').hidden = state.mode !== 'routes3d';
    $('network-group').hidden = state.mode !== 'scan';
    $('testnet-side-group').hidden = state.mode !== 'testnet';
    const copy = (state.language === 'fa' ? MODE_COPY_FA : MODE_COPY)[state.mode];
    setText('view-title', copy.title);
    setText('view-subtitle', copy.subtitle);
    setText('side-safety', copy.safety);
    updatePill();
    refreshButtons();
    if (state.mode === 'routes3d') renderRoutes3D();
    else if (routeSceneDispose) { routeSceneDispose(); routeSceneDispose = null; }
  }

  function setMode(mode) {
    const next = ['scan', 'routes3d'].includes(mode) ? mode : 'testnet';
    if (state.mode === next) return;
    state.mode = next;
    store.set('mode-v2', next);
    syncModeUI();
    if (next === 'testnet') loadTestnet({ quiet: true });
  }

  async function renderRoutes3D() {
    const token = ++routeRenderToken;
    if (routeSceneDispose) { routeSceneDispose(); routeSceneDispose = null; }
    const host = $('routes-canvas');
    host.replaceChildren();
    const fallback = $('routes-fallback');
    fallback.hidden = true;
    const { routeGraphFromScan } = await import('./routes-data.mjs');
    if (token !== routeRenderToken || state.mode !== 'routes3d') return;
    const graph = routeGraphFromScan(state.scan);
    if (!graph) {
      $('routes-pair').textContent = state.scan?.results?.length ? 'No complete pool data' : 'No scan available';
      $('routes-summary').textContent = state.scan?.results?.length ? 'The latest scan has no successfully loaded pools to visualize.' : 'Run a live scan to map discovered pools and liquidity sources.';
      $('routes-detail').textContent = 'Failed and incomplete pairs remain visible in the Live scan table with their reason; no placeholder nodes are shown here.';
      fallback.textContent = $('routes-summary').textContent;
      fallback.hidden = false;
      return;
    }
    $('routes-pair').textContent = graph.pair;
    $('routes-summary').textContent = `${graph.status} · ${graph.summary}`;
    $('routes-detail').textContent = `${graph.nodes.length} nodes · ${graph.edges.length} pool/liquidity relationships. Select a node for its exact scan details.`;
    const quality = store.get('routes-quality', 'balanced');
    if (quality === 'off') {
      fallback.textContent = `${graph.pair} · ${graph.status} · ${graph.summary}. 3D is disabled in Settings; use the Live scan table for the exact pair data.`;
      fallback.hidden = false;
      return;
    }
    try {
      const { mountRouteScene } = await import('./routes-scene.ts');
      if (token !== routeRenderToken || state.mode !== 'routes3d') return;
      routeSceneDispose = mountRouteScene(host, graph, (detail) => { $('routes-detail').textContent = detail; }, quality);
      $('routes-reset').onclick = () => renderRoutes3D();
    } catch (error) {
      fallback.textContent = `3D view unavailable: ${error?.message || 'WebGL could not be started'}. The scan data remains available in Live scan.`;
      fallback.hidden = false;
    }
  }

  function scanNetworks() {
    if (!state.info) return [];
    const list = state.info.networks.filter((n) => !n.testnet);
    return list.length > 0 ? list : state.info.networks;
  }

  function currentNetwork() {
    const list = scanNetworks();
    return list.find((n) => n.id === state.networkId) || list[0] || null;
  }

  function testnetInfoFromList() {
    if (!state.info) return null;
    return state.info.networks.find((n) => n.testnet) || state.info.networks.find((n) => n.id === 'sepolia') || null;
  }

  async function loadInfo() {
    const info = await api.info();
    if (!info || info.ok === false) throw new Error((info && info.error) || 'Could not load application info');
    state.info = info;
    $('scan-timeout').value = Math.max(1, Math.min(600, Math.round((Number(info.scanTimeoutMs) || 120000) / 1000)));
  }

  function renderSidebar() {
    const info = state.info;
    const list = scanNetworks();
    const select = clear($('network-select'));
    for (const net of list) {
      select.appendChild(el('option', { value: net.id, text: `${net.label} (chain ${net.chainId})` }));
    }
    if (!list.some((n) => n.id === state.networkId)) state.networkId = list[0] ? list[0].id : 'ethereum';
    select.value = state.networkId;

    clear($('side-fineprint'));
    append($('side-fineprint'), [
      el('div', { text: `v${info.version} \u00b7 Electron ${info.electron} \u00b7 ${info.packaged ? 'installed app' : 'dev mode'}` }),
      el('div', { text: `State: ${info.stateDir}`, title: info.stateDir }),
    ]);
    renderTestnetMeta();
    renderNetworkMeta();
  }

  function renderTestnetMeta() {
    const wrap = clear($('testnet-meta'));
    const v = state.testnet;
    if (v && v.network) {
      append(wrap, [
        el('div', { text: `${v.network.label} \u00b7 chain ${v.network.chainId}` }),
        el('div', { text: `RPC ${hostOf(v.network.rpc)}${v.blockNumber ? ` \u00b7 block #${v.blockNumber}` : ''}` }),
        el('div', { text: `Gas ${v.gasPriceText || '\u2014'} \u00b7 Aave premium ${fmtPctValue(v.network.aave.premiumBps / 100, 2)}` }),
        el('div', { text: `Pairs: ${v.network.pairs.join(', ')}` }),
      ]);
      return;
    }
    const net = testnetInfoFromList();
    if (!net) {
      wrap.appendChild(el('div', { text: 'Sepolia testnet' }));
      return;
    }
    append(wrap, [
      el('div', { text: `${net.label} \u00b7 chain ${net.chainId}` }),
      el('div', { text: `RPC ${hostOf(net.rpc)}` }),
      el('div', { text: `Pairs: ${net.pairs.join(', ')}` }),
    ]);
  }

  function renderNetworkMeta() {
    const net = currentNetwork();
    const wrap = clear($('net-meta'));
    if (!net) return;
    append(wrap, [
      el('div', { text: `Chain ID ${net.chainId} \u00b7 gas in ${net.nativeSymbol}` }),
      el('div', { text: `DEX fees: ${net.dexes.map((d) => `${d.name} ${d.feePct}%`).join(', ')}` }),
      el('div', { text: `Public RPC: ${hostOf(net.rpc)}` }),
    ]);
  }

  async function onNetworkChange() {
    state.networkId = $('network-select').value;
    store.set('network', state.networkId);
    state.req.scan += 1;
    state.req.dry += 1;
    state.busy.scan = false;
    state.busy.dry = false;
    state.scan = null;
    state.scanError = null;
    $('scan-progress').hidden = true;
    $('scan-error').hidden = true;
    state.dry = null;
    updatePill();
    renderNetworkMeta();
    resetScanControls();
    renderScan();
    renderDry();
    refreshButtons();
  }

  async function openUrl(url) {
    if (typeof url !== 'string' || !/^https:\/\//i.test(url)) {
      toast('Only https links can be opened.', 'error');
      return;
    }
    try {
      const res = await api.openExternal(url);
      if (res && res.ok === false) throw new Error(res.error || 'Could not open the link');
    } catch (err) {
      toast(err.message || String(err), 'error');
    }
  }

  function linkButton(label, url) {
    const btn = el('button', { type: 'button', class: 'link-btn', text: label, title: url });
    btn.addEventListener('click', () => openUrl(url));
    return btn;
  }

  // -----------------------------------------------------------------------------------------------
  // Wallet (MetaMask bridge) state + header
  // -----------------------------------------------------------------------------------------------
  function applyWallet(src) {
    if (!src || typeof src !== 'object') return;
    const bridgeSrc = src.bridge && typeof src.bridge === 'object' ? src.bridge : src;
    const account = typeof src.account === 'string' && ADDRESS_RE.test(src.account) ? src.account : null;
    const chainNum = src.chainId === undefined || src.chainId === null || src.chainId === '' ? null : Number(src.chainId);
    state.wallet = {
      connected: Boolean(account),
      account,
      chainId: Number.isFinite(chainNum) ? chainNum : null,
      bridge: {
        running: Boolean(bridgeSrc.running),
        browserConnected: Boolean(bridgeSrc.browserConnected),
        pending: Boolean(bridgeSrc.pending),
        provider: bridgeSrc.provider || (state.wallet.bridge && state.wallet.bridge.provider) || null,
      },
    };
  }

  function walletSig(w) {
    return w && w.account ? `${String(w.account).toLowerCase()}|${w.chainId === null || w.chainId === undefined ? '' : w.chainId}` : 'none';
  }

  function viewWalletSig(v) {
    if (!v || !v.wallet || !v.wallet.account) return 'none';
    const c = v.wallet.chainId === null || v.wallet.chainId === undefined ? '' : v.wallet.chainId;
    return `${String(v.wallet.account).toLowerCase()}|${c}`;
  }

  function renderWallet() {
    const box = $('wallet-box');
    box.hidden = false;
    const w = state.wallet;
    const connected = Boolean(w.account);
    const wrong = wrongChain();
    box.className = `wallet-box${connected ? ' connected' : ''}${wrong ? ' wrong-chain' : ''}`;

    const provider = w.bridge.provider || 'MetaMask';
    const bridgeNote = w.bridge.browserConnected ? 'bridge open' : 'bridge tab not open';
    if (connected) {
      $('wallet-label').textContent = state.busy.connect ? 'Waiting for MetaMask\u2026' : shortAddress(w.account);
      $('wallet-label').title = w.account;
      $('wallet-sub').textContent = wrong
        ? `Chain ${w.chainId === null ? 'unknown' : w.chainId} \u00b7 switch to Sepolia (11155111)`
        : `${provider} \u00b7 Sepolia \u00b7 ${bridgeNote}`;
    } else {
      $('wallet-label').textContent = state.busy.connect ? 'Waiting for MetaMask\u2026' : 'MetaMask not connected';
      $('wallet-label').title = '';
      $('wallet-sub').textContent = 'Sepolia Testnet \u00b7 chain 11155111';
    }
    $('wallet-forget-btn').hidden = !connected;
    $('wallet-bridge-btn').textContent = w.bridge.browserConnected ? 'Bridge tab' : 'Open bridge tab';
    refreshButtons();
  }

  async function connectWallet() {
    if (state.busy.connect) return;
    setBusy('connect', true);
    renderWallet();
    toast('Opening the wallet bridge tab in your browser. Approve the request in MetaMask.', 'info');
    try {
      const res = await api.connectWallet();
      if (!res || res.ok === false) throw new Error((res && res.error) || 'Could not connect MetaMask.');
      applyWallet(res.bridge || {});
      renderWallet();
      if (Number(res.chainId) === SEPOLIA_CHAIN_ID) {
        toast(`Connected ${shortAddress(res.account)} on Sepolia testnet.`, 'success');
      } else {
        toast('MetaMask is not on Sepolia yet. Open the bridge tab or switch the network in MetaMask.', 'error');
      }
    } catch (err) {
      toast(err.message || String(err), 'error');
    } finally {
      setBusy('connect', false);
      renderWallet();
      await loadTestnet({ quiet: true });
    }
  }

  async function openBridge() {
    try {
      const res = await api.openWalletBridge();
      if (!res || res.ok === false) throw new Error((res && res.error) || 'Could not open the wallet bridge tab.');
      toast('Wallet bridge tab opened in your browser. Keep it open while using the app.', 'info');
    } catch (err) {
      toast(err.message || String(err), 'error');
    }
  }

  async function forgetWallet() {
    try {
      const res = await api.disconnectWallet();
      if (res && res.ok !== false) applyWallet(res.bridge || res);
      renderWallet();
      toast('Local wallet connection cleared. Disconnect the site in MetaMask to revoke access.', 'info');
    } catch (err) {
      toast(err.message || String(err), 'error');
    }
    await loadTestnet({ quiet: true });
  }

  async function pollWallet() {
    if (state.polling || !api || state.busy.connect) return;
    state.polling = true;
    try {
      const st = await api.walletStatus();
      if (!st || st.ok === false) return;
      const before = walletSig(state.wallet);
      applyWallet(st);
      const after = walletSig(state.wallet);
      if (after !== before) {
        // The account or chain changed in MetaMask: refresh the header and the view (the view lists chainOk).
        renderWallet();
        if (state.mode === 'testnet') loadTestnet({ quiet: true });
      } else {
        // Keep the bridge hint fresh ("bridge open" / "bridge tab not open") without re-rendering tables.
        const note = state.wallet.bridge.browserConnected ? 'bridge open' : 'bridge tab not open';
        if (isConnected()) {
          const provider = state.wallet.bridge.provider || 'MetaMask';
          const text = wrongChain()
            ? `Chain ${state.wallet.chainId === null ? 'unknown' : state.wallet.chainId} \u00b7 switch to Sepolia (11155111)`
            : `${provider} \u00b7 Sepolia \u00b7 ${note}`;
          if ($('wallet-sub').textContent !== text) $('wallet-sub').textContent = text;
        }
        const btn = $('wallet-bridge-btn');
        const label = state.wallet.bridge.browserConnected ? 'Bridge tab' : 'Open bridge tab';
        if (btn.textContent !== label) btn.textContent = label;
      }
    } catch {
      // wallet status polling is best effort
    } finally {
      state.polling = false;
    }
  }

  // -----------------------------------------------------------------------------------------------
  // TESTNET MODE (Sepolia, real transactions via MetaMask)
  // -----------------------------------------------------------------------------------------------
  async function loadTestnet({ quiet = false, manual = false } = {}) {
    const reqId = ++state.req.testnet;
    if (manual) setBusy('refresh', true);
    try {
      const view = await api.testnetView();
      if (reqId !== state.req.testnet) return;
      if (!view || view.ok === false) throw new Error((view && view.error) || 'Failed to load the Sepolia testnet view');
      state.testnet = view;
      state.testnetLoadedAt = Date.now();
      applyWallet(view.wallet);
      renderWallet();
      renderTestnetMeta();
      renderTestnet();
      schedulePendingRefresh();
    } catch (err) {
      if (reqId === state.req.testnet) toast(err.message || String(err), 'error');
    } finally {
      if (reqId === state.req.testnet) {
        if (manual) setBusy('refresh', false);
        updatePill();
        refreshButtons();
      }
    }
  }

  function clearPendingRefresh() {
    if (state.pendingTimer) {
      clearTimeout(state.pendingTimer);
      state.pendingTimer = null;
    }
  }

  /** While a transaction is pending, quietly re-read receipts every few seconds (bounded). */
  function schedulePendingRefresh() {
    clearPendingRefresh();
    const v = state.testnet;
    if (!v || v.rpcError) {
      state.pendingPolls = 0;
      return;
    }
    const hasPending = (v.history || []).some((h) => h.status === 'pending');
    if (!hasPending) {
      state.pendingPolls = 0;
      return;
    }
    if (state.pendingPolls >= 60) return;
    state.pendingPolls += 1;
    state.pendingTimer = setTimeout(() => {
      state.pendingTimer = null;
      loadTestnet({ quiet: true });
    }, 5000);
  }

  function renderTestnetBanner(v) {
    const wrap = clear($('testnet-links'));
    const net = v.network;
    const faucets = net.faucets || [];
    for (const f of faucets) wrap.appendChild(linkButton(f.name, f.url));
    const explorerBase = net.explorerAddress ? String(net.explorerAddress).replace(/address\/?$/, '') : null;
    if (explorerBase) wrap.appendChild(linkButton(`${net.explorerName || 'Explorer'}`, explorerBase));
  }

  function renderFunding(v) {
    const native = v.balances.find((b) => b.isNative);
    const zeroEth = Boolean(native && native.raw !== null && /^0+$/.test(String(native.raw)));
    const show = Boolean(v.wallet.connected && zeroEth);
    $('funding-notice').hidden = !show;
    const wrap = clear($('funding-links'));
    if (!show) return;
    for (const f of v.network.faucets || []) wrap.appendChild(linkButton(f.name, f.url));
  }

  function renderOnboarding(v) {
    $('onboard-card').hidden = Boolean(v.wallet && v.wallet.connected);
  }

  function renderPnl(v) {
    const pnl = v.pnl;
    const primary = pnl.primary;
    const heroCard = $('hero-net-card');
    const heroVal = $('hero-net');
    const heroSub = $('hero-net-sub');
    const chips = clear($('hero-chips'));

    let sign = 'flat';
    if (primary) sign = String(primary.raw).startsWith('-') ? 'neg' : isPositiveRaw(primary.raw) ? 'pos' : 'flat';
    heroCard.className = `card hero-card ${sign}`;
    heroVal.classList.toggle('idle', !primary);

    if (primary) {
      heroVal.textContent = `${withPlus(primary.totalHuman)} ${primary.symbol}`;
      heroSub.textContent = `Cumulative realised profit in ${primary.symbol} from ${pnl.successCount} confirmed arbitrage${
        pnl.successCount === 1 ? '' : 's'
      }, after repaying the flash loan and premium. Gas is tracked separately.`;
    } else {
      heroVal.textContent = '\u2014';
      heroSub.textContent =
        pnl.pendingCount > 0
          ? 'No confirmed arbitrage yet \u2014 a transaction is still pending. Realised profit appears here once its receipt is mined.'
          : 'No confirmed arbitrage yet. Realised profit appears here after your first confirmed ArbExecuted event \u2014 never from simulated numbers.';
    }

    if (pnl.tradeCount > 0) {
      chips.appendChild(el('span', { class: 'chip', text: `${pnl.tradeCount} confirmed trade${pnl.tradeCount === 1 ? '' : 's'}` }));
      chips.appendChild(el('span', { class: 'chip chip-green', text: `${pnl.successCount} successful` }));
      if (pnl.revertedCount > 0) chips.appendChild(el('span', { class: 'chip chip-red', text: `${pnl.revertedCount} reverted` }));
    } else {
      chips.appendChild(el('span', { class: 'chip', text: 'Awaiting first on-chain trade' }));
    }
    if (pnl.pendingCount > 0) chips.appendChild(el('span', { class: 'chip', text: `${pnl.pendingCount} pending` }));

    // Stat cards
    setText('stat-trades', String(pnl.tradeCount));
    let tradesSub = 'No arbitrage executed yet';
    if (pnl.tradeCount > 0) {
      tradesSub = `${pnl.successCount} successful \u00b7 ${pnl.revertedCount} reverted`;
      if (pnl.pendingCount > 0) tradesSub += ` \u00b7 ${pnl.pendingCount} pending`;
    } else if (pnl.pendingCount > 0) {
      tradesSub = `${pnl.pendingCount} pending`;
    }
    setText('stat-trades-sub', tradesSub);

    const gasTx = (v.history || []).filter((h) => h && h.feeHuman !== null && h.feeHuman !== undefined).length;
    setText('stat-gas', `${pnl.gasSpent.human} ${pnl.gasSpent.symbol}`);
    setText(
      'stat-gas-sub',
      gasTx > 0
        ? `Paid across ${gasTx} confirmed transaction${gasTx === 1 ? '' : 's'} (deploy, faucet, wrap, trades)`
        : 'No gas spent yet \u2014 deploy, faucet mints and wraps are included too'
    );

    const native = v.balances.find((b) => b.isNative);
    if (v.wallet.connected && native && native.human !== null) {
      setText('stat-wallet', `${native.human} ${native.symbol}`);
      setText(
        'stat-wallet-sub',
        native.raw !== null && /^0+$/.test(String(native.raw))
          ? 'No test ETH for gas \u2014 claim some from the faucet below'
          : `Sepolia test ${native.symbol} \u00b7 no real value`
      );
    } else {
      setText('stat-wallet', '\u2014');
      setText(
        'stat-wallet-sub',
        v.wallet.connected ? 'Balance unavailable \u2014 the Sepolia RPC did not answer' : 'Connect MetaMask to see your test ETH balance'
      );
    }
  }

  function renderChartCard(v) {
    const pnl = v.pnl;
    const primary = pnl.primary;
    const stats = clear($('pnl-by-asset'));
    for (const a of pnl.byAsset || []) {
      const s = signClassRaw(a.raw);
      stats.appendChild(
        el('span', {
          class: `chip ${s === 'pos' ? 'chip-green' : s === 'neg' ? 'chip-red' : ''}`.trim(),
          text: `${a.symbol} ${withPlus(a.human)} \u00b7 ${a.count} trade${a.count === 1 ? '' : 's'}`,
        })
      );
    }
    const wrap = clear($('chart-wrap'));
    if (primary && Array.isArray(primary.series) && primary.series.length >= 2) {
      renderPnlChart(wrap, primary.series, primary.symbol);
      setText(
        'chart-sub',
        `Realised ${primary.symbol} profit after each confirmed arbitrage \u00b7 latest ${withPlus(primary.totalHuman)} ${primary.symbol}`
      );
    } else {
      setText('chart-sub', 'Realised token profit after each confirmed arbitrage');
      wrap.appendChild(
        el('div', {
          class: 'empty',
          text:
            pnl.pendingCount > 0
              ? 'A transaction is pending \u2014 the chart updates when its receipt is confirmed.'
              : 'No confirmed arbitrage yet. The cumulative realised P&L chart appears here after your first confirmed ArbExecuted event.',
        })
      );
    }
  }

  function renderPnlChart(wrap, series, symbol) {
    const W = 860;
    const H = 250;
    const padL = 70;
    const padR = 18;
    const padT = 18;
    const padB = 30;
    const n = series.length;

    let lo = 0;
    let hi = 0;
    for (const p of series) {
      const v = Number(p.cumulative) || 0;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    let span = hi - lo;
    if (span <= 0) {
      lo = -1;
      hi = 1;
      span = 2;
    }
    const min = lo - span * 0.1;
    const max = hi + span * 0.1;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const x = (i) => padL + (i / (n - 1)) * plotW;
    const y = (val) => padT + (1 - (val - min) / (max - min)) * plotH;

    const lastCum = Number(series[n - 1].cumulative) || 0;
    const lineColor = lastCum > 0 ? '#34d399' : lastCum < 0 ? '#fb7185' : '#38bdf8';

    const svg = svgNode('svg', {
      viewBox: `0 0 ${W} ${H}`,
      role: 'img',
      'aria-label': `Cumulative realised profit and loss chart in ${symbol}`,
    });

    svg.appendChild(
      svgNode(
        'defs',
        null,
        svgNode(
          'linearGradient',
          { id: 'pnlArea', x1: '0', y1: '0', x2: '0', y2: '1' },
          svgNode('stop', { offset: '0%', 'stop-color': lineColor, 'stop-opacity': '0.3' }),
          svgNode('stop', { offset: '100%', 'stop-color': lineColor, 'stop-opacity': '0' })
        )
      )
    );

    const ticks = 5;
    for (let t = 0; t < ticks; t += 1) {
      const val = min + ((max - min) * t) / (ticks - 1);
      const yy = y(val);
      svg.appendChild(
        svgNode('line', {
          x1: padL,
          y1: yy.toFixed(2),
          x2: W - padR,
          y2: yy.toFixed(2),
          stroke: 'rgba(148,163,184,0.12)',
          'stroke-width': 1,
        })
      );
      svg.appendChild(
        svgNode(
          'text',
          { x: padL - 10, y: (yy + 4).toFixed(2), 'text-anchor': 'end', fill: '#64748b', 'font-size': 11, 'font-family': 'Segoe UI, sans-serif' },
          `${compactNum(val)}`
        )
      );
    }

    if (min < 0 && max > 0) {
      svg.appendChild(
        svgNode('line', {
          x1: padL,
          y1: y(0).toFixed(2),
          x2: W - padR,
          y2: y(0).toFixed(2),
          stroke: 'rgba(148,163,184,0.45)',
          'stroke-width': 1,
          'stroke-dasharray': '4 4',
        })
      );
    }

    const step = Math.max(1, Math.ceil((n - 1) / 10));
    const idxs = new Set();
    for (let i = 0; i < n; i += step) idxs.add(i);
    idxs.add(n - 1);
    for (const i of idxs) {
      const p = series[i];
      const anchor = i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle';
      svg.appendChild(
        svgNode(
          'text',
          { x: x(i).toFixed(2), y: H - 8, 'text-anchor': anchor, fill: '#64748b', 'font-size': 11, 'font-family': 'Segoe UI, sans-serif' },
          p.n === 0 ? 'Start' : `#${p.n}`
        )
      );
    }

    const linePath = series
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${x(i).toFixed(2)} ${y(Number(p.cumulative) || 0).toFixed(2)}`)
      .join(' ');
    const baseY = y(0).toFixed(2);
    const areaPath = `${linePath} L ${x(n - 1).toFixed(2)} ${baseY} L ${x(0).toFixed(2)} ${baseY} Z`;
    svg.appendChild(svgNode('path', { d: areaPath, fill: 'url(#pnlArea)' }));
    svg.appendChild(
      svgNode('path', {
        d: linePath,
        fill: 'none',
        stroke: lineColor,
        'stroke-width': 2.4,
        'stroke-linejoin': 'round',
        'stroke-linecap': 'round',
      })
    );

    const showDots = n <= 80;
    series.forEach((p, i) => {
      if (!showDots && i !== n - 1) return;
      const cx = x(i).toFixed(2);
      const cy = y(Number(p.cumulative) || 0).toFixed(2);
      const g = svgNode('g');
      if (i === n - 1) g.appendChild(svgNode('circle', { cx, cy, r: 7, fill: lineColor, opacity: 0.22 }));
      g.appendChild(svgNode('circle', { cx, cy, r: i === 0 ? 2.6 : 3.6, fill: '#0d1628', stroke: lineColor, 'stroke-width': 2 }));
      const tip =
        p.n === 0
          ? `Start: 0 ${symbol}`
          : `Trade #${p.n}${p.pair ? ` (${p.pair})` : ''}: ${withPlus(p.pnlHuman)} ${symbol}, cumulative ${withPlus(p.cumulativeHuman)} ${symbol}`;
      g.appendChild(svgNode('title', null, tip));
      svg.appendChild(g);
    });

    wrap.appendChild(svg);
  }

  function renderBalances(v) {
    const connected = Boolean(v.wallet && v.wallet.connected);
    $('balances-empty').hidden = connected;
    $('balances-wrap').hidden = !connected;
    $('wrap-box').hidden = !connected;
    setText(
      'balances-sub',
      connected
        ? `Live Sepolia balances for ${shortAddress(v.wallet.account, 8, 6)}${v.blockNumber ? ` at block #${v.blockNumber}` : ''}.`
        : 'Connect MetaMask to load your Sepolia balances and faucet actions.'
    );
    const body = clear($('balances-body'));
    if (!connected) return;
    for (const b of v.balances || []) {
      const markClass = `token-mark${b.isNative ? ' native' : b.wrappedNative ? ' wrapped' : ''}`;
      const tag = b.isNative
        ? 'Native gas token'
        : b.wrappedNative
          ? 'Wrapped native \u00b7 wrap test ETH below'
          : b.mintable
            ? `Aave test token \u00b7 faucet ${b.faucetAmount} per mint`
            : 'Test token';
      const tokenCell = el(
        'td',
        null,
        el(
          'div',
          { class: 'token-cell' },
          el('div', { class: markClass, text: String(b.symbol).slice(0, 4) }),
          el('div', null, el('div', { class: 'token-name', text: b.name || b.symbol }), el('div', { class: 'token-tag', text: tag }))
        )
      );
      const balCell = el(
        'td',
        { class: 'num' },
        el('div', { class: 'cell-main', text: b.human === null ? '\u2014' : `${b.human} ${b.symbol}`, title: b.address || 'Native balance' }),
        b.human === null ? el('div', { class: 'cell-sub-line', text: 'balance unavailable' }) : null
      );
      const faucetCell = el('td', { class: 'num' });
      if (b.mintable) {
        const label = `Mint ${b.faucetAmount}`;
        const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-mini faucet-btn', text: label, dataset: { label, symbol: b.symbol } });
        btn.addEventListener('click', () => mintToken(b.symbol));
        faucetCell.appendChild(btn);
      } else if (b.isNative) {
        const faucets = v.network.faucets || [];
        if (faucets.length > 0) {
          const btn = el('button', {
            type: 'button',
            class: 'btn btn-ghost btn-mini',
            text: 'Open faucet',
            title: faucets.map((f) => f.name).join(', '),
          });
          btn.addEventListener('click', () => openUrl(faucets[0].url));
          faucetCell.appendChild(btn);
        } else {
          faucetCell.appendChild(el('span', { class: 'muted', text: '\u2014' }));
        }
      } else if (b.wrappedNative) {
        faucetCell.appendChild(el('span', { class: 'muted', text: 'Wrap below' }));
      } else {
        faucetCell.appendChild(el('span', { class: 'muted', text: '\u2014' }));
      }
      body.appendChild(el('tr', null, tokenCell, balCell, faucetCell));
    }
  }

  // -----------------------------------------------------------------------------------------------
  // Testnet actions (deploy / faucet / wrap)
  // -----------------------------------------------------------------------------------------------
  const CONTRACT_EMPTY_TEXT =
    'No contract deployed yet. The constructor receives the Aave PoolAddressesProvider; the deployer becomes the owner allowed to call executeArbitrage.';
  const CONTRACT_NOTE_TEXT =
    'Deploying sends one MetaMask transaction (contract creation) on Sepolia. You need a small amount of test ETH for gas. The deployment is verified on-chain (code, owner and Aave Pool) before it is saved.';

  function boolText(value) {
    if (value === true) return 'Yes';
    if (value === false) return 'No';
    return 'Unknown';
  }

  function renderContract(v) {
    const c = v.contract || {};
    const badge = $('contract-badge');
    if (c.deployed) {
      badge.textContent = 'Verified on-chain';
      badge.className = 'badge badge-green';
    } else if (c.address) {
      badge.textContent = 'Not verified';
      badge.className = 'badge badge-red';
    } else {
      badge.textContent = 'Not deployed';
      badge.className = 'badge badge-slate';
    }

    if (c.deployed) {
      setText('contract-sub', `Deployed at ${shortAddress(c.address, 8, 6)} \u00b7 owner and Aave Pool verified on Sepolia.`);
    } else if (c.address) {
      setText('contract-sub', `Saved address ${shortAddress(c.address, 8, 6)} could not be verified on-chain.`);
    } else {
      setText('contract-sub', 'Deployed on Sepolia and owned by your MetaMask account.');
    }

    const empty = $('contract-empty');
    empty.hidden = Boolean(c.address);
    empty.textContent = c.address ? c.error || CONTRACT_EMPTY_TEXT : CONTRACT_EMPTY_TEXT;

    const kv = clear($('contract-kv'));
    kv.hidden = !c.address;
    if (c.address) {
      const rows = [
        ['Contract address', shortAddress(c.address, 10, 8), c.address, true],
        ['Bytecode on-chain', c.deployed ? 'Found' : 'Not found', null, false],
        ['Owner', c.owner ? shortAddress(c.owner, 8, 6) : '\u2014', c.owner || null, Boolean(c.owner)],
        ['Owner is connected wallet', c.owner ? boolText(c.ownerMatches) : '\u2014', null, false],
        ['Aave Pool', c.pool ? shortAddress(c.pool, 8, 6) : '\u2014', c.pool || null, Boolean(c.pool)],
        ['Pool matches Sepolia config', c.pool ? boolText(c.poolMatches) : '\u2014', null, false],
        ['PoolAddressesProvider', c.addressesProvider ? shortAddress(c.addressesProvider, 8, 6) : '\u2014', c.addressesProvider || null, Boolean(c.addressesProvider)],
        ['Provider matches Sepolia config', c.addressesProvider ? boolText(c.providerMatches) : '\u2014', null, false],
      ];
      if (c.error) rows.push(['Note', c.error, null, false]);
      for (const [k, val, title, mono] of rows) {
        kv.appendChild(el('dt', { text: k }));
        const dd = el('dd', { class: mono ? 'mono' : '', text: val, title: title || null });
        kv.appendChild(dd);
      }
    }

    $('contract-explorer-btn').hidden = !c.explorerUrl;

    const note = $('contract-note');
    note.className = c.error ? 'fineprint neg' : 'fineprint';
    note.textContent = c.error ? `${c.error}` : CONTRACT_NOTE_TEXT;
  }

  async function deployContract() {
    if (state.busy.deploy) return;
    if (!isConnected()) {
      toast('Connect MetaMask first.', 'error');
      return;
    }
    if (!onSepolia()) {
      toast('MetaMask is not on Sepolia (chain 11155111). Click "Switch to Sepolia" first.', 'error');
      return;
    }
    const c = state.testnet && state.testnet.contract;
    if (c && c.address) {
      const ok = window.confirm(
        `A contract address is already saved (${c.address}).\n\nDeploying another FlashLoanArbitrage contract will replace it in this app (the old contract stays on-chain). Continue?`
      );
      if (!ok) return;
    }
    setBusy('deploy', true);
    toast('Confirm the contract deployment in MetaMask (or in the wallet bridge tab).', 'info');
    try {
      const res = await api.testnetDeploy();
      if (!res || res.ok === false) throw new Error((res && res.error) || 'Deployment failed.');
      if (res.pending) {
        toast(`Deployment submitted (${shortAddress(res.txHash)}). Waiting for confirmation\u2026`, 'info');
      } else if (res.status === 'success') {
        toast(`Contract deployed at ${shortAddress(res.contractAddress, 8, 6)} and verified on-chain.`, 'success');
      } else {
        toast(res.error || 'The deployment transaction did not succeed.', 'error');
      }
    } catch (err) {
      toast(err.message || String(err), 'error');
    } finally {
      setBusy('deploy', false);
      await loadTestnet({ quiet: true });
    }
  }

  async function mintToken(symbol) {
    if (state.busy.faucet) return;
    if (!isConnected()) {
      toast('Connect MetaMask first.', 'error');
      return;
    }
    if (!onSepolia()) {
      toast('MetaMask is not on Sepolia (chain 11155111). Click "Switch to Sepolia" first.', 'error');
      return;
    }
    setBusy('faucet', true);
    toast(`Confirm the ${symbol} faucet mint in MetaMask.`, 'info');
    try {
      const res = await api.testnetFaucet(symbol);
      if (!res || res.ok === false) throw new Error((res && res.error) || 'Faucet mint failed.');
      if (res.pending) toast(`${symbol} mint submitted (${shortAddress(res.txHash)}). Waiting for confirmation\u2026`, 'info');
      else if (res.status === 'success') toast(`Minted ${res.amountHuman} ${res.symbol} from the Aave testnet faucet.`, 'success');
      else toast(res.error || 'The faucet transaction reverted on-chain.', 'error');
    } catch (err) {
      toast(err.message || String(err), 'error');
    } finally {
      setBusy('faucet', false);
      await loadTestnet({ quiet: true });
    }
  }

  async function wrapEth() {
    if (state.busy.wrap) return;
    if (!isConnected()) {
      toast('Connect MetaMask first.', 'error');
      return;
    }
    if (!onSepolia()) {
      toast('MetaMask is not on Sepolia (chain 11155111). Click "Switch to Sepolia" first.', 'error');
      return;
    }
    const amount = $('wrap-amount').value.trim();
    if (amount === '' || !/^\d+(\.\d+)?$/.test(amount)) {
      toast('Enter the amount of test ETH to wrap (for example 0.05).', 'error');
      return;
    }
    const n = Number(amount);
    if (!(n > 0)) {
      toast('Wrap amount must be greater than 0.', 'error');
      return;
    }
    if (n > 1) {
      toast('Wrap amount is capped at 1 ETH per transaction.', 'error');
      return;
    }
    setBusy('wrap', true);
    toast(`Confirm wrapping ${amount} test ETH into WETH in MetaMask.`, 'info');
    try {
      const res = await api.testnetWrap(amount);
      if (!res || res.ok === false) throw new Error((res && res.error) || 'Wrap failed.');
      if (res.pending) toast(`Wrap submitted (${shortAddress(res.txHash)}). Waiting for confirmation\u2026`, 'info');
      else if (res.status === 'success') {
        toast(`Wrapped ${res.amountHuman} test ETH into ${res.symbol}.`, 'success');
        $('wrap-amount').value = '';
      } else toast(res.error || 'The wrap transaction reverted on-chain.', 'error');
    } catch (err) {
      toast(err.message || String(err), 'error');
    } finally {
      setBusy('wrap', false);
      await loadTestnet({ quiet: true });
    }
  }

  // -----------------------------------------------------------------------------------------------
  // Arbitrage ticket (preview + MetaMask execution)
  // -----------------------------------------------------------------------------------------------
  function pairTokens(pairSpec) {
    return String(pairSpec || '')
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 2);
  }

  function fillArbAssets(preserveAsset = true) {
    const pairSel = $('arb-pair');
    const pair = pairSel.value;
    const tokens = pairTokens(pair);
    const aSel = $('arb-asset');
    const want = preserveAsset ? state.arb.asset : '';
    clear(aSel);
    aSel.appendChild(el('option', { value: '', text: 'Both directions (auto)' }));
    for (const t of tokens) aSel.appendChild(el('option', { value: t, text: t }));
    aSel.value = want && tokens.includes(want) ? want : '';
    state.arb.asset = aSel.value;
    pairSel.dataset.assetFor = pair;
  }

  function arbInputKey() {
    return JSON.stringify([
      $('arb-pair').value,
      $('arb-asset').value || '',
      $('arb-amount').value.trim(),
      $('arb-max').value.trim(),
      $('arb-min-profit').value.trim(),
    ]);
  }

  function readArbForm() {
    const pair = $('arb-pair').value;
    if (!pair) {
      toast('Pick a pair first.', 'error');
      return null;
    }
    const fields = [
      ['Borrow amount', $('arb-amount').value.trim()],
      ['Max borrow', $('arb-max').value.trim()],
    ];
    for (const [label, val] of fields) {
      if (val !== '' && !/^\d+(\.\d+)?$/.test(val)) {
        toast(`${label} must be a non-negative number (or left empty).`, 'error');
        return null;
      }
    }
    const minProfitHuman = $('arb-min-profit').value.trim();
    if (minProfitHuman === '') {
      toast('Enter a minimum profit greater than 0 (in the borrowed token).', 'error');
      return null;
    }
    if (!/^\d+(\.\d+)?$/.test(minProfitHuman) || !/[1-9]/.test(minProfitHuman)) {
      toast('Min profit must be a positive number in the borrowed token.', 'error');
      return null;
    }
    return {
      pair,
      assetSymbol: $('arb-asset').value || undefined,
      amountHuman: fields[0][1] === '' ? undefined : fields[0][1],
      maxAmountHuman: fields[1][1] === '' ? undefined : fields[1][1],
      minProfitHuman,
    };
  }

  function renderArb(v) {
    const pairs = (v.network && v.network.pairs) || [];
    const pairSel = $('arb-pair');
    const sig = pairs.join(',');
    if (pairSel.dataset.sig !== sig) {
      clear(pairSel);
      for (const p of pairs) pairSel.appendChild(el('option', { value: p, text: p }));
      pairSel.dataset.sig = sig;
      if (!pairs.includes(state.arb.pair)) state.arb.pair = pairs[0] || '';
      pairSel.value = state.arb.pair;
      fillArbAssets(true);
    } else {
      if (!pairs.includes(state.arb.pair)) state.arb.pair = pairs.includes(pairSel.value) ? pairSel.value : pairs[0] || '';
      pairSel.value = state.arb.pair;
      if (pairSel.dataset.assetFor !== pairSel.value) fillArbAssets(true);
      else $('arb-asset').value = state.arb.asset;
      // If a saved asset is not part of this pair any more, fall back to auto.
      const tokens = pairTokens(pairSel.value);
      if ($('arb-asset').value && !tokens.includes($('arb-asset').value)) {
        $('arb-asset').value = '';
        state.arb.asset = '';
      }
    }

    const c = v.contract || {};
    const badge = $('arb-prereq');
    if (!isConnected()) {
      badge.textContent = 'Connect wallet & deploy';
      badge.className = 'badge badge-slate';
    } else if (!onSepolia()) {
      badge.textContent = 'Switch MetaMask to Sepolia';
      badge.className = 'badge badge-amber';
    } else if (!c.address) {
      badge.textContent = 'Deploy contract first';
      badge.className = 'badge badge-amber';
    } else if (!c.deployed) {
      badge.textContent = 'Contract not verified';
      badge.className = 'badge badge-red';
    } else if (c.ownerMatches === false) {
      badge.textContent = 'Contract owner is another account';
      badge.className = 'badge badge-red';
    } else if (state.arb.preview && state.arb.preview.reason === 'route' && state.arb.previewKey !== arbInputKey()) {
      badge.textContent = 'Inputs changed \u2014 preview again';
      badge.className = 'badge badge-amber';
    } else {
      badge.textContent = 'Ready to preview / execute';
      badge.className = 'badge badge-green';
    }

    renderArbPreview();
    renderArbExec();
    refreshButtons();
  }

  async function previewArb() {
    if (state.busy.preview) return;
    const inp = readArbForm();
    if (!inp) return;
    const key = arbInputKey();
    const reqId = ++state.req.preview;
    setBusy('preview', true);
    try {
      const res = await api.testnetPreview(inp);
      if (reqId !== state.req.preview) return;
      if (!res || res.ok === false) throw new Error((res && res.error) || 'Preview failed.');
      state.arb.preview = res;
      state.arb.previewKey = key;
      if (state.testnet) renderArb(state.testnet);
      else renderArbPreview();
      if (res.reason === 'no-opportunity') {
        toast(`Preview (${res.pair}): no profitable route right now.`, 'info');
      } else if (res.contractSimulation && res.simulatedProfitRaw && isPositiveRaw(res.simulatedProfitRaw)) {
        toast(`eth_call simulated profit: ${withPlus(res.simulatedProfitHuman)} ${res.flashAsset}. Nothing has been sent yet.`, 'success');
      } else if (res.simulationError) {
        toast(`On-chain simulation reverted: ${res.simulationError}`, 'error');
      } else if (res.profitableAfterGas) {
        toast('Route found, but the contract was not simulated on-chain \u2014 deploy the contract to enable execution.', 'info');
      } else if (!res.gasNetted && res.profitableBeforeGas) {
        toast(
          `Route found with profit before gas (${withPlus(res.expectedNetProfitHuman)} ${res.flashAsset}); gas is paid separately in ${res.nativeSymbol}. Deploy the contract to enable execution.`,
          'info'
        );
      } else {
        toast(`Preview (${res.pair}): route found but it does not clear costs.`, 'info');
      }
    } catch (err) {
      if (reqId !== state.req.preview) return;
      state.arb.preview = { ok: false, error: err.message || String(err) };
      state.arb.previewKey = null;
      renderArbPreview();
      if (state.testnet) renderArb(state.testnet);
      toast(state.arb.preview.error, 'error');
    } finally {
      if (reqId === state.req.preview) {
        setBusy('preview', false);
        refreshButtons();
      }
    }
  }

  async function executeArb() {
    if (state.busy.exec) return;
    if (!canExecuteNow()) {
      toast('Run a preview with the current inputs that simulates successfully before executing.', 'error');
      return;
    }
    const inp = readArbForm();
    if (!inp) return;
    const p = state.arb.preview;
    const ok = window.confirm(
      [
        'Send this flash-loan arbitrage transaction on Sepolia testnet?',
        '',
        `Pair: ${p.pair}`,
        `Borrow: ${p.amountHuman} ${p.flashAsset}`,
        `Route: ${p.route.firstDex} \u2192 ${p.route.secondDex}`,
        `eth_call simulated profit: ${withPlus(p.simulatedProfitHuman)} ${p.flashAsset}`,
        `Expected net profit before gas: ${withPlus(p.expectedNetProfitHuman)} ${p.flashAsset}`,
        `Min-profit guard: ${p.minProfitHuman} ${p.flashAsset}`,
        `Gas estimate: ${p.gasCostNativeHuman} ${p.nativeSymbol}`,
        '',
        'Sepolia transactions are real on-chain transactions, but test tokens have no real value. You will confirm this transaction in MetaMask.',
      ].join('\n')
    );
    if (!ok) return;

    const reqId = ++state.req.exec;
    state.arb.exec = { state: 'sending', pair: inp.pair, asset: p.flashAsset };
    setBusy('exec', true);
    renderArbExec();
    renderArb(state.testnet);
    try {
      const res = await api.testnetExecute(inp);
      if (reqId !== state.req.exec) return;
      if (!res || res.ok === false) {
        state.arb.exec = { ok: false, error: (res && res.error) || 'The transaction was not sent.' };
      } else if (res.reason === 'no-opportunity') {
        state.arb.exec = {
          ok: true,
          reason: 'no-opportunity',
          message: res.message || 'No trade size is profitable after the flash premium and DEX fees.',
        };
      } else {
        state.arb.exec = res;
      }
      // The previous preview is stale now; require a fresh preview before another execution.
      state.arb.preview = null;
      state.arb.previewKey = null;
      renderArbPreview();
      renderArbExec();
      const ex = state.arb.exec;
      if (ex.ok === false) toast(ex.error, 'error');
      else if (ex.reason === 'no-opportunity') toast(`No profitable route right now: ${ex.message}`, 'info');
      else if (ex.pending) toast(`Transaction submitted (${shortAddress(ex.txHash)}). Waiting for confirmation\u2026`, 'info');
      else if (ex.status === 'success') toast(`Arbitrage confirmed on-chain: realised ${withPlus(ex.profitHuman)} ${ex.asset}.`, 'success');
      else toast(ex.error || 'Transaction reverted on-chain; only gas was spent.', 'error');
    } catch (err) {
      if (reqId !== state.req.exec) return;
      state.arb.exec = { ok: false, error: err.message || String(err) };
      state.arb.preview = null;
      state.arb.previewKey = null;
      renderArbPreview();
      renderArbExec();
      toast(state.arb.exec.error, 'error');
    } finally {
      if (reqId === state.req.exec) {
        setBusy('exec', false);
        await loadTestnet({ quiet: true });
      }
    }
  }

  function txLinkButton(label, url) {
    const btn = el('button', { type: 'button', class: 'tx-link-btn', text: label, title: url });
    btn.addEventListener('click', () => openUrl(url));
    return btn;
  }

  function renderArbPreview() {
    const box = $('arb-result');
    const empty = $('arb-empty');
    const res = state.arb.preview;
    if (!res) {
      box.hidden = true;
      clear(box);
      empty.hidden = Boolean(state.arb.exec);
      return;
    }
    empty.hidden = true;
    box.hidden = false;
    const footnote =
      'Preview only \u2014 nothing has been signed or broadcast. Press "Execute via MetaMask" to send the transaction; it must be re-previewed whenever the inputs change.';
    renderRouteResult(box, res, { kind: 'preview', footnote });
  }

  function renderArbExec() {
    const box = $('arb-exec');
    clear(box);
    const ex = state.arb.exec;
    if (!ex) {
      box.hidden = true;
      return;
    }
    box.hidden = false;

    const explorerUrl =
      ex.explorerUrl ||
      (ex.txHash && state.testnet && state.testnet.network && state.testnet.network.explorerTx
        ? `${state.testnet.network.explorerTx}${ex.txHash}`
        : null);
    const link = explorerUrl ? txLinkButton(`View ${shortAddress(ex.txHash, 8, 6)} on explorer`, explorerUrl) : null;

    let tone = 'amber';
    let title = '';
    let text = '';
    const facts = [];

    if (ex.state === 'sending') {
      tone = 'amber';
      title = 'Confirm in MetaMask';
      text = `Approve the ${ex.pair || ''} arbitrage transaction in MetaMask (or in the wallet bridge tab). Waiting for the transaction to be signed, broadcast and mined\u2026`;
    } else if (ex.ok === false) {
      tone = 'red';
      title = 'Transaction not sent';
      text = ex.error || 'Nothing was sent.';
    } else if (ex.reason === 'no-opportunity') {
      tone = 'amber';
      title = 'No profitable route right now';
      text = ex.message || 'No trade size is profitable after the flash premium and DEX fees. Nothing was sent.';
    } else if (ex.pending) {
      tone = 'amber';
      title = 'Transaction submitted \u2014 waiting for confirmation';
      text = `Transaction ${shortAddress(ex.txHash, 10, 8)} was broadcast on Sepolia. The history and P&L below update when the receipt is mined.`;
    } else if (ex.status === 'success') {
      tone = 'green';
      title = 'Arbitrage confirmed on-chain';
      text = `Realised profit ${withPlus(ex.profitHuman)} ${ex.asset} from the ArbExecuted event${
        ex.feeHuman ? ` \u00b7 gas ${ex.feeHuman} ${ex.nativeSymbol}` : ''
      }. The contract forwarded the profit to the owner wallet in ${ex.asset} after repaying the flash loan + premium; any pre-existing contract balance stays in the contract and only the owner can recover it with sweep.`;
      facts.push(el('span', { class: 'chip chip-green', text: `Realised ${withPlus(ex.profitHuman)} ${ex.asset}` }));
      if (ex.expectedNetProfitHuman) facts.push(el('span', { class: 'chip', text: `Expected before gas ${withPlus(ex.expectedNetProfitHuman)} ${ex.asset}` }));
      if (ex.blockNumber) facts.push(el('span', { class: 'chip', text: `Block #${ex.blockNumber}` }));
    } else {
      tone = 'red';
      title = 'Transaction reverted on-chain';
      text = `The transaction was mined but reverted${ex.feeHuman ? `; only gas was spent (${ex.feeHuman} ${ex.nativeSymbol})` : ''}. No profit was realised.`;
    }

    const card = el(
      'div',
      { class: `exec-card ${tone}` },
      el(
        'div',
        { class: 'exec-head' },
        el('div', null, el('div', { class: 'exec-title', text: title }), el('div', { class: 'exec-text', text }))
      ),
      facts.length > 0 || link ? el('div', { class: 'exec-facts' }, ...facts, link || null) : null
    );
    box.appendChild(card);
  }

  // -----------------------------------------------------------------------------------------------
  // On-chain activity history
  // -----------------------------------------------------------------------------------------------
  const STATUS_BADGE = { success: 'badge-green', reverted: 'badge-red', pending: 'badge-amber', failed: 'badge-slate' };

  function historyRow(h, nativeSymbol) {
    const tr = el('tr');
    tr.appendChild(
      el(
        'td',
        null,
        el('div', { class: 'cell-main nowrap', text: fmtDateTime(h.at) }),
        el('div', { class: 'cell-sub-line nowrap', text: fmtTime(h.at) })
      )
    );
    tr.appendChild(el('td', { text: h.typeLabel || h.type || '\u2014' }));
    tr.appendChild(
      el(
        'td',
        null,
        el('div', { class: 'cell-main', text: h.title || h.typeLabel || '\u2014' }),
        h.subtitle ? el('div', { class: 'cell-sub-line', text: h.subtitle }) : null
      )
    );
    const badgeClass = h.type === 'deploy' && h.status === 'failed' && h.txHash ? 'badge-red' : STATUS_BADGE[h.status] || 'badge-slate';
    tr.appendChild(el('td', null, el('span', { class: `badge ${badgeClass}`, text: h.statusLabel || h.status })));

    // Realised P&L (only from ArbExecuted events of confirmed executions)
    if (h.profitHuman !== null && h.profitHuman !== undefined) {
      const n = toNum(h.profitHuman);
      const cls = n > 0 ? 'pos' : n < 0 ? 'neg' : '';
      tr.appendChild(el('td', { class: 'num' }, el('span', { class: cls, text: `${withPlus(h.profitHuman)} ${h.profitSymbol || ''}`.trim() })));
    } else {
      tr.appendChild(el('td', { class: 'num muted', text: '\u2014' }));
    }

    // Gas fee
    if (h.feeHuman !== null && h.feeHuman !== undefined) {
      tr.appendChild(el('td', { class: 'num', text: `${h.feeHuman} ${nativeSymbol}` }));
    } else {
      tr.appendChild(el('td', { class: 'num muted', text: h.status === 'pending' ? 'pending' : '\u2014' }));
    }

    // Transaction link
    const txCell = el('td');
    if (h.explorerUrl) txCell.appendChild(txLinkButton(`Tx ${shortAddress(h.txHash, 6, 4)}`, h.explorerUrl));
    else if (h.txHash) txCell.appendChild(el('span', { class: 'mono muted', text: shortAddress(h.txHash, 8, 6), title: h.txHash }));
    else txCell.appendChild(el('span', { class: 'muted', text: '\u2014' }));
    tr.appendChild(txCell);
    return tr;
  }

  function renderHistory(v) {
    const hist = v.history || [];
    $('history-wrap').hidden = hist.length === 0;
    $('history-empty').hidden = hist.length > 0;
    setText(
      'history-sub',
      hist.length > 0
        ? `Every transaction this app asked MetaMask to sign on Sepolia (${hist.length}), newest first, with its receipt.`
        : 'Every transaction this app asked MetaMask to sign on Sepolia, with its receipt.'
    );
    const body = clear($('history-body'));
    for (const h of hist) body.appendChild(historyRow(h, v.network.nativeSymbol));

    const stats = clear($('history-stats'));
    if (hist.length > 0) {
      const isVerificationFailure = (h) => h.type === 'deploy' && h.status === 'failed' && Boolean(h.txHash);
      const confirmed = hist.filter((h) => h.status === 'success' || h.status === 'reverted').length;
      const pending = hist.filter((h) => h.status === 'pending').length;
      const unverified = hist.filter(isVerificationFailure).length;
      const notSent = hist.filter((h) => h.status === 'failed' && !isVerificationFailure(h)).length;
      stats.appendChild(el('span', { class: 'chip', text: `${hist.length} transaction${hist.length === 1 ? '' : 's'}` }));
      stats.appendChild(el('span', { class: 'chip chip-green', text: `${confirmed} confirmed` }));
      if (pending > 0) stats.appendChild(el('span', { class: 'chip', text: `${pending} pending` }));
      if (unverified > 0) stats.appendChild(el('span', { class: 'chip chip-red', text: `${unverified} verification failed` }));
      if (notSent > 0) stats.appendChild(el('span', { class: 'chip chip-red', text: `${notSent} not sent` }));
    }
  }

  function renderTestnet() {
    const v = state.testnet;
    if (!v) return;
    renderTestnetBanner(v);
    renderOnboarding(v);
    renderFunding(v);
    renderPnl(v);
    renderChartCard(v);
    renderBalances(v);
    renderContract(v);
    renderArb(v);
    renderHistory(v);
    refreshButtons();
  }

  // -----------------------------------------------------------------------------------------------
  // Shared route-result renderer (testnet preview + read-only dry run)
  // -----------------------------------------------------------------------------------------------
  function dryBanner(tone, icon, title, text) {
    return el(
      'div',
      { class: `dry-banner ${tone}` },
      el('div', { class: 'dry-banner-icon', text: icon }),
      el('div', null, el('div', { class: 'dry-banner-title', text: title }), el('div', { class: 'dry-banner-text', text: text }))
    );
  }

  function dryItem(label, value, { note = null, tone = '', big = false, wide = false, mono = false } = {}) {
    return el(
      'div',
      { class: `dry-item${wide ? ' wide' : ''}` },
      el('div', { class: 'dry-item-label', text: label }),
      el('div', { class: `dry-item-value${big ? ' big' : ''} ${tone} ${mono ? 'mono' : ''}`.trim(), text: value }),
      note ? el('div', { class: 'dry-item-note', text: note }) : null
    );
  }

  function renderRouteResult(box, res, { kind = 'dry', footnote = '' } = {}) {
    const noun = kind === 'preview' ? 'Preview' : 'Dry run';
    clear(box);
    if (res.ok === false) {
      box.appendChild(dryBanner('red', '!', `${noun} failed`, res.error || 'Unknown error'));
      return;
    }

    if (res.reason === 'no-opportunity') {
      const dirs = Array.isArray(res.directionsChecked) && res.directionsChecked.length > 0 ? res.directionsChecked.join(' or ') : 'both directions';
      box.appendChild(
        dryBanner(
          'amber',
          '\u2013',
          'No profitable route right now',
          `Checked borrowing ${dirs} on ${res.pair}: ${res.message || 'no trade size is profitable after the flash premium and DEX fees'}.`
        )
      );
      append(box, [
        el(
          'div',
          { class: 'dry-grid' },
          dryItem('Network', res.network.label),
          dryItem('Pair', res.pair),
          dryItem('Directions checked', (res.directionsChecked || []).join(' / ') || '\u2014')
        ),
        el('div', { class: 'dry-footnote', text: footnote }),
      ]);
      return;
    }

    const rawNet = String(res.expectedNetProfitRaw);
    const beforePositive = !rawNet.startsWith('-') && !/^0+$/.test(rawNet);

    let tone;
    let icon;
    let title;
    let text;
    if (res.simulationError) {
      tone = 'red';
      icon = '\u2715';
      title = 'On-chain simulation reverted';
      text = `eth_call against the contract reverted (${res.simulationError}). The local AMM estimate is shown below; do not execute.`;
    } else if (res.gasNetted) {
      const ok = Boolean(res.netAfterGasPositive);
      tone = ok ? 'green' : 'red';
      icon = ok ? '\u2713' : '\u2715';
      title = ok ? 'Best route is profitable after gas' : 'Best route does not cover gas';
      text = `Expected net after gas: ${res.netAfterGasHuman} ${res.flashAsset} (before gas: ${res.expectedNetProfitHuman} ${res.flashAsset}; gas ${res.gasCostNativeHuman} ${res.nativeSymbol}).`;
      if (res.contractSimulation) text += ` eth_call simulated profit: ${res.simulatedProfitHuman} ${res.flashAsset}.`;
    } else if (beforePositive) {
      tone = 'amber';
      icon = '?';
      title = 'Route found \u2014 profit before gas (gas paid separately)';
      text = `Expected net profit before gas: ${res.expectedNetProfitHuman} ${res.flashAsset}.${
        res.contractSimulation ? ` eth_call simulated profit: ${res.simulatedProfitHuman} ${res.flashAsset}.` : ''
      } Gas is paid separately in ${res.nativeSymbol}, so whether this clears costs depends on the ${res.nativeSymbol} price.`;
    } else {
      tone = 'red';
      icon = '\u2715';
      title = 'Best route loses money before gas';
      text = `Expected net profit before gas: ${res.expectedNetProfitHuman} ${res.flashAsset}. Not executable at any size right now.`;
    }

    const roi = Number(res.roiPct);
    const roiText = `${roi >= 0 ? '+' : ''}${Number.isFinite(roi) ? roi.toFixed(4) : '0'}%`;

    const grid = el(
      'div',
      { class: 'dry-grid' },
      dryItem('Route', `${res.route.firstDex} \u2192 ${res.route.secondDex}`, {
        wide: true,
        note: `Borrow ${res.flashAsset} \u2192 swap to ${res.otherAsset} \u2192 swap back to ${res.flashAsset}`,
      }),
      dryItem('Borrow amount', `${res.amountHuman} ${res.flashAsset}`, { big: true, note: `ROI on loan ${roiText} before gas` }),
      dryItem('Expected net profit (before gas)', `${withPlus(res.expectedNetProfitHuman)} ${res.flashAsset}`, {
        big: true,
        tone: beforePositive ? 'pos' : 'neg',
        note: `after repaying loan + flash premium (${Number(res.premiumBps) / 100}%)`,
      }),
      res.gasNetted
        ? dryItem('Net after gas', `${withPlus(res.netAfterGasHuman)} ${res.flashAsset}`, {
            big: true,
            tone: res.netAfterGasPositive ? 'pos' : 'neg',
            note: `gas ${res.gasCostNativeHuman} ${res.nativeSymbol}`,
          })
        : dryItem('Net after gas', '\u2014', {
            note: `not netted: gas is paid separately in ${res.nativeSymbol}, the borrowed asset is ${res.flashAsset}`,
          }),
      dryItem('Flash premium', `${withPlus(res.premiumHuman)} ${res.flashAsset}`, {
        note: `${(Number(res.premiumBps) / 100).toFixed(2)}% of the loan`,
      }),
      dryItem('Gas estimate', `${res.gasCostNativeHuman} ${res.nativeSymbol}`, {
        note: 'at the current gas price; execution may use more or less',
      }),
      dryItem('Swap leg 1 output', `${res.out1Human} ${res.otherAsset}`, { note: `swapping on ${res.route.firstDex}` }),
      dryItem('Swap leg 2 output', `${res.out2Human} ${res.flashAsset}`, { note: `swapping on ${res.route.secondDex}` }),
      dryItem('Contract min-profit guard', `${res.minProfitHuman} ${res.flashAsset}`, {
        note: 'on-chain revert floor when executing via the contract',
      }),
      dryItem('Network / block', `${res.network.label} \u00b7 #${res.blockNumber ?? 'latest'}`, { note: `pair ${res.pair}` }),
      dryItem('Contract', res.contractAddress || 'Not configured', {
        wide: true,
        mono: Boolean(res.contractAddress),
        note: res.contractSimulation
          ? `eth_call simulation succeeded: simulated profit ${res.simulatedProfitHuman} ${res.flashAsset}.`
          : res.simulationError
            ? `eth_call simulation failed: ${res.simulationError}`
            : res.contractAddress
              ? 'Contract is configured but was not simulated.'
              : 'No contract configured for this chain \u2014 local AMM estimate only.',
      })
    );

    box.appendChild(dryBanner(tone, icon, title, text));
    box.appendChild(grid);
    if (res.note) box.appendChild(el('div', { class: 'dry-footnote', text: res.note }));
    if (footnote && footnote !== res.note) box.appendChild(el('div', { class: 'dry-footnote', text: footnote }));
  }

  // -----------------------------------------------------------------------------------------------
  // LIVE SCAN MODE (read-only scan + dry run on non-testnet networks)
  // -----------------------------------------------------------------------------------------------
  function fillSelect(select, values, autoLabel) {
    clear(select);
    if (autoLabel) select.appendChild(el('option', { value: '', text: autoLabel }));
    for (const v of values) select.appendChild(el('option', { value: v, text: v }));
  }

  /** Borrow-asset filter only lists tokens that belong to the currently selected pairs. */
  function fillScanAssets() {
    const net = currentNetwork();
    if (!net) return;
    const sel = $('scan-asset');
    const prev = sel.value;
    const allowed = new Set();
    for (const pair of net.pairs) {
      if (!state.selectedPairs.has(pair)) continue;
      for (const t of pairTokens(pair)) allowed.add(t);
    }
    const tokens = net.tokens.filter((t) => allowed.has(t));
    clear(sel);
    sel.appendChild(el('option', { value: '', text: 'Both directions (auto)' }));
    for (const t of tokens) sel.appendChild(el('option', { value: t, text: t }));
    sel.value = tokens.includes(prev) ? prev : '';
  }

  function buildScanPairs() {
    const net = currentNetwork();
    const wrap = clear($('scan-pairs'));
    state.selectedPairs = new Set();
    if (!net) return;
    if (net.pairs.length > 0) state.selectedPairs.add(net.pairs[0]);
    for (const pair of net.pairs) {
      const cb = el('input', { type: 'checkbox', checked: state.selectedPairs.has(pair), 'aria-label': `Scan ${pair}` });
      cb.addEventListener('change', () => {
        if (cb.checked) state.selectedPairs.add(pair);
        else state.selectedPairs.delete(pair);
        fillScanAssets();
      });
      wrap.appendChild(el('label', { class: 'pair-chip' }, cb, el('span', { text: pair })));
    }
  }

  function setAllPairs(checked) {
    const net = currentNetwork();
    if (!net) return;
    for (const cb of $('scan-pairs').querySelectorAll('input[type="checkbox"]')) cb.checked = checked;
    state.selectedPairs = new Set(checked ? net.pairs : []);
    fillScanAssets();
  }

  /** Dry-run borrow asset: only the two tokens of the selected pair, plus "both directions (auto)". */
  function fillDryAssets() {
    const pair = $('dry-pair').value;
    const tokens = pairTokens(pair);
    const sel = $('dry-asset');
    const prev = sel.value;
    clear(sel);
    sel.appendChild(el('option', { value: '', text: 'Both directions (auto)' }));
    for (const t of tokens) sel.appendChild(el('option', { value: t, text: t }));
    sel.value = tokens.includes(prev) ? prev : '';
  }

  function resetScanControls() {
    const net = currentNetwork();
    if (!net) return;
    buildScanPairs();
    fillScanAssets();
    fillSelect($('dry-pair'), net.pairs, null);
    fillDryAssets();
    $('scan-max').value = '';
    $('scan-min-liquidity-control').value = '';
    $('dry-amount').value = '';
    $('dry-max').value = '';
  }

  async function runScan() {
    if (state.busy.scan) return;
    const net = currentNetwork();
    if (!net) return;
    const pairs = net.pairs.filter((p) => state.selectedPairs.has(p));
    if (pairs.length === 0) {
      toast('Select at least one pair to scan.', 'error');
      return;
    }
    const maxRaw = $('scan-max').value.trim();
    const minLiquidityRaw = $('scan-min-liquidity-control').value.trim();
    if (maxRaw !== '' && !/^\d+(\.\d+)?$/.test(maxRaw)) {
      toast('Max borrow must be a non-negative number (or left empty).', 'error');
      return;
    }
    if (minLiquidityRaw !== '' && !/^\d+(\.\d+)?$/.test(minLiquidityRaw)) {
      toast('Minimum pool TVL must be a non-negative USD amount (or left empty).', 'error');
      return;
    }
    const timeoutSec = Number($('scan-timeout').value || 120);
    if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 600) {
      toast('Pair timeout must be from 1 to 600 seconds.', 'error');
      return;
    }
    const reqId = ++state.req.scan;
    const scanId = `${Date.now()}-${reqId}`;
    state.scanId = scanId;
    state.scanError = null;
    renderScan();
    setBusy('scan', true);
    const progress = $('scan-progress');
    const startedAt = Date.now();
    progress.hidden = false;
    $('scan-cancel-btn').hidden = false;
    const stopProgress = api.onScanProgress((event) => {
      if (event.scanId === scanId) progress.textContent = `Completed ${event.done} of ${event.total} pairs · ${event.pair} · ${Math.floor((Date.now() - startedAt) / 1000)}s elapsed.`;
    });
    const updateProgress = () => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      progress.textContent = `Scanning ${net.label} \u00b7 completed pairs will appear independently \u00b7 ${elapsed}s elapsed.`;
    };
    updateProgress();
    const progressTimer = setInterval(updateProgress, 1000);
    try {
      const res = await api.realScan({
        networkName: state.networkId,
        pairs,
        assetSymbol: $('scan-asset').value || undefined,
        maxAmountHuman: maxRaw === '' ? undefined : maxRaw,
        minLiquidityUsd: minLiquidityRaw === '' ? undefined : minLiquidityRaw,
        scanTimeoutMs: timeoutSec * 1000,
        scanId,
      });
      if (reqId !== state.req.scan) return;
      if (!res || res.ok === false) throw new Error((res && res.error) || 'Scan failed');
      state.scan = res;
      state.scanError = null;
      if (state.mode === 'routes3d') renderRoutes3D();
      rememberScan(res);
      renderScan();
      const s = res.summary;
      toast(
        s.incomplete
          ? `Scan incomplete: ${s.failed || 0} pair(s) failed; completed results are shown separately.`
          : `Scan complete at block ${res.block}: ${s.profitable} profitable after gas, ${s.profitBeforeGas ?? 0} profit before gas (gas paid separately), ${s.withPlan} with a plan, out of ${s.pairs} pair${s.pairs === 1 ? '' : 's'}.`,
        s.incomplete ? 'error' : s.profitable > 0 ? 'success' : 'info'
      );
    } catch (err) {
      if (reqId === state.req.scan) {
        state.scanError = err.message || String(err);
        renderScan();
        toast(state.scanError, 'error');
      }
    } finally {
      stopProgress();
      clearInterval(progressTimer);
      $('scan-cancel-btn').hidden = true;
      if (reqId === state.req.scan) {
        progress.hidden = true;
        setBusy('scan', false);
      }
    }
  }

  async function cancelScan() {
    if (state.scanId) await api.cancelScan(state.scanId);
  }

  function metaPill(label, value) {
    return el('span', { class: 'meta-pill' }, `${label}: `, el('b', { text: value }));
  }

  function rememberScan(scan) {
    const entry = {
      scannedAt: scan.scannedAt,
      network: scan.network && scan.network.label || state.networkId,
      block: scan.block,
      pairs: Number(scan.summary && scan.summary.pairs) || 0,
      pools: Array.isArray(scan.results) ? scan.results.reduce((n, r) => n + (Array.isArray(r.pools) ? r.pools.length : 0), 0) : 0,
      opportunities: Number(scan.summary && scan.summary.profitable) || 0,
      withPlan: Number(scan.summary && scan.summary.withPlan) || 0,
      durationMs: Number(scan.durationMs) || 0,
    };
    state.scanHistory = [entry, ...state.scanHistory].slice(0, 20);
    store.set('scan-history', JSON.stringify(state.scanHistory));
  }

  function renderScanOverview(scan) {
    const set = (id, value) => setText(id, value);
    if (!scan) {
      ['scan-kpi-markets', 'scan-kpi-pools', 'scan-kpi-opportunities', 'scan-kpi-duration', 'scan-kpi-rss', 'scan-kpi-heap'].forEach((id) => set(id, '\u2014'));
      set('scan-kpi-block', 'Waiting for first scan');
      set('scan-kpi-errors', 'Pool read errors: \u2014');
      set('scan-kpi-plans', 'Candidates with a plan: \u2014');
      set('scan-kpi-cpu', 'Main process CPU: \u2014');
      set('scan-overview-state', 'No snapshot');
      clear($('scan-gap-list')).appendChild(el('div', { class: 'empty', text: 'Run a scan to compare pool prices.' }));
      renderScanHistory();
      return;
    }
    const results = Array.isArray(scan.results) ? scan.results : [];
    const poolCount = results.reduce((n, r) => n + (Array.isArray(r.pools) ? r.pools.length : 0), 0);
    const errorCount = results.reduce((n, r) => n + (Array.isArray(r.errors) ? r.errors.length : 0), 0);
    const perf = scan.performance || {};
    set('scan-kpi-markets', String(scan.summary && scan.summary.pairs || results.length));
    set('scan-kpi-block', `${scan.network && scan.network.label || state.networkId} \u00b7 block #${scan.block}`);
    set('scan-kpi-pools', String(poolCount));
    set('scan-kpi-errors', `Pool read errors: ${errorCount}`);
    set('scan-kpi-opportunities', String(scan.summary && scan.summary.profitable || 0));
    set('scan-kpi-plans', `Candidates with a plan: ${scan.summary && scan.summary.withPlan || 0}`);
    set('scan-kpi-duration', `${Number(scan.durationMs || 0).toFixed(0)} ms`);
    set('scan-kpi-cpu', `Main process CPU: ${Number(perf.processCpuMs || 0).toFixed(1)} ms`);
    set('scan-kpi-rss', Number.isFinite(Number(perf.rssMb)) ? `${Number(perf.rssMb).toFixed(1)} MB` : '\u2014');
    set('scan-kpi-heap', Number.isFinite(Number(perf.heapDeltaMb)) ? `${Number(perf.heapDeltaMb) >= 0 ? '+' : ''}${Number(perf.heapDeltaMb).toFixed(1)} MB` : '\u2014');
    set('scan-overview-state', errorCount ? `${errorCount} read error${errorCount === 1 ? '' : 's'}` : 'Snapshot complete');
    const list = clear($('scan-gap-list'));
    const ranked = results.map((r) => ({ row: r, gap: Math.abs(Number(r.priceGapPct) || 0) })).sort((a, b) => b.gap - a.gap).slice(0, 6);
    if (!ranked.length) list.appendChild(el('div', { class: 'empty', text: 'No market rows were returned for this snapshot.' }));
    const maxGap = Math.max(0.01, ...ranked.map((x) => x.gap));
    for (const { row, gap } of ranked) {
      const barPct = Math.max(5, Math.min(100, Math.round(gap / maxGap * 10) * 10));
      const bar = el('span', { class: `scan-gap-bar-fill gap-width-${barPct}` });
      list.appendChild(el('div', { class: 'scan-gap-item' },
        el('div', { class: 'scan-gap-label' }, el('strong', { text: row.pair }), el('span', { text: `${gap.toFixed(3)}%` })),
        el('div', { class: 'scan-gap-track', 'aria-hidden': 'true' }, bar),
        el('div', { class: 'scan-gap-note', text: `${(row.pools || []).length} pools \u00b7 ${row.statusLabel || 'evaluated'}` })
      ));
    }
    renderScanHistory();
  }

  function renderScanHistory() {
    const rows = state.scanHistory;
    setText('scan-history-count', `${rows.length} saved`);
    const body = clear($('scan-history-body'));
    if (!rows.length) {
      body.appendChild(el('tr', null, el('td', { colspan: '6', class: 'muted', text: 'Completed scans will appear here on this device.' })));
      return;
    }
    for (const row of rows) body.appendChild(el('tr', null,
      el('td', { text: fmtDateTime(row.scannedAt) }),
      el('td', { text: row.network || '\u2014' }),
      el('td', { class: 'num', text: row.pairs }),
      el('td', { class: 'num', text: row.pools }),
      el('td', { class: 'num', text: row.opportunities }),
      el('td', { class: 'num', text: `${row.durationMs} ms` })
    ));
  }

  function statusBadge(r) {
    const map = {
      profitable: 'badge-green',
      'loss-after-gas': 'badge-red',
      'loss-before-gas': 'badge-red',
      'profit-before-gas': 'badge-amber',
      'no-opportunity': 'badge-slate',
      incomplete: 'badge-amber',
      failed: 'badge-red',
    };
    const cls = map[r.status] || 'badge-slate';
    let tip = r.errors && r.errors.length ? `${r.statusLabel}. Pool read errors: ${r.errors.join('; ')}` : r.statusLabel;
    if (r.status === 'profit-before-gas') {
      tip = `${r.statusLabel}: gas is paid separately in ${r.nativeSymbol} and is not deducted from this profit.${r.errors && r.errors.length ? ` Pool read errors: ${r.errors.join('; ')}` : ''}`;
    }
    return el('span', { class: `badge ${cls}`, text: r.statusLabel, title: tip });
  }

  function renderScan() {
    const scan = state.scan;
    renderScanOverview(scan);
    const meta = $('scan-meta');
    const empty = $('scan-empty');
    const wrap = $('scan-table-wrap');
    const legend = $('scan-legend');
    const error = $('scan-error');
    const body = clear($('scan-body'));
    const rpcEnvName = `RPC_URL_${String(state.networkId || 'NETWORK').toUpperCase()}`;
    clear(error);
    error.hidden = !state.scanError;
    if (state.scanError) append(error, [
      el('strong', { text: 'Scan failed' }),
      el('div', { text: state.scanError }),
      el('div', { class: 'scan-error-hint', text: `Check the selected network and internet access, or set a responsive ${rpcEnvName} in the project .env, then retry.` }),
    ]);

    if (!scan) {
      meta.hidden = true;
      wrap.hidden = true;
      legend.hidden = true;
      empty.hidden = Boolean(state.scanError);
      clear(meta);
      return;
    }

    empty.hidden = true;
    wrap.hidden = false;
    legend.hidden = false;
    meta.hidden = false;
    clear(meta);
    append(meta, [
      metaPill('Network', scan.network.label),
      metaPill('Block', `#${scan.block}`),
      metaPill('Gas price', scan.gasPriceText),
      metaPill('Flash premium', fmtPctValue(scan.premiumPct, 2)),
      metaPill('Pairs', String(scan.summary.pairs)),
      metaPill('With a plan', String(scan.summary.withPlan)),
      metaPill('Profitable after gas', String(scan.summary.profitable)),
      metaPill('Profit before gas', String(scan.summary.profitBeforeGas ?? 0)),
      metaPill('Scanned', fmtTime(scan.scannedAt)),
    ]);

    for (const r of scan.results) body.appendChild(scanRow(r));

    legend.textContent =
      `Flash liquidity = the smaller of the borrowed token's Aave liquidity and the safety cap. ` +
      `"Profitable after gas" and "Net after gas" are only shown when the borrowed token is the wrapped native coin, so gas can actually be netted in the same token. ` +
      `For any other borrowed token, positive results are labelled "Profit before gas": gas is paid separately in ${scan.network.nativeSymbol} and is not deducted. ` +
      `Pools agreeing after fees ("No edge") is the normal state.`;
  }

  function scanRow(r) {
    const tr = el('tr');
    if (r.failed) {
      tr.appendChild(el('td', null, el('div', { class: 'cell-main', text: r.pair }), el('div', { class: 'cell-sub-line', text: 'incomplete pair scan' })));
      tr.appendChild(el('td', { class: 'muted', text: '—' }));
      tr.appendChild(el('td', null, el('div', { class: 'cell-main', text: 'Not evaluated' }), el('div', { class: 'cell-sub-line', text: r.failureReason || 'RPC read failed' })));
      tr.appendChild(el('td', null, statusBadge(r), el('div', { class: 'cell-sub-line', text: `RPC ${r.rpcCalls || 0} calls · ${r.elapsedMs || 0} ms` })));
      for (let i = 0; i < 5; i += 1) tr.appendChild(el('td', { class: 'num muted', text: '—' }));
      return tr;
    }
    tr.appendChild(
      el(
        'td',
        null,
        el('div', { class: 'cell-main', text: r.pair }),
        el('div', { class: 'cell-sub-line', text: `${r.pools.length} pools · RPC ${r.rpcCalls || 0} calls · ${r.elapsedMs || 0} ms` })
      )
    );
    tr.appendChild(
      el(
        'td',
        null,
        el('div', null, el('span', { class: 'asset-chip', text: r.flashAsset })),
        el('div', { class: 'cell-sub-line nowrap', text: `${r.flashAsset} \u2192 ${r.otherAsset} \u2192 ${r.flashAsset}` })
      )
    );

    const plan = r.plan;
    const routeCell = el('td');
    if (plan) {
      routeCell.appendChild(el('div', { class: 'cell-main', text: `${plan.firstDex} \u2192 ${plan.secondDex}` }));
      routeCell.appendChild(
        el('div', { class: 'cell-sub-line', text: `size ${plan.amountInHuman} ${r.flashAsset} \u00b7 premium ${plan.premiumHuman} ${r.flashAsset}` })
      );
    } else {
      routeCell.appendChild(el('div', { class: 'muted', text: '\u2014' }));
      const alt = (r.alternatives || []).find((a) => a.hasPlan);
      if (alt) {
        routeCell.appendChild(
          el('div', { class: 'cell-sub-line', text: `other direction (${alt.flashAsset}): ${alt.netProfitHuman} ${alt.flashAsset} before gas` })
        );
      } else {
        routeCell.appendChild(el('div', { class: 'cell-sub-line', text: r.incomplete ? 'insufficient data to decide' : 'no size clears the flash premium' }));
      }
    }
    tr.appendChild(routeCell);

    const errNote =
      r.errors && r.errors.length
        ? el('div', {
            class: 'cell-sub-line',
            text: `${r.errors.length} pool read error${r.errors.length === 1 ? '' : 's'}`,
            title: r.errors.join('; '),
          })
        : null;
    tr.appendChild(el('td', null, statusBadge(r), errNote));

    tr.appendChild(
      el(
        'td',
        { class: 'num' },
        el('div', { text: `${r.flashLiquidityHuman} ${r.flashAsset}`, title: r.flashLiquiditySource ? `source: ${r.flashLiquiditySource}` : '' }),
        el('div', { class: 'cell-sub-line', text: `cap ${r.maxAmountHuman} ${r.flashAsset}` })
      )
    );
    tr.appendChild(el('td', { class: 'num', text: r.priceGapText }));

    if (plan) {
      tr.appendChild(
        el(
          'td',
          { class: 'num' },
          el('span', { class: signClassRaw(plan.netProfitRaw), text: `${plan.netProfitHuman} ${r.flashAsset}` }),
          el('div', { class: 'cell-sub-line', text: 'before gas' })
        )
      );
    } else {
      tr.appendChild(el('td', { class: 'num muted', text: '\u2014' }));
    }

    if (plan && r.gasNetted) {
      tr.appendChild(
        el(
          'td',
          { class: 'num' },
          el('span', { class: signClassRaw(r.netAfterGasRaw), text: `${r.netAfterGasHuman} ${r.flashAsset}` }),
          el('div', { class: 'cell-sub-line', text: `gas ${r.gasCostNativeHuman} ${r.nativeSymbol}` })
        )
      );
    } else if (plan) {
      tr.appendChild(
        el(
          'td',
          { class: 'num' },
          el('span', { class: 'muted', text: '\u2014' }),
          el('div', { class: 'cell-sub-line', text: `gas paid separately in ${r.nativeSymbol}` })
        )
      );
    } else {
      tr.appendChild(el('td', { class: 'num muted', text: '\u2014' }));
    }

    const btn = el('button', { type: 'button', class: 'btn btn-ghost btn-mini', text: 'Dry run' });
    btn.addEventListener('click', () => {
      const pairSel = $('dry-pair');
      if ([...pairSel.options].some((o) => o.value === r.pair)) pairSel.value = r.pair;
      fillDryAssets();
      const aSel = $('dry-asset');
      if ([...aSel.options].some((o) => o.value === r.flashAsset)) aSel.value = r.flashAsset;
      $('dry-amount').value = '';
      runDry();
      const card = $('dry-card');
      if (card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    tr.appendChild(el('td', { class: 'num' }, btn));
    return tr;
  }

  async function runDry() {
    if (state.busy.dry) return;
    const amountRaw = $('dry-amount').value.trim();
    const maxRaw = $('dry-max').value.trim();
    for (const [label, val] of [
      ['Borrow amount', amountRaw],
      ['Max borrow', maxRaw],
    ]) {
      if (val !== '' && !/^\d+(\.\d+)?$/.test(val)) {
        toast(`${label} must be a non-negative number (or left empty).`, 'error');
        return;
      }
    }
    const reqId = ++state.req.dry;
    setBusy('dry', true);
    try {
      const res = await api.realDryRun({
        networkName: state.networkId,
        pair: $('dry-pair').value,
        assetSymbol: $('dry-asset').value || undefined,
        amountHuman: amountRaw === '' ? undefined : amountRaw,
        maxAmountHuman: maxRaw === '' ? undefined : maxRaw,
      });
      if (reqId !== state.req.dry) return;
      if (!res || res.ok === false) throw new Error((res && res.error) || 'Dry run failed');
      state.dry = res;
      renderDry();
      if (res.reason === 'no-opportunity') {
        toast(`Dry run (${res.pair}): no profitable route right now.`, 'info');
      } else if (res.gasNetted && res.profitableAfterGas) {
        toast(`Dry run (${res.pair}): route found, estimated net after gas ${res.netAfterGasHuman} ${res.flashAsset}.`, 'success');
      } else if (!res.gasNetted && res.profitableBeforeGas) {
        toast(
          `Dry run (${res.pair}): route found, profit before gas ${withPlus(res.expectedNetProfitHuman)} ${res.flashAsset}; gas is paid separately in ${res.nativeSymbol}.`,
          'info'
        );
      } else {
        toast(`Dry run (${res.pair}): route found but it does not clear costs.`, 'info');
      }
    } catch (err) {
      if (reqId !== state.req.dry) return;
      state.dry = { ok: false, error: err.message || String(err) };
      renderDry();
      toast(state.dry.error, 'error');
    } finally {
      if (reqId === state.req.dry) setBusy('dry', false);
    }
  }

  function renderDry() {
    const res = state.dry;
    const box = $('dry-result');
    const empty = $('dry-empty');
    if (!res) {
      box.hidden = true;
      clear(box);
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    box.hidden = false;
    renderRouteResult(box, res, {
      kind: 'dry',
      footnote:
        'Dry run only \u2014 nothing was signed or broadcast. This app holds no private key in Live scan mode; guarded real execution stays in the CLI (real run --execute).',
    });
  }

  // -----------------------------------------------------------------------------------------------
  // Events / startup
  // -----------------------------------------------------------------------------------------------
  function bindEvents() {
    for (const btn of document.querySelectorAll('.mode-btn')) {
      btn.addEventListener('click', () => setMode(btn.dataset.mode));
    }
    $('network-select').addEventListener('change', onNetworkChange);
    $('settings-btn').addEventListener('click', openRpcSettings);
    $('appearance-theme').addEventListener('change', () => {
      state.theme = $('appearance-theme').value === 'light' ? 'light' : 'dark';
      store.set('theme', state.theme);
      applyAppearance();
    });
    $('appearance-language').addEventListener('change', () => {
      state.language = $('appearance-language').value === 'fa' ? 'fa' : 'en';
      store.set('language', state.language);
      applyAppearance();
    });
    $('routes-quality').value = store.get('routes-quality', 'balanced');
    $('routes-quality').addEventListener('change', () => {
      store.set('routes-quality', $('routes-quality').value);
      if (state.mode === 'routes3d') renderRoutes3D();
    });
    $('rpc-test-btn').addEventListener('click', testRpcSettings);
    $('rpc-save-btn').addEventListener('click', saveRpcSettings);

    $('wallet-connect-btn').addEventListener('click', connectWallet);
    $('onboard-connect-btn').addEventListener('click', connectWallet);
    $('wallet-bridge-btn').addEventListener('click', openBridge);
    $('onboard-bridge-btn').addEventListener('click', openBridge);
    $('wallet-forget-btn').addEventListener('click', forgetWallet);

    $('refresh-btn').addEventListener('click', () => loadTestnet({ manual: true }));
    $('wrap-btn').addEventListener('click', wrapEth);
    $('deploy-btn').addEventListener('click', deployContract);
    $('contract-explorer-btn').addEventListener('click', () => {
      const c = state.testnet && state.testnet.contract;
      if (c && c.explorerUrl) openUrl(c.explorerUrl);
    });

    $('arb-pair').addEventListener('change', () => {
      state.arb.pair = $('arb-pair').value;
      state.arb.asset = '';
      fillArbAssets(false);
      state.arb.preview = null;
      state.arb.previewKey = null;
      if (state.testnet) renderArb(state.testnet);
      refreshButtons();
    });
    $('arb-asset').addEventListener('change', () => {
      state.arb.asset = $('arb-asset').value;
      if (state.testnet) renderArb(state.testnet);
      refreshButtons();
    });
    for (const id of ['arb-amount', 'arb-max', 'arb-min-profit']) {
      $(id).addEventListener('input', () => {
        if (state.testnet) renderArb(state.testnet);
        else refreshButtons();
      });
    }
    $('arb-preview-btn').addEventListener('click', previewArb);
    $('arb-execute-btn').addEventListener('click', executeArb);

    $('scan-btn').addEventListener('click', runScan);
    $('scan-cancel-btn').addEventListener('click', cancelScan);
    $('dry-run-btn').addEventListener('click', runDry);
    $('dry-pair').addEventListener('change', fillDryAssets);
    $('pairs-all-btn').addEventListener('click', () => setAllPairs(true));
    $('pairs-none-btn').addEventListener('click', () => setAllPairs(false));

    $('open-state-btn').addEventListener('click', async () => {
      try {
        const res = await api.openStateDir();
        if (res && res.ok === false) toast(res.error || 'Could not open the state folder', 'error');
      } catch (err) {
        toast(err.message || String(err), 'error');
      }
    });

    // Static https links declared with data-open="..." (opened through the main process only).
    document.addEventListener('click', (ev) => {
      const target = ev.target && ev.target.closest ? ev.target.closest('[data-open]') : null;
      if (!target) return;
      ev.preventDefault();
      openUrl(target.dataset.open);
    });
  }

  async function openRpcSettings() {
    const dialog = $('rpc-settings-dialog');
    const select = $('rpc-settings-network');
    select.replaceChildren(...state.info.networks.map((n) => el('option', { value: n.id, text: n.label })));
    select.value = state.networkId;
    select.onchange = showSavedRpc;
    $('rpc-settings-url').value = '';
    $('rpc-settings-result').hidden = true;
    await showSavedRpc();
    dialog.showModal();
  }

  async function showSavedRpc() {
    const res = await api.rpcSettings();
    const masked = res && res.settings && res.settings[$('rpc-settings-network').value];
    $('rpc-settings-url').value = '';
    $('rpc-settings-url').placeholder = masked ? 'Saved RPC: ' + masked + ' · enter a new value to replace' : 'https://… (comma-separated failover URLs)';
    $('rpc-settings-saved').textContent = masked ? 'A custom RPC is saved for this network.' : 'No custom RPC saved; the configured default is used.';
    $('rpc-settings-result').hidden = true;
  }

  async function testRpcSettings() {
    const result = $('rpc-settings-result');
    const value = $('rpc-settings-url').value.trim();
    result.hidden = false; result.textContent = 'Testing chain id and response time…';
    const res = await api.testRpc($('rpc-settings-network').value, value);
    result.textContent = res && res.ok ? `RPC passed · chain ${res.chainId} · ${res.latencyMs} ms · block ${res.block}` : `RPC test failed: ${(res && res.error) || 'unknown error'}`;
  }

  async function saveRpcSettings() {
    const value = $('rpc-settings-url').value.trim();
    if (!value) { toast('Enter the RPC URL(s) before saving.', 'error'); return; }
    const res = await api.saveRpc($('rpc-settings-network').value, value);
    const output = $('rpc-settings-result');
    output.hidden = false;
    output.textContent = res && res.ok ? `Saved · ${res.masked}` : `Save failed: ${(res && res.error) || 'unknown error'}`;
    if (res && res.ok) $('rpc-settings-url').value = '';
  }

  async function init() {
    try {
      if (!api) {
        document.body.textContent = 'Preload bridge unavailable: the app cannot talk to its backend.';
        return;
      }
      bindEvents();
      try {
        await loadInfo();
      } catch (err) {
        toast(err.message || String(err), 'error');
        return;
      }
      state.networkId = store.get('network', 'ethereum');
      state.theme = store.get('theme', 'dark') === 'light' ? 'light' : 'dark';
      state.language = store.get('language', 'en') === 'fa' ? 'fa' : 'en';
      try {
        const savedHistory = JSON.parse(store.get('scan-history', '[]'));
        state.scanHistory = Array.isArray(savedHistory) ? savedHistory.slice(0, 20) : [];
      } catch {
        state.scanHistory = [];
      }
      renderSidebar();
      resetScanControls();
      renderScan();
      renderDry();
      const savedMode = store.get('mode-v2', 'scan');
      state.mode = ['testnet', 'scan', 'routes3d'].includes(savedMode) ? savedMode : 'scan';
      renderWallet();
      syncModeUI();
      applyAppearance();
      await loadTestnet({ quiet: true });
      pollWallet();
      setInterval(pollWallet, 2500);
    } finally {
      if (readyResolve) readyResolve();
    }
  }

  // -----------------------------------------------------------------------------------------------
  // Smoke-test hook (used by `npm run smoke` via Electron --smoke-test; not used in normal operation)
  // -----------------------------------------------------------------------------------------------
  function sampleRouteResult() {
    return {
      ok: true,
      reason: 'route',
      mode: 'real-dry-run',
      network: { id: 'ethereum', label: 'Ethereum', chainId: 1, nativeSymbol: 'ETH', explorerTx: 'https://etherscan.io/tx/', testnet: false },
      pair: 'WETH/USDC',
      flashAsset: 'WETH',
      flashDecimals: 18,
      flashAssetAddress: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
      otherAsset: 'USDC',
      otherDecimals: 6,
      otherAssetAddress: '0xA0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
      direction: 'X',
      route: { firstDex: 'SushiSwap', firstDexId: 'sushiswap', secondDex: 'Uniswap V2', secondDexId: 'uniswap-v2' },
      amountHuman: '12.5',
      amountRaw: '12500000000000000000',
      out1Human: '37,920.4021',
      out2Human: '12.525',
      premiumHuman: '0.00625',
      premiumRaw: '6250000000000000',
      expectedNetProfitHuman: '0.01875',
      expectedNetProfitRaw: '18750000000000000',
      netAfterGasHuman: '0.0172',
      netAfterGasRaw: '17200000000000000',
      netAfterGasPositive: true,
      gasNetted: true,
      gasCostNativeHuman: '0.00155',
      gasCostWei: '1550000000000000',
      nativeSymbol: 'ETH',
      roiPct: 0.15,
      profitableBeforeGas: true,
      profitableAfterGas: true,
      minProfitHuman: '0.01',
      minProfitRaw: '10000000000000000',
      contractAddress: '0x00000000000000000000000000000000000000c0',
      contractOwner: null,
      contractSimulation: false,
      simulatedProfitHuman: null,
      simulatedProfitRaw: null,
      simulationError: null,
      blockNumber: 21000000,
      premiumBps: 5,
      executed: false,
      note: 'No contract configured for this chain - local AMM estimate only. Nothing was sent.',
    };
  }

  window.__smoke = async function smoke() {
    const checks = {};
    const waitFor = async (fn, ms = 20000) => {
      const start = Date.now();
      while (!fn() && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 100));
      return Boolean(fn());
    };
    try {
      await Promise.race([
        readyPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Renderer initialisation timed out')), 20000)),
      ]);

      // ---- The new scan dashboard is the default landing view ----
      checks.info = Boolean(state.info && state.info.networks.length >= 5 && state.info.networks.some((n) => n.id === 'sepolia' && n.testnet));
      checks.testnetLoaded = await waitFor(() => Boolean(state.testnet && state.testnet.ok), 25000);
      checks.defaultMode = state.mode === 'scan' && !$('scan-view').hidden && $('testnet-view').hidden;
      checks.defaultDashboardVisible = !$('scan-overview').hidden && !$('scan-scanner-card').hidden;
      setMode('testnet');
      checks.testnetWorkspaceSwitches = state.mode === 'testnet' && !$('testnet-view').hidden && $('scan-view').hidden;
      checks.onboardingShown = !$('onboard-card').hidden;
      checks.heroEmptyNotZero = $('hero-net').textContent.trim() === '\u2014' && /No confirmed arbitrage/.test($('hero-net-sub').textContent);
      checks.emptyNoJunk = !/undefined|NaN/.test($('testnet-view').textContent);
      checks.balancesEmptyShown = !$('balances-empty').hidden && $('balances-wrap').hidden;
      checks.chartEmpty = !document.querySelector('#chart-wrap svg') && /No confirmed arbitrage/.test($('chart-wrap').textContent);
      checks.historyEmpty = !$('history-empty').hidden && $('history-wrap').hidden;
      checks.bannerLinks = document.querySelectorAll('#testnet-links .link-btn').length >= 2;

      // ---- Borrow-asset select only offers tokens of the chosen pair ----
      const pairSel = $('arb-pair');
      pairSel.value = 'WETH/USDC';
      pairSel.dispatchEvent(new Event('change'));
      checks.assetOptionsWethUsdc = JSON.stringify([...$('arb-asset').options].map((o) => o.value)) === JSON.stringify(['', 'WETH', 'USDC']);
      pairSel.value = 'USDC/DAI';
      pairSel.dispatchEvent(new Event('change'));
      checks.assetOptionsUsdcDai = JSON.stringify([...$('arb-asset').options].map((o) => o.value)) === JSON.stringify(['', 'USDC', 'DAI']);
      pairSel.value = 'WETH/USDC';
      pairSel.dispatchEvent(new Event('change'));
      checks.assetSelectReset = $('arb-asset').value === '';

      // ---- Connect MetaMask (smoke mock bridge) ----
      $('onboard-connect-btn').click();
      checks.walletConnected = await waitFor(
        () => Boolean(state.wallet.account) && !state.busy.connect && $('onboard-card').hidden && Boolean(state.testnet.wallet.connected),
        15000
      );
      checks.walletHeader = /^0x[0-9a-fA-F]{4}/.test($('wallet-label').textContent) && !$('wallet-forget-btn').hidden;
      checks.balancesRows = document.querySelectorAll('#balances-body tr').length === state.testnet.balances.length && state.testnet.balances.length > 0;

      // ---- Faucet mint ----
      const mintBtn = document.querySelector('#balances-body .faucet-btn');
      checks.faucetButton = Boolean(mintBtn);
      if (mintBtn) {
        mintBtn.click();
        checks.faucetMinted = await waitFor(
          () => !state.busy.faucet && state.testnet.history.some((h) => h.type === 'faucet'),
          15000
        );
      }

      // ---- Wrap ETH ----
      $('wrap-amount').value = '0.05';
      $('wrap-btn').click();
      checks.wrapped = await waitFor(() => !state.busy.wrap && state.testnet.history.some((h) => h.type === 'wrap'), 15000);

      // ---- Deploy contract ----
      $('deploy-btn').click();
      checks.deployed = await waitFor(
        () => !state.busy.deploy && Boolean(state.testnet.contract && state.testnet.contract.address && state.testnet.contract.deployed),
        15000
      );
      checks.contractBadge = $('contract-badge').textContent === 'Verified on-chain' && !$('contract-kv').hidden;
      checks.deployRows = document.querySelectorAll('#history-body tr').length === 3;

      // ---- Preview route (eth_call simulation) ----
      pairSel.value = 'WETH/USDC';
      pairSel.dispatchEvent(new Event('change'));
      $('arb-min-profit').value = '1';
      $('arb-min-profit').dispatchEvent(new Event('input'));
      $('arb-preview-btn').click();
      checks.previewOk = await waitFor(() => !state.busy.preview && Boolean(state.arb.preview && state.arb.preview.ok !== false), 30000);
      checks.previewShown = !$('arb-result').hidden && $('arb-empty').hidden;
      checks.previewSimulated = Boolean(state.arb.preview && state.arb.preview.contractSimulation);
      checks.previewNoJunk = !/undefined|NaN/.test($('arb-result').textContent);
      checks.previewRoute = $('arb-result').textContent.includes('Uniswap V2 \u2192 SushiSwap');
      checks.previewExecuteEnabled = !$('arb-execute-btn').disabled;

      // Changing an input invalidates the preview and disables execution until the inputs are previewed again.
      $('arb-min-profit').value = '2';
      $('arb-min-profit').dispatchEvent(new Event('input'));
      checks.executeDisabledOnChange = $('arb-execute-btn').disabled === true;
      $('arb-min-profit').value = '1';
      $('arb-min-profit').dispatchEvent(new Event('input'));
      $('arb-preview-btn').click();
      checks.previewRebound = await waitFor(
        () => !state.busy.preview && Boolean(state.arb.preview && state.arb.preview.ok !== false) && !$('arb-execute-btn').disabled,
        30000
      );

      // ---- Execute via MetaMask (confirm dialog stubbed for the smoke run) ----
      const realConfirm = window.confirm;
      window.confirm = () => true;
      try {
        $('arb-execute-btn').click();
      } finally {
        window.confirm = realConfirm;
      }
      checks.executed = await waitFor(
        () => !state.busy.exec && Boolean(state.arb.exec && state.arb.exec.status === 'success'),
        20000
      );
      checks.execCardGreen = Boolean(document.querySelector('#arb-exec .exec-card.green'));
      checks.heroHasProfit = $('hero-net').textContent.includes('USDC') && $('hero-net').textContent.trim() !== '\u2014' && /\d/.test($('hero-net').textContent);
      checks.chartSvg = Boolean(document.querySelector('#chart-wrap svg'));
      checks.tradeCount = $('stat-trades').textContent === '1';
      checks.gasShown = /ETH/.test($('stat-gas').textContent);
      checks.pnlByAssetChip = $('pnl-by-asset').textContent.includes('USDC');
      checks.historyRows = document.querySelectorAll('#history-body tr').length === 4 && state.testnet.history.length === 4;
      checks.testnetNoJunk = !/undefined|NaN/.test($('testnet-view').textContent);
      checks.canvasSvgHasTitle = [...document.querySelectorAll('#chart-wrap svg title')].some((t) => /cumulative/i.test(t.textContent || ''));

      // ---- Live scan mode (read-only; deterministic smoke fixture) ----
      setMode('scan');
      checks.scanModeShown = !$('scan-view').hidden && $('testnet-view').hidden && !$('network-group').hidden;
      checks.scanDefaultNet = state.networkId === 'ethereum';
      const firstPair = currentNetwork().pairs[0];
      for (const cb of $('scan-pairs').querySelectorAll('input[type="checkbox"]')) {
        cb.checked = cb === $('scan-pairs').querySelector('input[type="checkbox"]');
        cb.dispatchEvent(new Event('change'));
      }
      checks.scanAssetFiltered =
        JSON.stringify([...$('scan-asset').options].map((o) => o.value)) === JSON.stringify(['', ...pairTokens(firstPair)]);

      await runScan();
      checks.scanned = Boolean(state.scan && state.scan.ok && state.scan.results.length >= 1);
      checks.scanRows = Boolean(state.scan) && document.querySelectorAll('#scan-body tr').length === state.scan.results.length;
      checks.scanMetaShown = !$('scan-meta').hidden;
      checks.scanOverviewPopulated = $('scan-kpi-markets').textContent === '1' && $('scan-kpi-pools').textContent === '2';
      checks.scanPerformanceShown = $('scan-kpi-duration').textContent === '42 ms' && $('scan-kpi-rss').textContent === '80.0 MB';
      checks.scanGapRendered = document.querySelectorAll('#scan-gap-list .scan-gap-item').length === 1;
      checks.scanHistorySaved = state.scanHistory.length === 1 && document.querySelectorAll('#scan-history-body tr').length === 1;
      setMode('routes3d');
      checks.routesViewShown = !$('routes3d-view').hidden && $('scan-view').hidden;
      checks.routesRenderFallbackOrCanvas = await waitFor(() => $('routes-fallback').hidden === false || $('routes-canvas').querySelector('canvas'), 8000);
      checks.routesUseScanPair = $('routes-pair').textContent === state.scan.results[0].pair;
      $('routes-quality').value = 'off';
      $('routes-quality').dispatchEvent(new Event('change'));
      checks.routesQualityOff = await waitFor(() => !$('routes-fallback').hidden && $('routes-fallback').textContent.includes('3D is disabled'), 3000);
      $('routes-quality').value = 'balanced';
      $('routes-quality').dispatchEvent(new Event('change'));
      setMode('scan');
      state.scanError = 'RPC request timed out';
      renderScan();
      checks.scanFailurePersists = !$('scan-error').hidden && $('scan-error').textContent.includes('RPC request timed out');
      state.scanError = null;
      renderScan();

      // Dry-run borrow asset select only lists the two tokens of the selected pair.
      $('dry-pair').value = 'WETH/USDC';
      $('dry-pair').dispatchEvent(new Event('change'));
      checks.dryAssetWethUsdc = JSON.stringify([...$('dry-asset').options].map((o) => o.value)) === JSON.stringify(['', 'WETH', 'USDC']);
      $('dry-pair').value = 'WETH/DAI';
      $('dry-pair').dispatchEvent(new Event('change'));
      checks.dryAssetWethDai = JSON.stringify([...$('dry-asset').options].map((o) => o.value)) === JSON.stringify(['', 'WETH', 'DAI']);
      $('dry-pair').value = firstPair;
      $('dry-pair').dispatchEvent(new Event('change'));

      await runDry();
      checks.dryRunOk = Boolean(state.dry && state.dry.ok === true);
      checks.dryResultShown = !$('dry-result').hidden && $('dry-empty').hidden;

      // Layout check for the "route found" dry-run result using a fixed sample shaped like backend.dryRunReal's route result.
      state.dry = sampleRouteResult();
      renderDry();
      const dryText = $('dry-result').textContent;
      checks.routeResultShown = !$('dry-result').hidden && $('dry-empty').hidden;
      checks.routeRendered = dryText.includes('SushiSwap \u2192 Uniswap V2') && dryText.includes('12.5 WETH') && dryText.includes('0.01875 WETH') && dryText.includes('0.0172 WETH');
      checks.routeNoUndefined = !/undefined|NaN/.test(dryText);
      checks.routeTitle = ($('dry-result').querySelector('.dry-banner-title') || {}).textContent || '';

      // Back to Testnet so the screenshot pass starts from a loaded view.
      setMode('testnet');
      await loadTestnet({ quiet: true });
      checks.testnetStillShown = state.mode === 'testnet' && Boolean(state.testnet) && state.testnet.history.length === 4;

      $('settings-btn').click();
      checks.settingsOpens = await waitFor(() => $('rpc-settings-dialog').open, 3000);
      $('appearance-theme').value = 'light';
      $('appearance-theme').dispatchEvent(new Event('change'));
      checks.lightTheme = document.documentElement.dataset.theme === 'light';
      $('appearance-language').value = 'fa';
      $('appearance-language').dispatchEvent(new Event('change'));
      checks.persianRtl = document.documentElement.lang === 'fa' && document.documentElement.dir === 'rtl' && $('view-title').textContent.includes('تست');
      $('appearance-language').value = 'en';
      $('appearance-language').dispatchEvent(new Event('change'));
      $('appearance-theme').value = 'dark';
      $('appearance-theme').dispatchEvent(new Event('change'));
      $('rpc-settings-dialog').close();
      checks.preferencesRestore = document.documentElement.lang === 'en' && document.documentElement.dataset.theme === 'dark';

      checks.passed = Object.entries(checks).every(([k, v]) => typeof v === 'string' || k === 'passed' || v === true);
      return { ok: Boolean(checks.passed), checks };
    } catch (err) {
      return { ok: false, error: err && err.stack ? err.stack : String(err), checks };
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
