// Desktop-only local disk mirror of finished recordings.
//
// The web upload pipeline (IndexedDB queue + worker + Firebase Storage) runs
// UNCHANGED inside the desktop app. This module adds a filesystem copy under
// the OS user-data dir as a second source of truth:
//   - mirrorRecordingToDisk: called right after every IndexedDB save.
//   - reconcileDesktopMirror: on boot, re-imports disk files missing from
//     IndexedDB (eviction/crash), then prunes uploaded copies.
//   - pruneDesktopMirror: deletes disk copies whose queue rows are gone
//     (upload finished and cleared from IndexedDB).
//   - setDesktopUploadActive: heartbeat that holds OS sleep + tray state
//     while recording or uploads are pending (background uploading).
// Every function is a safe no-op on the web build.
import { getAllRecordings, addRecording, restoreRecordingBlob } from './videoQueue';
import { getDesktopApi } from './desktop';
import type { DesktopRecordingMeta } from '../types/desktop';
import { isUsableVideoBlob } from './uploadRetryPolicy';

function extForMime(mimeType: string): string {
  return mimeType.includes('mp4') ? 'mp4' : 'webm';
}

export async function mirrorRecordingToDisk(id: string, blob: Blob, meta: DesktopRecordingMeta): Promise<boolean> {
  const api = getDesktopApi();
  if (!api || !meta.ownerUid) return false;
  try {
    const data = await blob.arrayBuffer();
    await api.saveRecording(meta.ownerUid, id, extForMime(blob.type || meta.mimeType), data, meta);
    return true;
  } catch (err) {
    // Never break the queue: IndexedDB still holds the video, uploads retry
    // from there, and the next boot reconcile retries the mirror.
    console.warn('Desktop disk mirror failed (video still safe in local queue):', err instanceof Error ? err.message : err);
    return false;
  }
}

export async function reconcileDesktopMirror(ownerUid?: string, ownerEmail?: string | null): Promise<{ restored: number; pruned: number }> {
  const api = getDesktopApi();
  if (!api || !ownerUid) return { restored: 0, pruned: 0 };
  let restored = 0;
  try {
    const [disk, records] = await Promise.all([api.listRecordings(ownerUid, ownerEmail || undefined), getAllRecordings()]);
    const known = new Map(records.map((record) => [record.id, record]));
    for (const entry of disk) {
      const existing = known.get(entry.id);
      if (existing?.status === 'completed' || isUsableVideoBlob(existing?.blob)) continue;
      try {
        const file = await api.readRecording(ownerUid, entry.id);
        const mimeType = file.meta?.mimeType || (file.ext === 'mp4' ? 'video/mp4' : 'video/webm');
        const blob = new Blob([file.data], { type: mimeType });
        if (!isUsableVideoBlob(blob)) continue;
        const meta = file.meta;
        if (existing) {
          if (await restoreRecordingBlob(file.id, blob)) restored += 1;
        } else {
          const added = await addRecording({
            id: file.id,
            trackingId: meta?.trackingId || 'UNKNOWN',
            stationId: meta?.stationId || 'UNKNOWN',
            packerId: meta?.packerId || 'UNKNOWN_PACKER',
            organizationId: meta?.organizationId,
            orderId: meta?.orderId || undefined,
            marketplace: meta?.marketplace || undefined,
            blob,
            timestamp: meta?.timestamp || entry.mtimeMs,
            duration: meta?.duration || 0,
          });
          if (added) restored += 1;
          known.set(entry.id, { id: file.id, status: 'pending', blob } as (typeof records)[number]);
        }
      } catch (err) {
        console.warn(`Desktop mirror restore skipped for ${entry.id}:`, err instanceof Error ? err.message : err);
      }
    }
  } catch (err) {
    console.warn('Desktop mirror reconcile skipped:', err instanceof Error ? err.message : err);
  }
  const pruned = await pruneDesktopMirror(ownerUid);
  return { restored, pruned };
}

const lastPruneAtByOwner = new Map<string, number>();

export async function pruneDesktopMirror(ownerUid?: string): Promise<number> {
  const api = getDesktopApi();
  if (!api || !ownerUid) return 0;
  const now = Date.now();
  // Upload-success bursts fire per recording; one sweep covers them all.
  if (now - (lastPruneAtByOwner.get(ownerUid) || 0) < 20_000) return 0;
  lastPruneAtByOwner.set(ownerUid, now);
  let pruned = 0;
  try {
    const [disk, records] = await Promise.all([api.listRecordings(ownerUid), getAllRecordings()]);
    const activeIds = new Set(records.filter((record) => record.status !== 'completed').map((record) => record.id));
    for (const entry of disk) {
      if (activeIds.has(entry.id)) continue;
      try {
        await api.deleteRecording(ownerUid, entry.id);
        pruned += 1;
      } catch {
        // Locked or vanished; next sweep retries.
      }
    }
  } catch (err) {
    console.warn('Desktop mirror prune skipped:', err instanceof Error ? err.message : err);
  }
  return pruned;
}

// Heartbeat while true: the main process holds an OS sleep blocker and
// releases it ~75s after the last heartbeat (page idle / crash = auto-off).
let holdTimer: ReturnType<typeof setInterval> | null = null;
let holdWanted = false;
// The packing page (recording) and the upload manager (pending files) both
// report; the app is idle only when neither needs it.
const holdSources = new Set<string>();

export function setDesktopUploadActive(wanted: boolean, source = 'packing'): void {
  const api = getDesktopApi();
  if (!api) return;
  if (wanted) holdSources.add(source);
  else holdSources.delete(source);
  const active = holdSources.size > 0;
  holdWanted = active;
  try {
    api.setUploadActive(active);
  } catch {
    // Signalling must never disturb packing.
  }
  if (active && holdTimer === null) {
    holdTimer = setInterval(() => {
      if (!holdWanted) return;
      try {
        getDesktopApi()?.setUploadActive(true);
      } catch {
        // Next beat retries.
      }
    }, 25_000);
  } else if (!active && holdTimer !== null) {
    clearInterval(holdTimer);
    holdTimer = null;
  }
}
