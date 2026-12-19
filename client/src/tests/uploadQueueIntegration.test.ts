import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addRecording, autoResumeFailedRecordings, claimRecordingForUpload, clearQueue,
  getAllRecordings, getPendingRecordings, initDB, markRecordingCompleted,
  markRecordingFailed, retryRecording, saveRecordingUploadAttemptToken, sortOldestFirst,
} from '../utils/videoQueue';
import { filterOwnedUploadRecords } from '../utils/uploadOwnership';
import { MAX_UPLOAD_ATTEMPTS, selectNextFifoRecord, UPLOAD_LEASE_MS } from '../utils/uploadRetryPolicy';
import { isTerminalUploadFailure, isUploadRetryWaiting } from '../utils/uploadQueueView';

const START = 1_800_000_000_000;
const identity = (user: number) => ({ email: `packer-${user}@test.invalid`, organizationId: 'org-a' });
async function enqueue(user: number, parcel: number) {
  const { email, organizationId } = identity(user);
  await addRecording({
    id: `${user}-${parcel}`, trackingId: `SYN-${user}-${parcel}`, packerId: email,
    organizationId, stationId: `PC-${user}`, timestamp: START + parcel,
    duration: 10, blob: new Blob([`video-${user}-${parcel}`], { type: 'video/webm' }),
  });
}
async function select(user: number) {
  return selectNextFifoRecord(sortOldestFirst(filterOwnedUploadRecords(await getPendingRecordings(), identity(user))));
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  await clearQueue();
});
afterEach(() => vi.useRealTimers());

