import { describe, expect, it } from 'vitest';
import { storagePathMatchesRecording, verifyUploadedObject } from '../uploadVerification';

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PATH = `packing-videos/org/2026/10/1/ORDER1/${ID}.mp4`;

function check(overrides: Partial<Parameters<typeof verifyUploadedObject>[0]> = {}) {
  return verifyUploadedObject({
    storagePath: PATH,
    recordingId: ID,
    sizeBytes: 1234,
    uploaderUid: 'uid-1',
    getMetadata: async () => ({ size: '1234', metadata: { recordingSessionId: ID, uploaderUid: 'uid-1' } }),
    ...overrides,
  });
}

describe('upload object verification', () => {
  it('accepts the exact object written for this recording', async () => {
    await expect(check()).resolves.toEqual({ ok: true });
  });

  it('accepts objects from older clients without an uploader uid', async () => {
    await expect(check({ getMetadata: async () => ({ size: 1234, metadata: { recordingSessionId: ID } }) })).resolves.toEqual({ ok: true });
  });

  it("rejects a path naming another recording's object", async () => {
    expect(storagePathMatchesRecording(`packing-videos/org/x/${OTHER}.mp4`, ID)).toBe(false);
    expect(storagePathMatchesRecording(`packing-videos/org/x/${ID}.exe`, ID)).toBe(false);
    await expect(check({ storagePath: `packing-videos/org/x/${OTHER}.mp4` })).resolves.toMatchObject({ ok: false, status: 400 });
  });

  it('rejects missing objects, wrong sizes, other recordings and other uploaders', async () => {
    await expect(check({ getMetadata: async () => null })).resolves.toMatchObject({ ok: false, status: 409 });
    await expect(check({ getMetadata: async () => { throw Object.assign(new Error('nf'), { code: 404 }); } })).resolves.toMatchObject({ ok: false, status: 409 });
    await expect(check({ sizeBytes: 99 })).resolves.toMatchObject({ ok: false, status: 409 });
    await expect(check({ getMetadata: async () => ({ size: 1234, metadata: { recordingSessionId: OTHER } }) })).resolves.toMatchObject({ ok: false, status: 409 });
    await expect(check({ uploaderUid: 'uid-2' })).resolves.toMatchObject({ ok: false, status: 409 });
  });

  it('asks for a retry when Storage cannot be reached', async () => {
    await expect(check({ getMetadata: async () => { throw Object.assign(new Error('down'), { code: 503 }); } })).resolves.toMatchObject({ ok: false, status: 503 });
  });

  it('rejects a stored file whose MD5 differs from the station copy', async () => {
    const meta = async () => ({ size: '1234', md5Hash: 'rL0Y20zC+Fzt72VPzMSk2A==', metadata: { recordingSessionId: ID } });
    await expect(check({ getMetadata: meta, md5: 'rL0Y20zC+Fzt72VPzMSk2A==' })).resolves.toEqual({ ok: true });
    await expect(check({ getMetadata: meta, md5: 'XUFAKrxLKna5cZ2REBfFkg==' })).resolves.toMatchObject({ ok: false, status: 409 });
    await expect(check({ getMetadata: meta })).resolves.toEqual({ ok: true });
  });
});
