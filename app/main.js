'use strict';

/**
 * Electron main process for the Flashloan-Arb-Pro desktop UI.
 *
 * The renderer has no Node.js access (contextIsolation + sandbox + no nodeIntegration).
 * All work goes through the narrow IPC API exposed in preload.js:
 *   - testnet mode : Sepolia testnet. Reads live chain state; deploys the contract, mints test tokens and
 *                    executes arbitrage transactions that the user's own MetaMask signs via the local
 *                    wallet bridge page (app/wallet-bridge.js). No private key ever enters this app.
 *   - scan mode    : read-only live scan + dry run on any configured network; never sends transactions.
 * Guarded real mainnet execution stays CLI-only (`real run --execute`).
 */

const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, shell, Menu } = require('electron');

const ROOT = path.resolve(__dirname, '..');
const SMOKE = process.argv.includes('--smoke-test') || process.env.FLASHLOAN_ARB_SMOKE === '1';

// Smoke runs are throwaway: keep their Chromium profile (localStorage etc.) out of the real user data folder.
if (SMOKE && process.env.FLASHLOAN_ARB_USER_DATA) {
  app.setPath('userData', path.resolve(process.env.FLASHLOAN_ARB_USER_DATA));
}

app.setAppUserModelId('com.flashloanarbpro.desktop');
app.disableHardwareAcceleration();

// Load .env (RPC overrides, CONTRACT_ADDRESS for scan-mode dry-run simulation) from the first location found.
(function loadEnv() {
  try {
    const dotenv = require('dotenv');
    const candidates = [path.join(ROOT, '.env')];
    if (app.isPackaged) {
      candidates.push(path.join(path.dirname(app.getPath('exe')), '.env'));
      candidates.push(path.join(app.getPath('userData'), '.env'));
    }
    for (const file of candidates) {
      if (fs.existsSync(file)) {
        dotenv.config({ path: file, quiet: true });
        break;
      }
    }
  } catch {
    // .env is optional
  }
})();

const realBackend = require('./backend');
const testnetState = require('./testnet');
const { WalletBridge } = require('./wallet-bridge');
const pkg = require('../package.json');

// Smoke tests may swap the wallet bridge + testnet backend for an in-memory mock (FLASHLOAN_ARB_SMOKE_MOCK=1) so
// the whole UI flow can be exercised without a real MetaMask or testnet funds. Never enabled in normal runs.
const SMOKE_MOCK = SMOKE && process.env.FLASHLOAN_ARB_SMOKE_MOCK === '1';

function getStateDir() {
  if (process.env.FLASHLOAN_ARB_STATE_DIR) return path.resolve(process.env.FLASHLOAN_ARB_STATE_DIR);
  if (app.isPackaged) return path.join(app.getPath('userData'), 'state');
  return path.join(ROOT, 'state');
}

let walletBridge;
let backend;
if (SMOKE_MOCK) {
  const mock = require('../scripts/smoke-mock');
  walletBridge = mock.createMockBridge();
  backend = mock.createMockBackend({ realBackend, wallet: walletBridge, stateDir: getStateDir });
} else {
  walletBridge = new WalletBridge({
    dir: path.join(__dirname, 'wallet-bridge'),
    openExternal: async (url) => {
      const err = await shell.openExternal(url);
      if (err) throw new Error(`Could not open the browser: ${err}`);
    },
  });
  backend = realBackend;
}

