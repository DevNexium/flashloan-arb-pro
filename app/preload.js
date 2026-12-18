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

  // MetaMask wallet bridge
  walletStatus: () => ipcRenderer.invoke('wallet:status'),
  openWalletBridge: () => ipcRenderer.invoke('wallet:openBridge'),
  disconnectWallet: () => ipcRenderer.invoke('wallet:disconnect'),
  connectWallet: () => ipcRenderer.invoke('wallet:connect'),

  // Sepolia testnet
  testnetView: () => ipcRenderer.invoke('testnet:view'),
  testnetDeploy: () => ipcRenderer.invoke('testnet:deploy'),
  testnetFaucet: (symbol) => ipcRenderer.invoke('testnet:faucet', { symbol }),
  testnetWrap: (amountHuman) => ipcRenderer.invoke('testnet:wrap', { amountHuman }),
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
});
