import { openDB, DBSchema, IDBPDatabase } from 'idb';
import type { RecordingStats } from './watermarkOverlay';
import { isUsableVideoBlob, MAX_UPLOAD_ATTEMPTS, ownsUploadLease, planAdminRetryCommand, isConnectivityFailure, CONNECTIVITY_REVIVE_AFTER_MS, planUploadClaim, planUploadFailure, shouldAutoRetry, UPLOAD_LEASE_MS } from './uploadRetryPolicy';

// Recording quality floor: 720p minimum, 1080p target. Bitrate is set for
// legible 1080p packing footage (labels/barcodes must stay readable).
export const MIN_RECORDING_HEIGHT = 720;
// Resolution→bitrate table (PR-13). 4 Mbps target for 1080p / 6 Mbps for
// 2K / 8 Mbps for 4K. Floor 1.15 Mbps so the encoder never falls below the
// MIN_RECORDING_HEIGHT minimum quality line. `pickRecordingBitrate()` is the
// single source of truth — both the MediaRecorder and the upload worker
// call it once the actual output dimensions are known.
export const RECORDING_BITRATE_TABLE = [
  { minPixels: 8_000_000, bps: 8_000_000 }, // 4K target (~30 MB/min)
  { minPixels: 3_500_000, bps: 4_000_000 }, // 2K target (~15 MB/min)
  { minPixels: 2_000_000, bps: 4_000_000 }, // 1080p target (~15 MB/min)
  { minPixels: 900_000,   bps: 2_000_000 }, // 720p floor
];
export const FALLBACK_BITRATE_BPS = 1_150_000;
export function pickRecordingBitrate(width = 2560, height = 1440): number {
  const pixels = (Number(width) || 0) * (Number(height) || 0);
  for (const row of RECORDING_BITRATE_TABLE) {
    if (pixels >= row.minPixels) return row.bps;
  }
  return FALLBACK_BITRATE_BPS;
}
// Legacy alias for callers / tests that still reference the constant.
export const VIDEO_BITRATE_BPS = pickRecordingBitrate();

export interface VMSDB extends DBSchema {
  recordings: {
    key: string;
    value: {
      id: string;
      trackingId: string;
      blob?: Blob;
      timestamp: number;
      duration: number;
      stationId: string;
      packerId: string;
      organizationId?: string;
      orderId?: string;
      marketplace?: string;
      width?: number;
      height?: number;
      fps?: number;
      videoBitrate?: number;
      // Frame timing of the recording (sent with the upload; lag diagnosis).
      recordingStats?: RecordingStats;
      status: 'pending' | 'uploading' | 'completed' | 'failed';
      retryCount: number;
      nextRetryAt?: number;
      uploadLeaseUntil?: number;
      uploadLeaseGeneration?: number;
      uploadAttemptToken?: string;
      uploadStoragePath?: string;
      lastAppliedRetryCommandId?: string;
      uploadProgress: number;
      sizeBytes?: number;
      completedAt?: number;
      error?: string;
      failedAt?: number;
      failureHistory?: { at: number; attempt: number; error: string }[];
    };
    indexes: { 'by-status': string };
  };
  active_recording: {
    key: string;
    value: {
      id: string;
      trackingId: string;
      stationId: string;
      packerId: string;
      organizationId?: string;
      orderId?: string;
      marketplace?: string;
      mimeType?: string;
      // Legacy (DB v3): chunks lived inside this record and every append
      // rewrote all of them. New sessions keep this empty and store chunks
      // in `recording_chunks`; old sessions are still read for recovery.
      chunks: BlobPart[];
      scannedTrackingId?: string;
      startTimestamp: number;
    }
  };
  recording_chunks: {
    key: [string, number];
    value: {
      sessionId: string;
      seq: number;
      blob: Blob;
    };
  };
  // v5: photos and item ticks waiting to follow their video to the server.
  packing_evidence: {
    key: string;
    value: PackingEvidence;
  };
}

export interface PackingEvidence {
  id: string;
  recordingId: string;
  kind: 'image' | 'item';
  packerId: string;
  organizationId?: string;
  at: number;
  offsetMs: number;
  blob?: Blob;
  item?: { lineIndex: number; sku: string; title?: string; quantity: number; verified: boolean };
  attempts: number;
  nextRetryAt?: number;
  lastError?: string;
}

let dbPromise: Promise<IDBPDatabase<VMSDB>> | undefined;