describe('durable upload queue with real IndexedDB transactions', () => {
  it('runs ten independent user queues; PC-7 failures never block healthy work or other users', async () => {
    await Promise.all(Array.from({ length: 10 }, (_, user) => Promise.all([0, 1, 2].map((parcel) => enqueue(user, parcel)))));
    const failures = ['Network connection lost', 'Metadata request timed out', 'PC disconnected'];
    const successful: string[] = [];
    for (let round = 0; round < MAX_UPLOAD_ATTEMPTS; round++) {
      vi.setSystemTime(START + round * 60_000);
      await Promise.all(Array.from({ length: 10 }, async (_, user) => {
        while (true) {
          const next = await select(user);
          if (next.kind !== 'ready') break;
          expect(next.record.packerId).toBe(identity(user).email);
          expect(next.record.stationId).toBe(`PC-${user}`);
          const generation = await claimRecordingForUpload(next.record.id);
          expect(generation).not.toBeNull();
          if (user === 7 && next.record.id === '7-0') {
            expect(await markRecordingFailed(next.record.id, failures[round], generation!)).toBe(true);
          } else {
            expect(await markRecordingCompleted(next.record.id, generation!)).toBe(true);
            successful.push(next.record.id);
          }
        }
      }));
      // Even in the first round, both recordings behind PC-7's bad head finish.
      expect(successful).toContain('7-1');
      expect(successful).toContain('7-2');
    }
    const rows = await getAllRecordings();
    expect(rows.filter((row) => row.status === 'completed')).toHaveLength(29);
    expect(new Set(successful).size).toBe(29);
    const failed = rows.find((row) => row.id === '7-0')!;
    expect(failed.retryCount).toBe(3);
    expect(failed.failureHistory?.map((failure) => failure.error)).toEqual(failures);
    expect(failed.blob?.size).toBeGreaterThan(0);
    expect(failed.nextRetryAt).toBeUndefined();
    expect(isTerminalUploadFailure(failed)).toBe(true);
    expect(isUploadRetryWaiting(failed)).toBe(false);
    for (let wake = 0; wake < 5; wake++) {
      expect(await autoResumeFailedRecordings(identity(7).email, 'org-a')).toBe(0);
    }
    // A new parcel starts immediately after the third failure.
    await enqueue(7, 3);
    expect(await select(7)).toMatchObject({ kind: 'ready', record: { id: '7-3' } });
  });

  it('counts restarts/disconnects as failed attempts and does not lose the attempt fence', async () => {
    await enqueue(7, 0);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const generation = await claimRecordingForUpload('7-0');
      expect(generation).toBe(attempt);
      await saveRecordingUploadAttemptToken('7-0', generation!, `token-${attempt}`);
      vi.setSystemTime(Date.now() + UPLOAD_LEASE_MS + 1);
      expect(await autoResumeFailedRecordings(identity(7).email, 'org-a')).toBe(1);
      const row = (await getAllRecordings())[0];
      expect(row.retryCount).toBe(attempt);
      expect(row.uploadAttemptToken).toBe(`token-${attempt}`);
      expect(row.error).toContain('interrupted');
      vi.setSystemTime(Date.now() + 60_000);
    }
    expect(await select(7)).toEqual({ kind: 'empty' });
    expect(await retryRecording('7-0')).toBe(true);
    const retried = (await getAllRecordings())[0];
    expect(retried.retryCount).toBe(0);
    expect(retried.failureHistory).toHaveLength(3);
    expect(retried.blob?.size).toBeGreaterThan(0);
  });

  it('allows only one concurrent claim and fences a late completion after recovery', async () => {
    await enqueue(1, 0);
    const claims = await Promise.all([claimRecordingForUpload('1-0'), claimRecordingForUpload('1-0')]);
    expect(claims.filter((generation) => generation !== null)).toEqual([1]);
    vi.setSystemTime(START + UPLOAD_LEASE_MS + 1);
    await autoResumeFailedRecordings(identity(1).email, 'org-a');
    vi.setSystemTime(Date.now() + 60_000);
    expect(await claimRecordingForUpload('1-0')).toBe(2);
    expect(await markRecordingCompleted('1-0', 1)).toBe(false);
    expect(await markRecordingCompleted('1-0', 2)).toBe(true);
  });

  it('pins upload path and parcel details across retries to prevent duplicate objects', async () => {
    await enqueue(1, 0);
    const first = await claimRecordingForUpload('1-0');
    await saveRecordingUploadAttemptToken('1-0', first!, 'first', {
      storagePath: 'packing-videos/org-a/original/1-0.webm', orderId: 'original', marketplace: 'Test',
    });
    await markRecordingFailed('1-0', 'Metadata timed out after bytes completed', first!);
    vi.setSystemTime(START + 60_000);
    const next = await claimRecordingForUpload('1-0');
    await saveRecordingUploadAttemptToken('1-0', next!, 'next', {
      storagePath: 'packing-videos/org-a/changed/1-0.webm', orderId: 'changed', marketplace: 'Other',
    });
    const saved = (await getAllRecordings())[0];
    expect(saved.uploadStoragePath).toBe('packing-videos/org-a/original/1-0.webm');
    expect(saved.orderId).toBe('original');
    expect(saved.marketplace).toBe('Test');
  });

  it('keeps uploaded history bounded per user without evicting another user', async () => {
    const db = await initDB();
    const tx = db.transaction('recordings', 'readwrite');
    for (let index = 0; index < 1001; index++) {
      await tx.store.put({
        id: `done-${index}`, trackingId: `SYN-${index}`, status: 'completed', stationId: 'PC-1',
        packerId: index === 0 ? identity(2).email : identity(1).email, organizationId: 'org-a',
        timestamp: index, duration: 10, retryCount: 0, uploadProgress: 100,
      });
    }
    await tx.done;
    await enqueue(1, 0);
    const generation = await claimRecordingForUpload('1-0');
    await markRecordingCompleted('1-0', generation!);
    const rows = await getAllRecordings();
    expect(rows.filter((row) => row.packerId === identity(1).email)).toHaveLength(1000);
    expect(rows.find((row) => row.id === 'done-0')?.packerId).toBe(identity(2).email);
  });

  it('keeps empty files failed and does not reassign unscoped or other-tenant recordings', async () => {
    await enqueue(1, 0);
    await enqueue(1, 1);
    const db = await initDB();
    const row = (await getAllRecordings()).find((value) => value.id === '1-0')!;
    await db.put('recordings', { ...row, blob: new Blob([]), status: 'failed', error: 'Local video file is missing or empty' });
    expect(await autoResumeFailedRecordings(identity(1).email, 'org-a')).toBe(0);
    expect(await select(1)).toMatchObject({ kind: 'ready', record: { id: '1-1' } });
    expect(await retryRecording('1-0')).toBe(false);
    await db.put('recordings', { ...row, status: 'failed', organizationId: undefined });
    expect(await autoResumeFailedRecordings(identity(1).email, 'org-b')).toBe(0);
    expect((await db.get('recordings', '1-0'))?.organizationId).toBeUndefined();
  });
});
