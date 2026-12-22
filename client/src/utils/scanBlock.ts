// Flipkart and Myntra (Ethnic Junction and VB Export) parcels are packed in the
// separate Flipkart VMS application. The server decides (scanBlock on the order
// lookup, 422 on upload); the barcode's shape covers the moment it cannot answer.
// Same rule as server/src/scanRestriction.ts and station/src/Core/Rules.cs.

export const SCAN_BLOCK_MESSAGE =
  'Scanning Not Allowed: Flipkart and Myntra (EJ & VB) orders must be scanned using the Flipkart VMS application.';
export const SCAN_BLOCK_ALERT_MS = 6000;

export interface ScanBlock {
  marketplace: string;
  account: string | null;
  message: string;
  /** From the barcode's shape alone: enough to refuse a scan, never to drop a recording. */
  guessed?: boolean;
}

export function shapeScanBlock(code: string): ScanBlock | null {
  const marketplace = /^(FMP[A-Z0-9]{6,}|OD\d{18})$/.test(code) ? 'Flipkart'
    : /^MY[SE][A-Z0-9]{6,}$/.test(code) ? 'Myntra' : null;
  return marketplace ? { marketplace, account: null, message: SCAN_BLOCK_MESSAGE, guessed: true } : null;
}

export function parseScanBlock(raw: unknown): ScanBlock | null {
  const value = raw as { marketplace?: unknown; account?: unknown; message?: unknown } | null | undefined;
  if (!value || typeof value.marketplace !== 'string') return null;
  return {
    marketplace: value.marketplace,
    account: typeof value.account === 'string' ? value.account : null,
    message: typeof value.message === 'string' && value.message ? value.message : SCAN_BLOCK_MESSAGE,
  };
}

/** An upload the server refused for this rule: trying again cannot help. */
export function isRefusedUpload(error: unknown): boolean {
  return typeof error === 'string' && /Scanning Not Allowed|scan_blocked/.test(error);
}