// Raised when another VMS tab on an older build holds the database open
// and blocks the upgrade (the packing page shows "close other VMS tabs").
export const DB_BLOCKED_EVENT = 'vms-db-blocked';
const DB_OPEN_TIMEOUT_MS = 8000;

export function initDB() {
  if (!dbPromise) {
    const opening = openDB<VMSDB>('vms-database', 5, {
      blocked() {
        // An older tab still has v3 open: ask the packer to close it.
        try { window.dispatchEvent(new CustomEvent(DB_BLOCKED_EVENT)); } catch { /* worker */ }
      },
      blocking() {
        // A newer build opened elsewhere: step aside so it can upgrade; the
        // next call here reopens at the new version.
        void opening.then((db) => db.close()).catch(() => undefined);
        dbPromise = undefined;
      },
      terminated() {
        dbPromise = undefined;
      },
      upgrade(db) {
        if (!db.objectStoreNames.contains('recordings')) {
          const store = db.createObjectStore('recordings', { keyPath: 'id' });
          store.createIndex('by-status', 'status');
        }
        if (!db.objectStoreNames.contains('active_recording')) {
          db.createObjectStore('active_recording', { keyPath: 'id' });
        }
        // v4: one small record per 2-second chunk (append = one write).
        if (!db.objectStoreNames.contains('recording_chunks')) {
          db.createObjectStore('recording_chunks', { keyPath: ['sessionId', 'seq'] });
        }
        if (!db.objectStoreNames.contains('packing_evidence')) {
          db.createObjectStore('packing_evidence', { keyPath: 'id' });
        }
      },
    });
    // Never hang a scan forever on a blocked upgrade.
    dbPromise = Promise.race([
      opening,
      new Promise<never>((_, reject) => setTimeout(
        () => reject(new Error('Browser storage is busy: close other VMS tabs or windows and try again')),
        DB_OPEN_TIMEOUT_MS
      )),
    ]).catch((err) => {
      dbPromise = undefined;
      throw err;
    });
  }
  return dbPromise;
}

// Ask the browser to keep our storage on disk (no silent eviction after a
// crash, reboot, or OS disk-pressure cleanup — critical on Chromebooks and
// shared packing PCs). Returns true when persistent storage is granted.
export async function ensurePersistentStorage(): Promise<boolean> {
  try {
    if (navigator.storage?.persisted && await navigator.storage.persisted()) {
      return true;
    }
    if (navigator.storage?.persist) {
      return await navigator.storage.persist();
    }
  } catch {
    // Unsupported or denied — uploads still retry, just without the guarantee.
  }
  return false;
}

// --- Active Recording (Crash Recovery) ---
export async function startRecordingSession(id: string, trackingId: string, stationId: string, packerId: string, orderId?: string, marketplace?: string, mimeType?: string, organizationId?: string, scannedTrackingId?: string) {
  const db = await initDB();
  await db.put('active_recording', {
    id,
    trackingId,
    stationId,
    packerId,
    organizationId,
    orderId,
    marketplace,
    mimeType,
    scannedTrackingId: scannedTrackingId || trackingId,
    chunks: [],
    startTimestamp: Date.now()
  });
}

// One write per chunk, whatever the recording length (the old version read
// and rewrote every earlier chunk on each append: O(n^2) disk work).
export async function appendRecordingChunk(id: string, chunk: Blob, seq: number) {
  const db = await initDB();
  await db.put('recording_chunks', { sessionId: id, seq, blob: chunk });
}

function chunkRange(id: string) {
  return IDBKeyRange.bound([id, -Infinity], [id, Infinity]);
}

// Every chunk of a session in order (legacy in-record chunks first).
export async function getRecordingChunks(id: string): Promise<BlobPart[]> {
  const db = await initDB();
  const [meta, rows] = await Promise.all([
    db.get('active_recording', id),
    db.getAll('recording_chunks', chunkRange(id)),
  ]);
  rows.sort((a, b) => a.seq - b.seq);
  return [...(meta?.chunks || []), ...rows.map((row) => row.blob)];
}

// Session details only (no video data since v4) — cheap on every scan.
export async function getActiveRecordings() {
  const db = await initDB();
  return await db.getAll('active_recording');
}

/** Update order context on active recording session */
export async function updateActiveRecordingOrderContext(id: string, orderId?: string | null, marketplace?: string | null): Promise<void> {
  const db = await initDB();
  const tx = db.transaction('active_recording', 'readwrite');
  const store = tx.objectStore('active_recording');
  const record = await store.get(id);
  if (record) {
    if (orderId !== undefined) record.orderId = orderId ?? undefined;
    if (marketplace !== undefined) record.marketplace = marketplace ?? undefined;
    await store.put(record);
  }
  await tx.done;
}

