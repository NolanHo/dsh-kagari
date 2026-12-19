export function detectLinuxMusl(platform?: string): boolean;
export function shelloutPrebuiltAssets(
  platform?: string,
  arch?: string,
  isMusl?: boolean,
): { addonAsset: string; supAsset: string } | undefined;
export function parseSha256Sums(sumsText: string, filename: string): string | undefined;
export function verifySha256(buffer: Buffer, expectedHex: string): boolean;

export interface FetchShelloutPrebuiltOptions {
  hostPkgRoot?: string;
  nativeDir?: string;
  platform?: string;
  arch?: string;
  isMusl?: boolean;
  env?: Record<string, string | undefined>;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  verifyLoad?: boolean;
}

export interface FetchShelloutPrebuiltResult {
  status: string;
  addonPath?: string;
  supPath?: string;
  reason?: string;
}

export function fetchShelloutPrebuilt(
  options?: FetchShelloutPrebuiltOptions,
): Promise<FetchShelloutPrebuiltResult>;
