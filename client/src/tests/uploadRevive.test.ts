import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { addRecording, initDB, reviveConnectivityFailures } from '../utils/videoQueue';
import { isConnectivityFailure } from '../utils/uploadRetryPolicy';

const exhausted = async (id: string, error: string, failedAt = 1000) => {
  await addRecording({
    id, trackingId: 'SF123456789', stationId: 'S1', packerId: 'p@example.test', organizationId: 'org-1',
    blob: new Blob(['x'.repeat(2000)], { type: 'video/webm' }), timestamp: 1, duration: 5,
  });
  const db = await initDB();
  await db.put('recordings', { ...(await db.get('recordings', id))!, status: 'failed', retryCount: 3, error, failedAt });
};
const statusOf = async (id: string) => (await (await initDB()).get('recordings', id))!.status;

beforeEach(async () => { await (await initDB()).clear('recordings'); });

describe('uploads that ran out of attempts while the server was down', () => {
  it('are re-queued when the server answers after an outage', async () => {
    await exhausted('a', 'Failed to fetch');
    expect(await reviveConnectivityFailures('p@example.test', 'org-1', true, 2000)).toBe(1);
    expect(await statusOf('a')).toBe('pending');
  });
  it('wait for the cool-down when no outage was seen', async () => {
    await exhausted('a', 'Firebase storage upload failed: storage/retry-limit-exceeded', 1000);
    expect(await reviveConnectivityFailures('p@example.test', 'org-1', false, 2000)).toBe(0);
    expect(await reviveConnectivityFailures('p@example.test', 'org-1', false, 1000 + 11 * 60_000)).toBe(1);
  });
  it('stay failed when the server rejected them, or for another account', async () => {
    await exhausted('a', 'Backend metadata status 400: height below MIN_RECORDING_HEIGHT (720)');
    await exhausted('b', 'Failed to fetch');
    expect(await reviveConnectivityFailures('other@example.test', 'org-1', true)).toBe(0);
    expect(await reviveConnectivityFailures('p@example.test', 'org-1', true)).toBe(1);
    expect(await statusOf('a')).toBe('failed');
    expect(isConnectivityFailure('Local video file is missing or empty')).toBe(false);
  });
});