/** Adopt an unscoped user-owned recording by setting its organizationId */
export async function updateRecordingOrganization(id: string, organizationId: string): Promise<boolean> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  if (!record) {
    await tx.done;
    return false;
  }
  record.organizationId = organizationId;
  await store.put(record);
  await tx.done;
  return true;
}

export async function clearActiveRecording(id: string) {
  const db = await initDB();
  const tx = db.transaction(['active_recording', 'recording_chunks'], 'readwrite');
  await Promise.all([
    tx.objectStore('active_recording').delete(id),
    tx.objectStore('recording_chunks').delete(chunkRange(id)),
    tx.done,
  ]);
}

// Chunks whose session record is gone (e.g. storage cleared mid-session).
// Returns how many were removed.
export async function pruneOrphanChunks(): Promise<number> {
  const db = await initDB();
  const active = new Set((await db.getAllKeys('active_recording')).map(String));
  const keys = await db.getAllKeys('recording_chunks');
  const orphans = keys.filter((key) => !active.has(String((key as [string, number])[0])));
  if (orphans.length === 0) return 0;
  const tx = db.transaction('recording_chunks', 'readwrite');
  await Promise.all([...orphans.map((key) => tx.store.delete(key)), tx.done]);
  return orphans.length;
}

// --- General Queue ---
export async function addRecording(recording: { id: string, trackingId: string, stationId: string, packerId: string, blob: Blob, timestamp: number, duration: number, organizationId?: string, orderId?: string, marketplace?: string, width?: number, height?: number, fps?: number, videoBitrate?: number, recordingStats?: RecordingStats, scannedTrackingId?: string }): Promise<boolean> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const existing = await store.get(recording.id);
  if (existing?.status === 'completed' || isUsableVideoBlob(existing?.blob)) {
    await tx.done;
    return false;
  }
  const next: VMSDB['recordings']['value'] = existing ? {
    ...existing,
    blob: recording.blob,
    ...(existing.error === 'Local video file is missing or empty' ? {
      status: 'pending' as const,
      retryCount: 0,
      uploadProgress: 0,
      nextRetryAt: undefined,
      uploadLeaseUntil: undefined,
      error: undefined,
    } : {}),
  } : {
    ...recording,
    status: 'pending',
    retryCount: 0,
    uploadProgress: 0,
  };
  await store.put(next);
  await tx.done;
  return !existing;
}

/** Restore bytes from the desktop mirror without resetting unrelated queue state. */
export async function restoreRecordingBlob(id: string, blob: Blob): Promise<boolean> {
  if (!isUsableVideoBlob(blob)) return false;
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  if (!record || record.status === 'completed') {
    await tx.done;
    return false;
  }
  record.blob = blob;
  if (record.error === 'Local video file is missing or empty') {
    record.status = 'pending';
    record.retryCount = 0;
    record.uploadProgress = 0;
    record.nextRetryAt = undefined;
    record.uploadLeaseUntil = undefined;
    record.error = undefined;
  }
  await store.put(record);
  await tx.done;
  return true;
}

export async function getAllRecordings() {
  const db = await initDB();
  return await db.getAll('recordings');
}

export async function getPendingRecordings() {
  const db = await initDB();
  const allPending = await db.getAllFromIndex('recordings', 'by-status', 'pending');
  const allUploading = await db.getAllFromIndex('recordings', 'by-status', 'uploading');
  const allFailed = await db.getAllFromIndex('recordings', 'by-status', 'failed');
  return [...allPending, ...allUploading, ...allFailed];
}

/** Claim or recover one queue row atomically across tabs via an IndexedDB write transaction. */
export async function claimRecordingForUpload(id: string, now = Date.now()): Promise<number | null> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  if (!record) {
    await tx.done;
    return null;
  }
  const plan = planUploadClaim(record, now);
  if (plan.kind === 'blocked') {
    await tx.done;
    return null;
  }
  Object.assign(record, plan.changes);
  await store.put(record);
  await tx.done;
  return plan.kind === 'claim' ? record.uploadLeaseGeneration ?? null : null;
}

export async function isRecordingUploadLeaseCurrent(id: string, generation: number, now = Date.now()): Promise<boolean> {
  const db = await initDB();
  const record = await db.get('recordings', id);
  return Boolean(record && ownsUploadLease(record, generation, now));
}

