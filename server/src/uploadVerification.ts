// The metadata POST may only point at the exact object this recording's
// upload wrote: same recording id in the file name, the size the client
// reports, and (for current clients) the uploader's Firebase uid. This keeps
// one recording from claiming another's bytes, and means the local copy is
// only deleted once the bytes are proven to be in Storage.

export interface StoredObjectMetadata {
  size?: string | number;
  md5Hash?: string;
  metadata?: Record<string, unknown> | null;
}

export type UploadObjectCheck =
  | { ok: true }
  | { ok: false; status: 400 | 409 | 503; error: string };

const RECORDING_FILE = /^[0-9a-f-]{36}\.(mp4|webm)$/i;

export function storagePathMatchesRecording(storagePath: unknown, recordingId: string): boolean {
  if (typeof storagePath !== 'string') return false;
  const name = storagePath.split('/').pop() || '';
  return RECORDING_FILE.test(name) && name.slice(0, 36).toLowerCase() === recordingId.toLowerCase();
}

export async function verifyUploadedObject(input: {
  storagePath: string;
  recordingId: string;
  sizeBytes: number;
  uploaderUid: string | null | undefined;
  /** Base64 MD5 of the station's file, from apps that send it. */
  md5?: string | null;
  getMetadata: () => Promise<StoredObjectMetadata | null>;
}): Promise<UploadObjectCheck> {
  if (!storagePathMatchesRecording(input.storagePath, input.recordingId)) {
    return { ok: false, status: 400, error: 'storagePath must name this recording' };
  }
  let meta: StoredObjectMetadata | null;
  try {
    meta = await input.getMetadata();
  } catch (err: any) {
    const code = Number(err?.code ?? err?.statusCode);
    if (code === 404) meta = null;
    else return { ok: false, status: 503, error: 'Could not confirm the uploaded video in storage; retry shortly' };
  }
  if (!meta) return { ok: false, status: 409, error: 'Uploaded video was not found in storage; upload it again' };
  if (Number(meta.size) !== input.sizeBytes) {
    return { ok: false, status: 409, error: 'Stored video size does not match this recording; upload it again' };
  }
  if (input.md5 && meta.md5Hash && meta.md5Hash !== input.md5) {
    return { ok: false, status: 409, error: 'Stored video is damaged; upload it again' };
  }
  const custom = meta.metadata || {};
  if (custom.recordingSessionId !== input.recordingId) {
    return { ok: false, status: 409, error: 'Stored video belongs to another recording' };
  }
  const storedUploader = typeof custom.uploaderUid === 'string' ? custom.uploaderUid : '';
  if (storedUploader && storedUploader !== input.uploaderUid) {
    return { ok: false, status: 409, error: 'Stored video was uploaded by another account' };
  }
  return { ok: true };
}
