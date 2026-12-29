'use strict';

/**
 * The only bridge between the sandboxed renderer and the main process.
 * Every method returns a Promise resolving to a plain, JSON-safe object.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  info: () => ipcRenderer.invoke('app:info'),
  openStateDir: () => ipcRenderer.invoke('app:openStateDir'),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', { url }),
  rpcSettings: () => ipcRenderer.invoke('rpc:get'),
  saveRpc: (networkId, rpcUrl) => ipcRenderer.invoke('rpc:save', { networkId, rpcUrl }),
  testRpc: (networkId, rpcUrl) => ipcRenderer.invoke('rpc:test', { networkId, rpcUrl }),

  // MetaMask wallet bridge (networkName: 'sepolia' default, or a live network such as 'base')
  walletStatus: () => ipcRenderer.invoke('wallet:status'),
  openWalletBridge: (networkName) => ipcRenderer.invoke('wallet:openBridge', { networkName }),
  disconnectWallet: () => ipcRenderer.invoke('wallet:disconnect'),
  connectWallet: (networkName) => ipcRenderer.invoke('wallet:connect', { networkName }),

  // Trade workspace: Sepolia testnet (default) or a live network (Base / Ethereum / Arbitrum).
  // Every call takes the network name explicitly so separate per-chain state files stay isolated.
  testnetView: (networkName) => ipcRenderer.invoke('testnet:view', { networkName }),
  testnetDeploy: (networkName) => ipcRenderer.invoke('testnet:deploy', { networkName }),
  testnetFaucet: (symbol, networkName) => ipcRenderer.invoke('testnet:faucet', { symbol, networkName }),
  testnetWrap: (amountHuman, networkName) => ipcRenderer.invoke('testnet:wrap', { amountHuman, networkName }),
  testnetScan: (opts) => ipcRenderer.invoke('testnet:scan', opts),
  testnetPreview: (opts) => ipcRenderer.invoke('testnet:preview', opts),
  testnetExecute: (opts) => ipcRenderer.invoke('testnet:execute', opts),

  // Read-only scan mode
  realScan: (opts) => ipcRenderer.invoke('real:scan', opts),
  cancelScan: (scanId) => ipcRenderer.invoke('real:cancelScan', { scanId }),
  onScanProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('real:scanProgress', listener);
    return () => ipcRenderer.removeListener('real:scanProgress', listener);
  },
  realDryRun: (opts) => ipcRenderer.invoke('real:dryRun', opts),

  // Read-only Swap watch (live event feed)
  realWatchStart: (opts) => ipcRenderer.invoke('real:watchStart', opts),
  realWatchStop: () => ipcRenderer.invoke('real:watchStop'),
  realWatchStatus: () => ipcRenderer.invoke('real:watchStatus'),
  onWatchEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('real:watchEvent', listener);
    return () => ipcRenderer.removeListener('real:watchEvent', listener);
  },

  // Opportunity sniper (read-only detection loop; staging/trading stays manual via the Trade ticket)
  realSniperStart: (opts) => ipcRenderer.invoke('real:sniperStart', opts),
  realSniperStop: () => ipcRenderer.invoke('real:sniperStop'),
  realSniperStatus: () => ipcRenderer.invoke('real:sniperStatus'),
  onSniperEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('real:sniperEvent', listener);
    return () => ipcRenderer.removeListener('real:sniperEvent', listener);
  },

  // Read-only Aave V3 liquidation scan (one-shot, no transactions)
  realLiqScan: (opts) => ipcRenderer.invoke('real:liqScan', opts),
  onLiqProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('real:liqProgress', listener);
    return () => ipcRenderer.removeListener('real:liqProgress', listener);
  },
});