/** Persist the fence before registration so failure telemetry survives restarts. */
export async function saveRecordingUploadAttemptToken(
  id: string, generation: number, token: string,
  target?: { storagePath: string; orderId: string | null; marketplace: string | null },
): Promise<boolean> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  if (!record || !ownsUploadLease(record, generation)) {
    await tx.done;
    return false;
  }
  record.uploadAttemptToken = token;
  if (target) {
    // Pin the object name before sending bytes. A newly resolved order on a
    // later retry must not leave a second Storage object for this recording.
    record.uploadStoragePath ||= target.storagePath;
    record.orderId ||= target.orderId || undefined;
    record.marketplace ||= target.marketplace || undefined;
  }
  await store.put(record);
  await tx.done;
  return true;
}

/** Release only the lease held by this attempt when auth identity changes. */
export async function releaseRecordingUploadClaim(id: string, generation: number): Promise<boolean> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  const now = Date.now();
  if (!record || !ownsUploadLease(record, generation, now)) {
    await tx.done;
    return false;
  }
  record.status = 'pending';
  record.uploadProgress = 0;
  record.uploadLeaseUntil = undefined;
  record.nextRetryAt = undefined;
  record.error = undefined;
  await store.put(record);
  await tx.done;
  return true;
}

// Upload guarantee (today or tomorrow): oldest recordings go first (strict FIFO,
// deterministic tie-break by id) so a backlog drains in packed order.
export function sortOldestFirst<T extends { timestamp: number; id?: string }>(records: T[]): T[] {
  return [...records].sort((a, b) => {
    const timeDiff = a.timestamp - b.timestamp;
    if (timeDiff !== 0) return timeDiff;
    return (a.id || '').localeCompare(b.id || '');
  });
}

// Local queue table order: stuck/pending/uploading rows in strict FIFO order
// at the top so the user immediately sees what is uploading next, followed by
// completed rows newest-first.
export function sortLocalQueueForDisplay<T extends { status: string; timestamp: number; id?: string }>(records: T[]): T[] {
  const active: T[] = [];
  const completed: T[] = [];
  for (const record of records) {
    if (record.status === 'completed') completed.push(record);
    else active.push(record);
  }
  active.sort((a, b) => {
    const aUploading = a.status === 'uploading' ? 0 : 1;
    const bUploading = b.status === 'uploading' ? 0 : 1;
    if (aUploading !== bUploading) return aUploading - bUploading;
    const timeDiff = a.timestamp - b.timestamp;
    if (timeDiff !== 0) return timeDiff;
    return (a.id || '').localeCompare(b.id || '');
  });
  completed.sort((a, b) => b.timestamp - a.timestamp);
  return [...active, ...completed];
}

// Recordings older than this are overdue and surfaced loudly in the queue.
export const OVERDUE_AFTER_MS = 24 * 60 * 60 * 1000;

export function countOverdue<T extends { timestamp: number }>(records: T[], now = Date.now()): number {
  return records.filter((r) => now - r.timestamp > OVERDUE_AFTER_MS).length;
}

export async function markRecordingFailed(id: string, error: string, generation: number): Promise<boolean> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  const now = Date.now();
  if (!record || !ownsUploadLease(record, generation, now)) {
    await tx.done;
    return false;
  }
  Object.assign(record, planUploadFailure(record, error, now));
  await store.put(record);
  await tx.done;
  return true;
}

export async function updateRecordingStatus(id: string, status: 'pending' | 'uploading' | 'completed' | 'failed', errorText?: string) {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  if (record) {
    record.status = status;
    if (errorText !== undefined) {
      record.error = errorText;
    }
    if (status === 'pending') {
      record.uploadProgress = 0;
    } else if (status === 'completed') {
      record.uploadProgress = 100;
    } else if (status === 'uploading') {
      record.uploadProgress = record.uploadProgress || 0;
    }
    if (status === 'pending' || status === 'failed' || status === 'completed') {
      record.uploadLeaseUntil = undefined;
    } else if (status === 'uploading') {
      record.uploadLeaseUntil = Date.now() + UPLOAD_LEASE_MS;
    }
    if (status === 'pending' || status === 'uploading' || status === 'completed') {
      record.nextRetryAt = undefined;
    }
    await store.put(record);
  }
  await tx.done;
}

