// Still photos and item-wise verification ticks for the parcel being packed.
//
// Each one is written to IndexedDB the moment it happens (so it survives a
// crash, a restart or a day offline) and is sent after the recording's video
// metadata is saved on the server. A tick made after the video already
// uploaded still arrives: it is its own queue entry.
import { initDB, getPendingRecordings, getActiveRecordings, type PackingEvidence } from './videoQueue';
import { buildWatermarkLines, drawWatermark, formatWatermarkTime } from './watermarkOverlay';
import { toServerTime } from './serverClock';
import { filterOwnedUploadRecords } from './uploadOwnership';
import { fetchWithTimeout } from './uploadTimeout';

export type { PackingEvidence } from './videoQueue';

export const MAX_PHOTOS_PER_RECORDING = 12;
const MAX_RETRY_MS = 10 * 60 * 1000;
// A recording the server still does not know after this long was discarded.
const ORPHAN_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const PERMANENT_STATUSES = new Set([400, 409, 413, 415]);

export interface EvidenceSession {
  recordingId: string;
  trackingId: string;
  startedAt: number;
  packerId: string;
  organizationId?: string;
}

function newId(): string {
  return crypto.randomUUID();
}

function baseEntry(session: EvidenceSession, at: number) {
  return {
    id: newId(),
    recordingId: session.recordingId,
    packerId: session.packerId,
    organizationId: session.organizationId,
    // Stored in server time like the video's stamp; the offset is a plain difference.
    at: toServerTime(at),
    offsetMs: Math.max(0, at - session.startedAt),
    attempts: 0,
  };
}

export async function queueItemTick(
  session: EvidenceSession,
  item: NonNullable<PackingEvidence['item']>,
  at = Date.now(),
): Promise<PackingEvidence> {
  const entry: PackingEvidence = { ...baseEntry(session, at), kind: 'item', item };
  await (await initDB()).put('packing_evidence', entry);
  return entry;
}

/** Drop the ticks and photos of a recording that is not going to be kept. */
export async function discardEvidence(recordingId: string): Promise<void> {
  const db = await initDB();
  const all = await db.getAll('packing_evidence');
  await Promise.all(all.filter((entry) => entry.recordingId === recordingId).map((entry) => db.delete('packing_evidence', entry.id)));
}

export async function countQueuedPhotos(recordingId: string): Promise<number> {
  const all = await (await initDB()).getAll('packing_evidence');
  return all.filter((entry) => entry.recordingId === recordingId && entry.kind === 'image').length;
}

export async function queuePhoto(session: EvidenceSession, blob: Blob, at = Date.now()): Promise<PackingEvidence> {
  const entry: PackingEvidence = { ...baseEntry(session, at), kind: 'image', blob };
  await (await initDB()).put('packing_evidence', entry);
  return entry;
}

/** Full-resolution JPEG of the current camera frame, tagged like the video. */
export async function capturePhoto(
  video: HTMLVideoElement,
  tag: { stationId: string; stationName?: string | null; trackingId: string },
): Promise<Blob | null> {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!width || !height) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, width, height);
  const lines = buildWatermarkLines({ ...tag, stationName: tag.stationName ?? null, time: formatWatermarkTime(new Date(toServerTime(Date.now()))) });
  drawWatermark(ctx, width, lines, { label: 'Inter, sans-serif', mono: '"JetBrains Mono", monospace' });
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
}

export interface FlushConfig {
  apiUrl: string;
  token: string;
  email: string;
  organizationId: string;
}

export type FlushResult = 'idle' | 'auth' | 'done';

export function evidenceRetryDelay(attempts: number): number {
  return Math.min(MAX_RETRY_MS, 5000 * 2 ** Math.min(attempts, 10));
}

export async function flushPackingEvidence(
  config: FlushConfig,
  stillCurrent: () => boolean = () => true,
  send: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetchWithTimeout(url, init, 30_000),
  now: () => number = Date.now,
): Promise<FlushResult> {
  const db = await initDB();
  const owned = filterOwnedUploadRecords(await db.getAll('packing_evidence'), {
    email: config.email,
    organizationId: config.organizationId,
  });
  if (owned.length === 0) return 'idle';
  // A video still recording, saving or uploading has no server row yet.
  const waiting = new Set([
    ...(await getPendingRecordings()).map((record) => record.id),
    ...(await getActiveRecordings()).map((record) => record.id),
  ]);
  const due = owned
    .filter((entry) => !waiting.has(entry.recordingId) && (entry.nextRetryAt || 0) <= now())
    .sort((a, b) => a.at - b.at);

  // Item ticks travel together per recording; photos one at a time.
  const batches = new Map<string, PackingEvidence[]>();
  for (const entry of due) {
    const key = entry.kind === 'item' ? `item:${entry.recordingId}` : entry.id;
    const batch = batches.get(key) || [];
    if (batch.length < 100) batches.set(key, [...batch, entry]);
  }

  const headers = { Authorization: `Bearer ${config.token}` };
  for (const batch of batches.values()) {
    if (!stillCurrent()) return 'idle';
    const first = batch[0];
    const base = `${config.apiUrl}/api/recordings/${encodeURIComponent(first.recordingId)}`;
    let request: [string, RequestInit];
    if (first.kind === 'item') {
      request = [`${base}/item-events`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          events: batch.map((entry) => ({ id: entry.id, at: entry.at, offsetMs: entry.offsetMs, ...entry.item })),
        }),
      }];
    } else {
      const form = new FormData();
      form.append('file', first.blob as Blob, `${first.id}.jpg`);
      request = [`${base}/images?imageId=${first.id}&capturedAt=${first.at}&offsetMs=${first.offsetMs}`, {
        method: 'POST',
        headers,
        body: form,
      }];
    }

    let status = 0;
    let code = '';
    let message = '';
    try {
      const response = await send(...request);
      status = response.status;
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string; code?: string };
        code = body.code || '';
        message = body.error || `HTTP ${status}`;
      }
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }

    if (status === 401 || status === 403) return 'auth';
    const sent = status >= 200 && status < 300;
    const rejected = PERMANENT_STATUSES.has(status);
    const orphaned = code === 'recording_not_found' && toServerTime(now()) - first.at > ORPHAN_AFTER_MS;
    for (const entry of batch) {
      if (sent || rejected || orphaned) {
        await db.delete('packing_evidence', entry.id);
      } else {
        const attempts = entry.attempts + 1;
        await db.put('packing_evidence', {
          ...entry,
          attempts,
          nextRetryAt: now() + evidenceRetryDelay(attempts),
          lastError: message.slice(0, 300),
        });
      }
    }
    if (rejected || orphaned) {
      console.warn(`[evidence] dropped ${batch.length} ${first.kind} entr(y/ies) for ${first.recordingId}: ${message}`);
    } else if (!sent) {
      console.warn(`[evidence] ${first.kind} upload for ${first.recordingId} will retry: ${message}`);
      if (status === 0) break; // network down: the next tick tries again
    }
  }
  return 'done';
}
