import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initDB, addRecording } from '../utils/videoQueue';
import { flushPackingEvidence, queueItemTick, queuePhoto, type EvidenceSession } from '../utils/packingEvidence';

const session: EvidenceSession = {
  recordingId: 'rec-1',
  trackingId: 'SF123456789',
  startedAt: 1_000_000,
  packerId: 'packer@example.test',
  organizationId: 'org-1',
};
const config = { apiUrl: 'http://api.test', token: 't', email: 'packer@example.test', organizationId: 'org-1' };
const item = { lineIndex: 0, sku: 'SKU-1', quantity: 2, verified: true };
const ok = () => Promise.resolve(new Response('{}', { status: 200 }));
const count = async () => (await initDB()).count('packing_evidence');

beforeEach(async () => {
  const db = await initDB();
  await db.clear('packing_evidence');
  await db.clear('recordings');
});

describe('packing evidence queue', () => {
  it('keeps the offset into the recording and sends ticks together', async () => {
    const entry = await queueItemTick(session, item, 1_004_500);
    await queueItemTick(session, { ...item, lineIndex: 1 }, 1_006_000);
    expect(entry.offsetMs).toBe(4500);
    const send = vi.fn(ok);
    await flushPackingEvidence(config, () => true, send);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://api.test/api/recordings/rec-1/item-events');
    expect(JSON.parse(String(init.body)).events).toHaveLength(2);
    expect(await count()).toBe(0);
  });

  it('waits until the video itself has uploaded', async () => {
    await addRecording({
      id: 'rec-1', trackingId: 'SF123456789', stationId: 'S1', packerId: session.packerId,
      organizationId: 'org-1', blob: new Blob(['x'.repeat(2000)], { type: 'video/webm' }), timestamp: 1_000_000, duration: 5,
    });
    await queuePhoto(session, new Blob(['jpg'], { type: 'image/jpeg' }));
    const send = vi.fn(ok);
    await flushPackingEvidence(config, () => true, send);
    expect(send).not.toHaveBeenCalled();
    expect(await count()).toBe(1);
  });

  it('keeps entries through network and server errors, with backoff', async () => {
    await queuePhoto(session, new Blob(['jpg']));
    await flushPackingEvidence(config, () => true, () => Promise.reject(new Error('offline')), () => 2_000_000);
    const [kept] = await (await initDB()).getAll('packing_evidence');
    expect(kept.attempts).toBe(1);
    expect(kept.nextRetryAt).toBeGreaterThan(2_000_000);
    const send = vi.fn(ok);
    await flushPackingEvidence(config, () => true, send, () => 2_000_001);
    expect(send).not.toHaveBeenCalled();
    await flushPackingEvidence(config, () => true, send, () => kept.nextRetryAt!);
    expect(await count()).toBe(0);
  });

  it('never drops evidence because a server has no such route yet', async () => {
    await queueItemTick(session, item, 1_001_000);
    await flushPackingEvidence(config, () => true, () => Promise.resolve(new Response('{}', { status: 404 })), () => 9e12);
    expect(await count()).toBe(1);
  });

  it('drops a permanently rejected entry and reports an expired login', async () => {
    await queuePhoto(session, new Blob(['jpg']));
    expect(await flushPackingEvidence(config, () => true, () => Promise.resolve(new Response('{}', { status: 401 })))).toBe('auth');
    expect(await count()).toBe(1);
    await flushPackingEvidence(config, () => true, () => Promise.resolve(new Response('{"error":"too big"}', { status: 413 })));
    expect(await count()).toBe(0);
  });

  it("never sends another account's evidence", async () => {
    await queueItemTick(session, item);
    const send = vi.fn(ok);
    await flushPackingEvidence({ ...config, email: 'other@example.test' }, () => true, send);
    expect(send).not.toHaveBeenCalled();
  });
});