export async function updateRecordingProgress(id: string, uploadProgress: number, generation: number): Promise<boolean> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  const now = Date.now();
  if (!record || !ownsUploadLease(record, generation, now)) {
    await tx.done;
    return false;
  }
  record.uploadProgress = Math.min(100, Math.max(0, Math.round(uploadProgress)));
  record.uploadLeaseUntil = now + UPLOAD_LEASE_MS;
  await store.put(record);
  await tx.done;
  return true;
}

export async function deleteRecording(id: string, generation: number): Promise<boolean> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  if (!record || !ownsUploadLease(record, generation, Date.now())) {
    await tx.done;
    return false;
  }
  await store.delete(id);
  await tx.done;
  return true;
}

const COMPLETED_QUEUE_HISTORY_LIMIT = 1000;

/** Mark local bytes disposable only after Firebase upload and metadata POST succeeded. */
export async function markRecordingCompleted(id: string, generation: number, now = Date.now()): Promise<boolean> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  if (!record || !ownsUploadLease(record, generation, now)) {
    await tx.done;
    return false;
  }
  record.sizeBytes = isUsableVideoBlob(record.blob) ? record.blob.size : record.sizeBytes;
  record.blob = undefined;
  record.status = 'completed';
  record.uploadProgress = 100;
  record.completedAt = now;
  record.uploadLeaseUntil = undefined;
  record.nextRetryAt = undefined;
  record.error = undefined;
  await store.put(record);

  // Bound history per owner, so a busy packer cannot evict another's history.
  const completed = (await store.index('by-status').getAll('completed')).filter((row) =>
    row.organizationId === record.organizationId
    && (row.packerId || '').trim().toLowerCase() === (record.packerId || '').trim().toLowerCase());
  completed.sort((a, b) => (b.completedAt || b.timestamp) - (a.completedAt || a.timestamp));
  for (const old of completed.slice(COMPLETED_QUEUE_HISTORY_LIMIT)) await store.delete(old.id);
  await tx.done;
  return true;
}

// Explicit operator retry starts a new bounded cycle; history and bytes stay.
export async function retryRecording(id: string): Promise<boolean> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  if (!record) return false;
  if (record.status !== 'failed' || !isUsableVideoBlob(record.blob)) return false;
  record.status = 'pending';
  record.retryCount = 0;
  record.error = undefined;
  record.uploadProgress = 0;
  record.nextRetryAt = undefined;
  record.uploadLeaseUntil = undefined;
  await store.put(record);
  await tx.done;
  return true;
}

// Terminal failures leave the active queue without discarding the video.
export const RETRY_ATTENTION_THRESHOLD = MAX_UPLOAD_ATTEMPTS;
/** @deprecated Use RETRY_ATTENTION_THRESHOLD. */
export const DEAD_RETRY_THRESHOLD = RETRY_ATTENTION_THRESHOLD;

export async function retryAllFailed(): Promise<number> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  let count = 0;
  let cursor = await store.openCursor();
  while (cursor) {
    const record = cursor.value;
    if (record.status === 'failed' && isUsableVideoBlob(record.blob)) {
      record.status = 'pending';
      record.retryCount = 0;
      record.error = undefined;
      record.uploadProgress = 0;
      record.nextRetryAt = undefined;
      record.uploadLeaseUntil = undefined;
      await cursor.update(record);
      count += 1;
    }
    cursor = await cursor.continue();
  }
  await tx.done;
  return count;
}

// Revive a dead recording: the operator looked at the error, fixed the cause
// (signed in again, network back), and wants a full fresh retry cycle.
export async function reviveRecording(id: string): Promise<boolean> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  if (!record) return false;
  if (record.status !== 'failed' || !isUsableVideoBlob(record.blob)) return false;
  record.status = 'pending';
  record.retryCount = 0;
  record.error = undefined;
  record.uploadProgress = 0;
  record.nextRetryAt = undefined;
  record.uploadLeaseUntil = undefined;
  await store.put(record);
  await tx.done;
  return true;
}

/** Apply an admin retry command on the originating browser; the Blob stays in IndexedDB. */
export async function forceRetryRecording(id: string, commandId: string): Promise<boolean> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const record = await store.get(id);
  if (!record) {
    await tx.done;
    return false;
  }
  const plan = planAdminRetryCommand(record, commandId);
  if (!plan.available) {
    await tx.done;
    return false;
  }
  if (plan.applied) {
    Object.assign(record, plan.changes);
    await store.put(record);
  }
  await tx.done;
  return true;
}

