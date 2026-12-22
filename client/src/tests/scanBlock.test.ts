import { afterEach, describe, expect, it, vi } from 'vitest';
import { isRefusedUpload, parseScanBlock, SCAN_BLOCK_MESSAGE, shapeScanBlock } from '../utils/scanBlock';
import { mergeRefreshedOrder, resolveOrderContext } from '../utils/orderContext';
import { isConnectivityFailure, MAX_UPLOAD_ATTEMPTS, planUploadFailure } from '../utils/uploadRetryPolicy';

const answer = (body: unknown, ok = true) => ({ ok, json: async () => body });
const vb = { code: 'scan_blocked', marketplace: 'Myntra', account: 'VB EXPORT', message: SCAN_BLOCK_MESSAGE };

afterEach(() => vi.unstubAllGlobals());

describe('refused parcels in the web app', () => {
  it('knows the barcode shapes when the server cannot answer', () => {
    expect(shapeScanBlock('FMPP1234567890')?.marketplace).toBe('Flipkart');
    expect(shapeScanBlock('OD123456789012345678')?.marketplace).toBe('Flipkart');
    expect(shapeScanBlock('MYSC123456789')?.marketplace).toBe('Myntra');
    expect(shapeScanBlock('SF1234567890')).toBeNull();
  });

  it.each([['Flipkart', 'ETHNIC JUNCTION'], ['Myntra', 'ETHNIC JUNCTION'], ['Myntra', 'VB EXPORT']])(
    'takes the server answer for %s (%s)', async (marketplace, account) => {
      vi.stubGlobal('fetch', vi.fn(async () => answer({ scanBlock: { ...vb, marketplace, account }, trackingId: 'SF1234567890' })));
      const ctx = await resolveOrderContext('SF1234567890', 'http://api', 't');
      expect(ctx.scanBlock).toEqual({ marketplace, account, message: SCAN_BLOCK_MESSAGE });
    });

  it('lets the server clear a barcode that only looks like Flipkart', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer({ scanBlock: null, trackingId: 'FMPP1234567890', marketplace: 'Amazon' })));
    expect((await resolveOrderContext('FMPP1234567890', 'http://api', 't')).scanBlock).toBeUndefined();
  });

  it('keeps the refusal from the fallback lookup and when offline', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(answer({}, false))
      .mockResolvedValueOnce(answer({ mapping: null, scanBlock: vb })));
    expect((await resolveOrderContext('SF1234567890', 'http://api', 't')).scanBlock?.account).toBe('VB EXPORT');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect((await resolveOrderContext('FMPP1234567890', 'http://api', 't')).scanBlock?.marketplace).toBe('Flipkart');
    expect((await resolveOrderContext('SF1234567890', 'http://api', 't')).scanBlock).toBeUndefined();
  });

  it('acts on a refusal that only shows up on a later re-check', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer({ scanBlock: null, trackingId: 'SF1234567890' })));
    const before = await resolveOrderContext('SF1234567890', 'http://api', 't');
    const after = { ...before, scanBlock: parseScanBlock(vb)! };
    expect(mergeRefreshedOrder(before, after)).toBe(after);
  });

  it('never ends a recording on a shape guess left by a failed re-check', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer({ scanBlock: null, trackingId: 'FMPP1234567890', marketplace: 'Amazon' })));
    const recording = await resolveOrderContext('FMPP1234567890', 'http://api', 't');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    const failed = await resolveOrderContext('FMPP1234567890', 'http://api', 't');
    expect(failed.scanBlock?.guessed).toBe(true);
    expect(mergeRefreshedOrder(recording, failed)).toBe(recording);
  });

  it('stops retrying an upload the server refused, and does not revive it', () => {
    const error = `Backend metadata status 422: ${SCAN_BLOCK_MESSAGE}`;
    expect(isRefusedUpload(error)).toBe(true);
    expect(isConnectivityFailure(error)).toBe(false);
    const plan = planUploadFailure({ status: 'uploading', retryCount: 0, uploadProgress: 0 }, error);
    expect(plan.retryCount).toBe(MAX_UPLOAD_ATTEMPTS);
    expect(plan.nextRetryAt).toBeUndefined();
  });
});
