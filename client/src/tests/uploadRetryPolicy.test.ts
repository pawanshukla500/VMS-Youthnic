import { describe, expect, it } from 'vitest';
import { getNextRetryState, getRetryDelayMs, MAX_RETRY_DELAY_MS, ownsUploadLease, planAdminRetryCommand, planUploadClaim, planUploadFailure, resetForAdminRetry, selectNextFifoRecord, shouldAutoRetry, UPLOAD_LEASE_MS } from '../utils/uploadRetryPolicy';

describe('automatic video upload retry policy', () => {
  it('backs off exponentially with bounded jitter and a five-minute base cap', () => {
    const midpoint = () => 0.5;
    expect(getRetryDelayMs(1, midpoint)).toBe(10_000);
    expect(getRetryDelayMs(2, midpoint)).toBe(20_000);
    expect(getRetryDelayMs(3, midpoint)).toBe(40_000);
    expect(getRetryDelayMs(4, midpoint)).toBe(80_000);
    expect(getRetryDelayMs(5, midpoint)).toBe(160_000);
    expect(getRetryDelayMs(6, midpoint)).toBe(300_000);
    expect(getRetryDelayMs(20, midpoint)).toBe(300_000);
    expect(getRetryDelayMs(1, () => 0)).toBe(8_000);
    expect(getRetryDelayMs(6, () => 1)).toBe(MAX_RETRY_DELAY_MS);
    expect(MAX_RETRY_DELAY_MS).toBe(6 * 60 * 1000);
  });

  it('persists the next retry deadline with the incremented retry count', () => {
    expect(getNextRetryState(0, 1_000, () => 0.5)).toEqual({ retryCount: 1, nextRetryAt: 11_000 });
    expect(getNextRetryState(20, 1_000, () => 0.5)).toEqual({ retryCount: 21, nextRetryAt: 301_000 });
  });

  it('never automatically retries terminal or legacy high-failure rows', () => {
    const now = 1_800_000_000_000;
    expect(shouldAutoRetry('failed', 20, now - 1, now)).toBe(false);
    expect(shouldAutoRetry('failed', 3, undefined, now)).toBe(false);
    expect(planUploadClaim({ status: 'failed', retryCount: 3, uploadProgress: 0 }, now).kind).toBe('blocked');
  });

  it('waits until the persisted next retry time', () => {
    const now = 1_800_000_000_000;
    expect(shouldAutoRetry('failed', 2, now + 1, now)).toBe(false);
    expect(shouldAutoRetry('failed', 2, undefined, now)).toBe(true);
  });

  it('does not retry an upload with a live lease and makes an expired lease eligible for recovery', () => {
    const now = 1_800_000_000_000;
    expect(shouldAutoRetry('uploading', 0, undefined, now, now + 1)).toBe(false);
    expect(shouldAutoRetry('uploading', 0, undefined, now, now - 1)).toBe(true);
    expect(shouldAutoRetry('uploading', 0, undefined, now)).toBe(true);
  });

  it('schedules exponential backoff after recovering a crashed upload', () => {
    const now = 1_800_000_000_000;
    expect(planUploadClaim({
      status: 'uploading', retryCount: 1, uploadProgress: 51,
      uploadLeaseUntil: now - 1, error: 'old attempt',
    }, now, () => 0.5)).toEqual({
      kind: 'retry-scheduled',
      changes: {
        status: 'failed', retryCount: 2,
        uploadLeaseUntil: undefined, nextRetryAt: now + 20_000,
        error: 'Previous upload was interrupted',
        failedAt: now,
        failureHistory: [{ at: now, attempt: 2, error: 'Previous upload was interrupted' }],
      },
    });
  });

  it('atomically claims a due pending row with a bounded upload lease', () => {
    const now = 1_800_000_000_000;
    expect(planUploadClaim({ status: 'pending', retryCount: 0, uploadProgress: 0 }, now)).toEqual({
      kind: 'claim',
      changes: {
        status: 'uploading', uploadProgress: 0,
        uploadLeaseUntil: now + UPLOAD_LEASE_MS, uploadLeaseGeneration: 1, nextRetryAt: undefined,
      },
    });
  });

  it('makes the third failure terminal and persists its reason atomically', () => {
    const now = 1_800_000_000_000;
    expect(planUploadFailure({
      status: 'uploading', retryCount: 2, uploadProgress: 72, uploadLeaseUntil: now + 50_000,
    }, 'network failure', now, () => 0.5)).toEqual({
      status: 'failed', retryCount: 3, nextRetryAt: undefined,
      uploadLeaseUntil: undefined, error: 'network failure',
      failedAt: now,
      failureHistory: [{ at: now, attempt: 3, error: 'network failure' }],
    });
  });

  it('resets a remote-retry row but preserves its local video bytes', () => {
    const blob = { marker: 'video-bytes' };
    const retried = resetForAdminRetry({
      id: 'recording-id', status: 'failed' as const, retryCount: 25, nextRetryAt: 9_000,
      uploadProgress: 77, error: 'offline', blob,
    });
    expect(retried).toMatchObject({ status: 'pending', retryCount: 0, uploadProgress: 0, blob });
    expect(retried?.error).toBeUndefined();
    expect(retried?.nextRetryAt).toBeUndefined();
    expect(resetForAdminRetry({ status: 'completed' as const, retryCount: 0, uploadProgress: 100 })).toBeNull();
  });

  it('does not reset backoff when the same admin command is delivered again', () => {
    const record = {
      status: 'failed' as const, retryCount: 5, uploadProgress: 63, nextRetryAt: 9_000,
      uploadLeaseUntil: 10_000, error: 'network', lastAppliedRetryCommandId: 'command-a',
      blob: new Blob(['video-bytes'], { type: 'video/webm' }),
    };
    expect(planAdminRetryCommand(record, 'command-a')).toEqual({
      available: true, applied: false, changes: {},
    });
  });

  it('applies a new admin command once while preserving local video bytes', () => {
    const record = {
      status: 'failed' as const, retryCount: 5, uploadProgress: 63, nextRetryAt: 9_000,
      uploadLeaseUntil: 10_000, error: 'network', lastAppliedRetryCommandId: 'command-a',
      blob: new Blob(['video-bytes'], { type: 'video/webm' }),
    };
    expect(planAdminRetryCommand(record, 'command-b')).toEqual({
      available: true,
      applied: true,
      changes: {
        status: 'pending', retryCount: 0, uploadProgress: 0,
        nextRetryAt: undefined, uploadLeaseUntil: undefined, error: undefined,
        lastAppliedRetryCommandId: 'command-b',
      },
    });
  });

  it('does not reset an upload while another active lease is still valid', () => {
    const now = 1_800_000_000_000;
    expect(planAdminRetryCommand({
      status: 'uploading', retryCount: 3, uploadProgress: 65,
      uploadLeaseUntil: now + 60_000,
      blob: new Blob(['video-bytes'], { type: 'video/webm' }),
    }, 'command-a', now)).toEqual({
      available: true, applied: false, changes: {},
    });
  });

  it('does not retry a completed recording', () => {
    expect(shouldAutoRetry('completed', 0, undefined, 100)).toBe(false);
  });

  it('fences a resumed upload attempt after a newer lease generation takes ownership', () => {
    const now = 1_800_000_000_000;
    const current = { status: 'uploading' as const, uploadLeaseUntil: now + 1_000, uploadLeaseGeneration: 2 };
    expect(ownsUploadLease(current, 1, now)).toBe(false);
    expect(ownsUploadLease(current, 2, now)).toBe(true);
    expect(ownsUploadLease({ ...current, uploadLeaseUntil: now }, 2, now)).toBe(false);
  });

  it('reports an admin retry unavailable when the source row has no usable video bytes', () => {
    expect(planAdminRetryCommand({
      status: 'failed', retryCount: 4, uploadProgress: 0, blob: undefined,
    }, 'command-a')).toEqual({ available: false, applied: false, changes: {} });
    expect(planAdminRetryCommand({
      status: 'failed', retryCount: 4, uploadProgress: 0, blob: new Blob([]),
    }, 'command-b')).toEqual({ available: false, applied: false, changes: {} });
  });

  it('selects oldest eligible work without letting backoff, terminal or missing rows block it', () => {
    const now = 1_800_000_000_000;
    const blob = new Blob(['video-bytes'], { type: 'video/mp4' });

    // Oldest pending record always wins over newer pending records.
    const pendingFirst = selectNextFifoRecord([
      { id: 'rec-old', status: 'pending', timestamp: 100, retryCount: 0, blob },
      { id: 'rec-new', status: 'pending', timestamp: 200, retryCount: 0, blob },
    ], now);
    expect(pendingFirst).toMatchObject({ kind: 'ready', record: { id: 'rec-old' } });

    // Active upload lease at the oldest position holds newer rows instead of uploading out of order.
    const activeHead = selectNextFifoRecord([
      { id: 'rec-old', status: 'uploading', timestamp: 100, uploadLeaseUntil: now + 30_000, blob },
      { id: 'rec-new', status: 'pending', timestamp: 200, retryCount: 0, blob },
    ], now);
    expect(activeHead.kind).toBe('wait');

    // Backoff only delays its own recording.
    const transientBackoffHead = selectNextFifoRecord([
      { id: 'rec-old', status: 'failed', timestamp: 100, retryCount: 1, nextRetryAt: now + 5_000, blob },
      { id: 'rec-new', status: 'pending', timestamp: 200, retryCount: 0, blob },
    ], now);
    expect(transientBackoffHead).toMatchObject({ kind: 'ready', record: { id: 'rec-new' } });

    // Exhausted legacy rows remain saved, but leave the active queue.
    const persistentHead = selectNextFifoRecord([
      { id: 'rec-old', status: 'failed', timestamp: 100, retryCount: 25, nextRetryAt: now + 30_000, blob },
      { id: 'rec-new', status: 'pending', timestamp: 200, retryCount: 0, blob },
    ], now);
    expect(persistentHead).toMatchObject({ kind: 'ready', record: { id: 'rec-new' } });

    // Missing/corrupt bytes cannot block newer uploads.
    const corruptHead = selectNextFifoRecord([
      { id: 'rec-corrupt', status: 'failed', timestamp: 50, retryCount: 0, nextRetryAt: now + 10_000, blob: new Blob([]) },
      { id: 'rec-valid', status: 'pending', timestamp: 100, retryCount: 0, blob },
    ], now);
    expect(corruptHead).toMatchObject({ kind: 'ready', record: { id: 'rec-valid' } });
  });

  it('wakes at the earliest backoff when no other recording is ready', () => {
    expect(selectNextFifoRecord([
      { status: 'failed', timestamp: 1, retryCount: 1, nextRetryAt: 9000 },
      { status: 'failed', timestamp: 2, retryCount: 2, nextRetryAt: 6000 },
    ], 1000)).toMatchObject({ kind: 'wait', waitMs: 5000 });
    expect(selectNextFifoRecord([{ status: 'failed', timestamp: 1, retryCount: 3 }])).toEqual({ kind: 'empty' });
  });
});