let mainWindow = null;
const cancelledScans = new Set();
const rpcSettingsFile = () => path.join(getStateDir(), 'rpc-settings.json');
const readRpcSettings = () => {
  try { const data = JSON.parse(fs.readFileSync(rpcSettingsFile(), 'utf8')); return data && typeof data === 'object' ? data : {}; }
  catch { return {}; }
};
const maskRpc = (value) => String(value || '').split(',').map((raw) => {
  try { const u = new URL(raw.trim()); return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}/•••`; }
  catch { return '•••'; }
}).join(', ');

function createWindow() {
  const requestedSize = SMOKE && /^(\d{3,4})x(\d{3,4})$/.exec(process.env.FLASHLOAN_ARB_SCREENSHOT_SIZE || '');
  const width = requestedSize ? Number(requestedSize[1]) : 1400;
  const height = requestedSize ? Number(requestedSize[2]) : 940;
  mainWindow = new BrowserWindow({
    // Chromium capture excludes the native frame, so compensate to make the requested content PNG exact.
    width: requestedSize ? width + 16 : width,
    height: requestedSize ? height + 48 : height,
    useContentSize: Boolean(SMOKE && requestedSize),
    minWidth: Math.min(width, 1100),
    minHeight: Math.min(height, 720),
    show: false,
    backgroundColor: '#070b14',
    title: 'Flashloan-Arb-Pro — Arbitrage Console',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (!SMOKE) mainWindow.show();
  });

  // The UI is a local, self-contained single page. Never navigate away or open new windows.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'dist', 'index.html'));

  if (SMOKE) {
    const timer = setTimeout(() => {
      console.error('SMOKE_TIMEOUT');
      app.exit(2);
    }, 180000);
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        const result = await mainWindow.webContents.executeJavaScript('window.__smoke ? window.__smoke() : null');
        clearTimeout(timer);
        // Optional visual QA: FLASHLOAN_ARB_SHOTS_DIR=<folder> saves PNGs of the main views after a passing smoke run.
        if (result && result.ok && process.env.FLASHLOAN_ARB_SHOTS_DIR) {
          try {
            await captureScreenshots(mainWindow, process.env.FLASHLOAN_ARB_SHOTS_DIR);
          } catch (shotErr) {
            console.error('SHOTS_FAIL ' + (shotErr && shotErr.stack ? shotErr.stack : String(shotErr)));
          }
        }
        console.log('SMOKE_RESULT ' + JSON.stringify(result));
        app.exit(result && result.ok ? 0 : 1);
      } catch (err) {
        clearTimeout(timer);
        console.error('SMOKE_FAIL ' + (err && err.stack ? err.stack : String(err)));
        app.exit(1);
      }
    });
  }
}

/** Dev helper used by `npm run smoke` when FLASHLOAN_ARB_SHOTS_DIR is set: walks the UI and saves PNG screenshots. */
async function captureScreenshots(win, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const wc = win.webContents;
  const viewport = SMOKE && /^([1-9]\d{2,3})x([1-9]\d{2,3})$/.exec(process.env.FLASHLOAN_ARB_SCREENSHOT_SIZE || '');
  let emulatedCapture = false;
  if (viewport && !wc.debugger.isAttached()) {
    try {
      wc.debugger.attach('1.3');
      await wc.debugger.sendCommand('Page.enable');
      await wc.debugger.sendCommand('Page.setDeviceMetricsOverride', {
        width: Number(viewport[1]), height: Number(viewport[2]), deviceScaleFactor: 1, mobile: false,
      });
      emulatedCapture = true;
    } catch {
      if (wc.debugger.isAttached()) wc.debugger.detach();
    }
  }
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const js = (code) => wc.executeJavaScript(code);
  // Hidden windows do not repaint reliably, so show the window while capturing and let two animation frames pass.
  if (!win.isVisible()) win.showInactive();
  const settle = () =>
    js('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 60))))');
  const snap = async (name) => {
    await wait(450);
    await settle();
    await settle();
    wc.invalidate();
    await wait(120);
    if (emulatedCapture) {
      const { data } = await wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: true });
      fs.writeFileSync(path.join(dir, name), Buffer.from(data, 'base64'));
    } else {
      const image = await wc.capturePage();
      fs.writeFileSync(path.join(dir, name), image.toPNG());
    }
  };
  const scrollToId = (id, block = 'start') =>
    js(`document.getElementById(${JSON.stringify(id)}).scrollIntoView({ block: ${JSON.stringify(block)} }); true`);
  // Smoke-run toasts linger for a few seconds; hide them so the screenshots show the steady-state UI.
  const hideToast = () => js(`document.getElementById('toast').hidden = true; true`);

  // Testnet tab: dashboard top, trade actions, history, then the arbitrage ticket.
  await js(`document.querySelector('.mode-btn[data-mode="testnet"]').click(); true`);
  await js(`document.querySelector('.main').scrollTo(0, 0); true`);
  await hideToast();
  await snap('testnet-top.png');
  await scrollToId('actions-card');
  await snap('testnet-actions.png');
  await scrollToId('history-card');
  await snap('testnet-history.png');
  await scrollToId('arb-card');
  await snap('testnet-arb.png');

  // Scan tab: live scan table and the dry-run result card.
  await js(`document.querySelector('.mode-btn[data-mode="scan"]').click(); true`);
  await js(`document.querySelector('.main').scrollTo(0, 0); true`);
  await hideToast();
  await snap('scan-top.png');
  await scrollToId('dry-card');
  await snap('scan-dry.png');
  await js(`document.querySelector('.mode-btn[data-mode="routes3d"]').click(); true`);
  await wait(900);
  await js(`document.querySelector('.main').scrollTo(0, 0); true`);
  await snap('routes3d.png');

  // Appearance preferences: capture the supported Persian RTL shell and light palette as visual QA.
  await js(`document.querySelector('.main').scrollTo(0, 0); document.getElementById('settings-btn').click(); true`);
  await wait(250);
  await js(`document.getElementById('appearance-theme').value = 'light'; document.getElementById('appearance-theme').dispatchEvent(new Event('change')); document.getElementById('appearance-language').value = 'fa'; document.getElementById('appearance-language').dispatchEvent(new Event('change')); document.getElementById('rpc-settings-dialog').close(); true`);
  await js(`document.querySelector('.mode-btn[data-mode="testnet"]').click(); document.querySelector('.main').scrollTo(0, 0); true`);
  await snap('testnet-top-fa.png');
  await js(`document.querySelector('.mode-btn[data-mode="scan"]').click(); document.querySelector('.main').scrollTo(0, 0); true`);
  await snap('scan-top-fa.png');
  await scrollToId('dry-card');
  await snap('scan-dry-fa.png');
  await js(`document.querySelector('.mode-btn[data-mode="routes3d"]').click(); true`);
  await wait(900);
  await js(`document.querySelector('.main').scrollTo(0, 0); true`);
  await snap('routes3d-fa.png');
  if (emulatedCapture) {
    await wc.debugger.sendCommand('Page.clearDeviceMetricsOverride').catch(() => {});
    wc.debugger.detach();
  }
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, payload) => {
    try {
      const expectedUrl = pathToFileURL(path.join(__dirname, 'renderer', 'dist', 'index.html')).href;
      const frame = event.senderFrame;
      if (
        !mainWindow ||
        event.sender !== mainWindow.webContents ||
        !frame ||
        frame !== mainWindow.webContents.mainFrame ||
        frame.url !== expectedUrl
      ) {
        throw new Error('Rejected IPC request from an untrusted renderer.');
      }
      return await fn(payload && typeof payload === 'object' ? payload : {}, event);
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
}

function requireAccount() {
  const status = walletBridge.getStatus();
  if (!status.account) throw new Error('Connect MetaMask first.');
  // Never let a wallet action go out on the wrong chain.
  if (Number(status.chainId) !== 11155111) {
    throw new Error('MetaMask is not on Sepolia (chain 11155111). Use "Switch to Sepolia" and try again.');
  }
  return status.account;
}

function registerIpc() {
  handle('app:info', async () => ({
    ok: true,
    version: pkg.version,
    electron: process.versions.electron,
    stateDir: getStateDir(),
    packaged: app.isPackaged,
    networks: backend.listNetworks(),
    scanTimeoutMs: require('../src/real').configuredScanTimeout(),
  }));

  handle('rpc:get', async () => ({ ok: true, settings: Object.fromEntries(Object.entries(readRpcSettings()).map(([k, v]) => [k, maskRpc(v)])) }));
  handle('rpc:save', async (opts) => {
    const network = backend.listNetworks().find((n) => n.id === opts.networkId);
    if (!network) throw new Error('Unsupported network.');
    const value = String(opts.rpcUrl || '').trim();
    if (!value || value.split(',').some((item) => { try { const u = new URL(item.trim()); return !(u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))); } catch { return true; } })) {
      throw new Error('Enter valid https RPC URLs (http is allowed for localhost only), separated by commas.');
    }
    const settings = readRpcSettings(); settings[network.id] = value;
    fs.mkdirSync(getStateDir(), { recursive: true });
    fs.writeFileSync(rpcSettingsFile(), JSON.stringify(settings, null, 2), { mode: 0o600 });
    return { ok: true, masked: maskRpc(value) };
  });
  handle('rpc:test', async (opts) => {
    const network = backend.listNetworks().find((n) => n.id === opts.networkId);
    if (!network) throw new Error('Unsupported network.');
    const started = Date.now();
    const rpcUrl = String(opts.rpcUrl || '').trim() || readRpcSettings()[network.id];
    if (!rpcUrl) throw new Error('Enter an RPC URL or save one in Settings first.');
    const provider = await require('../src/chain').createProvider(require('../src/config').getNetwork(network.id), rpcUrl, 12000);
    const block = await provider.getBlockNumber();
    await provider.destroy();
    return { ok: true, latencyMs: Date.now() - started, chainId: network.chainId, block };
  });

  handle('app:openStateDir', async () => {
    const dir = getStateDir();
    fs.mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    return err ? { ok: false, error: err } : { ok: true };
  });

  // Opens external links (explorer, faucets) in the user's default browser. https only.
  handle('app:openExternal', async (opts) => {
    let url;
    try {
      url = new URL(String(opts.url || ''));
    } catch {
      throw new Error('Invalid link.');
    }
    if (url.protocol !== 'https:') throw new Error('Only https links can be opened.');
    await shell.openExternal(url.toString());
    return { ok: true };
  });

  // ---- Wallet bridge (MetaMask) -----------------------------------------------------------
  handle('wallet:status', async () => ({ ok: true, ...walletBridge.getStatus() }));

  handle('wallet:openBridge', async () => {
    await walletBridge.open();
    return { ok: true, url: walletBridge.baseUrl };
  });

  handle('wallet:disconnect', async () => {
    walletBridge.disconnect();
    return { ok: true, ...walletBridge.getStatus() };
  });

  handle('wallet:connect', async () => {
    const res = await backend.connectTestnet({ bridge: walletBridge });
    return { ok: true, ...res, bridge: walletBridge.getStatus() };
  });

  // ---- Testnet (Sepolia) ---------------------------------------------------------------------
  handle('testnet:view', async () =>
    backend.getTestnetView({ stateDir: getStateDir(), wallet: walletBridge.getStatus() })
  );

  handle('testnet:deploy', async () => {
    const account = requireAccount();
    return backend.deployTestnetContract({ bridge: walletBridge, account, stateDir: getStateDir() });
  });

  handle('testnet:faucet', async (opts) => {
    const account = requireAccount();
    return backend.mintTestnetToken({ bridge: walletBridge, account, stateDir: getStateDir(), symbol: opts.symbol });
  });

  handle('testnet:wrap', async (opts) => {
    const account = requireAccount();
    return backend.wrapTestnetEth({ bridge: walletBridge, account, stateDir: getStateDir(), amountHuman: opts.amountHuman });
  });

  handle('testnet:scan', async (opts) =>
    backend.scanReal({
      networkName: 'sepolia',
      pairs: opts.pairs,
      assetSymbol: opts.assetSymbol,
      maxAmountHuman: opts.maxAmountHuman,
      minLiquidityUsd: opts.minLiquidityUsd,
    })
  );

  handle('testnet:preview', async (opts) => {
    const saved = testnetState.loadState(getStateDir()).state;
    return backend.dryRunReal({
      networkName: 'sepolia',
      pair: opts.pair,
      assetSymbol: opts.assetSymbol,
      amountHuman: opts.amountHuman,
      maxAmountHuman: opts.maxAmountHuman,
      minProfitHuman: opts.minProfitHuman,
      contractAddress: opts.contractAddress || saved.contractAddress || undefined,
    });
  });

  handle('testnet:execute', async (opts) => {
    const account = requireAccount();
    return backend.executeTestnetArbitrage({
      bridge: walletBridge,
      account,
      stateDir: getStateDir(),
      pair: opts.pair,
      assetSymbol: opts.assetSymbol,
      amountHuman: opts.amountHuman,
      maxAmountHuman: opts.maxAmountHuman,
      minProfitHuman: opts.minProfitHuman,
    });
  });

  // ---- Scan mode (read-only, any network) ----------------------------------------------------
  handle('real:scan', async (opts, event) => {
    const scanId = String(opts.scanId || '');
    cancelledScans.delete(scanId);
    return backend.scanReal({
      networkName: opts.networkName,
      pairs: opts.pairs,
      assetSymbol: opts.assetSymbol,
      maxAmountHuman: opts.maxAmountHuman,
      minLiquidityUsd: opts.minLiquidityUsd,
      scanTimeoutMs: opts.scanTimeoutMs,
      rpcUrl: opts.rpcUrl || readRpcSettings()[String(opts.networkName || '').toLowerCase()],
      shouldCancel: () => cancelledScans.has(scanId),
      onProgress: (progress) => {
        if (event.sender && !event.sender.isDestroyed()) event.sender.send('real:scanProgress', { scanId, ...progress });
      },
    });
  });

  handle('real:cancelScan', async (opts) => { cancelledScans.add(String(opts.scanId || '')); return { ok: true }; });

  handle('real:dryRun', async (opts) =>
    backend.dryRunReal({
      networkName: opts.networkName,
      pair: opts.pair,
      assetSymbol: opts.assetSymbol,
      amountHuman: opts.amountHuman,
      maxAmountHuman: opts.maxAmountHuman,
      minProfitHuman: opts.minProfitHuman,
      contractAddress: opts.contractAddress,
    })
  );
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock && !SMOKE) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    registerIpc();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    walletBridge.close().catch(() => {});
  });
}