// Revive every dead recording at once (the Upload Queue "Retry all"
// button). Returns how many were rescued.
export async function reviveAllDead(): Promise<number> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  let count = 0;
  let cursor = await store.openCursor();
  while (cursor) {
    const record = cursor.value;
    if (record.status === 'failed' && record.retryCount >= DEAD_RETRY_THRESHOLD) {
      record.status = 'pending';
      record.retryCount = 0;
      record.error = undefined;
      record.uploadProgress = 0;
      record.nextRetryAt = undefined;
      record.uploadLeaseUntil = undefined;
      await cursor.update(record);
      count += 1;
    }
    cursor = await cursor.continue();
  }
  await tx.done;
  return count;
}

/**
 * Automatically resume any failed or lease-expired recordings belonging to
 * this operator and organization when they sign in or open their station ID.
 * Automatic wake-ups never reset the failure budget or shorten backoff.
 */
export async function autoResumeFailedRecordings(
  userEmail?: string | null,
  organizationId?: string | null,
  options?: { anyUser?: boolean; force?: boolean; clearBackoff?: boolean; recoverOrphanedActiveLeases?: boolean }
): Promise<number> {
  const db = await initDB();
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  let count = 0;
  let cursor = await store.openCursor();
  const now = Date.now();
  const normalizedEmail = typeof userEmail === 'string' ? userEmail.trim().toLowerCase() : null;
  const normalizedOrg = typeof organizationId === 'string' ? organizationId.trim() : null;

  while (cursor) {
    const record = cursor.value;

    if (!normalizedOrg || !record.organizationId || record.organizationId !== normalizedOrg) {
      cursor = await cursor.continue();
      continue;
    }
    // When anyUser is true, skip unscoped recordings that lack an organization or packer to avoid cross-tenant reassignment
    if (options?.anyUser && (!record.organizationId || !record.packerId)) {
      cursor = await cursor.continue();
      continue;
    }
    if (!options?.anyUser && (!normalizedEmail || !record.packerId || record.packerId.toLowerCase() !== normalizedEmail)) {
      cursor = await cursor.continue();
      continue;
    }

    const isFailed = record.status === 'failed'
      && isUsableVideoBlob(record.blob)
      && shouldAutoRetry(record.status, record.retryCount, record.nextRetryAt, now);
    const isStuckUploading = record.status === 'uploading' && (
      Boolean(options?.recoverOrphanedActiveLeases)
      || !record.uploadLeaseUntil
      || record.uploadLeaseUntil <= now
    );

    if (isStuckUploading) {
      Object.assign(record, planUploadFailure(record, 'Previous upload was interrupted', now));
      await cursor.update(record);
      count += 1;
    } else if (isFailed) {
      record.status = 'pending';
      record.uploadProgress = 0;
      record.nextRetryAt = undefined;
      record.uploadLeaseUntil = undefined;
      await cursor.update(record);
      count += 1;
    }

    cursor = await cursor.continue();
  }
  await tx.done;
  return count;
}

/**
 * The server answered again: give recordings that used up their attempts only
 * because it was unreachable a fresh set. Call after a successful request.
 * `afterOutage` revives them at once, otherwise after a cool-down.
 */
export async function reviveConnectivityFailures(
  userEmail: string,
  organizationId: string,
  afterOutage: boolean,
  now = Date.now(),
): Promise<number> {
  const email = userEmail.trim().toLowerCase();
  if (!email || !organizationId) return 0;
  const tx = (await initDB()).transaction('recordings', 'readwrite');
  let count = 0;
  for (let cursor = await tx.store.openCursor(); cursor; cursor = await cursor.continue()) {
    const record = cursor.value;
    if (record.status !== 'failed' || record.retryCount < MAX_UPLOAD_ATTEMPTS) continue;
    if (record.organizationId !== organizationId || record.packerId?.toLowerCase() !== email) continue;
    if (!isUsableVideoBlob(record.blob) || !isConnectivityFailure(record.error)) continue;
    if (!afterOutage && now - (record.failedAt || 0) < CONNECTIVITY_REVIVE_AFTER_MS) continue;
    await cursor.update({ ...record, status: 'pending', retryCount: 0, uploadProgress: 0, nextRetryAt: undefined, uploadLeaseUntil: undefined });
    count += 1;
  }
  await tx.done;
  return count;
}

export async function clearQueue() {
  const db = await initDB();
  const tx = db.transaction(['recordings', 'active_recording'], 'readwrite');
  await tx.objectStore('recordings').clear();
  await tx.objectStore('active_recording').clear();
  await tx.done;
}
