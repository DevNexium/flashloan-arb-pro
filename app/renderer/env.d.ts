/// <reference types="vite/client" />

interface RendererApi {
  info(): Promise<{ ok: boolean; version: string; networks: unknown[]; scanTimeoutMs: number }>;
  openStateDir(): Promise<{ ok: boolean; error?: string }>;
  openExternal(url: string): Promise<{ ok: boolean; error?: string }>;
  rpcSettings(): Promise<{ ok: boolean; settings: Record<string, string> }>;
  saveRpc(networkId: string, rpcUrl: string): Promise<{ ok: boolean; masked?: string; error?: string }>;
  testRpc(networkId: string, rpcUrl: string): Promise<{ ok: boolean; chainId?: number; latencyMs?: number; block?: number; error?: string }>;
  walletStatus(): Promise<Record<string, unknown>>;
  openWalletBridge(): Promise<Record<string, unknown>>;
  disconnectWallet(): Promise<Record<string, unknown>>;
  connectWallet(): Promise<Record<string, unknown>>;
  testnetView(): Promise<Record<string, unknown>>;
  testnetDeploy(): Promise<Record<string, unknown>>;
  testnetFaucet(symbol: string): Promise<Record<string, unknown>>;
  testnetWrap(amountHuman: string): Promise<Record<string, unknown>>;
  testnetScan(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  testnetPreview(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  testnetExecute(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  realScan(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  cancelScan(scanId: string): Promise<Record<string, unknown>>;
  onScanProgress(callback: (data: unknown) => void): () => void;
  realDryRun(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  realWatchStart(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  realWatchStop(): Promise<Record<string, unknown>>;
  realWatchStatus(): Promise<Record<string, unknown>>;
  onWatchEvent(callback: (data: unknown) => void): () => void;
  realLiqScan(options: Record<string, unknown>): Promise<Record<string, unknown>>;
  onLiqProgress(callback: (data: unknown) => void): () => void;
}

declare global {
  interface Window {
    /** Narrow, JSON-only bridge exposed by the Electron preload process. */
    api: RendererApi;
  }
}

export {};
