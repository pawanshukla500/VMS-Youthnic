// Audit and clean-up for oversized video objects (> 250 MB) in Firebase Storage.
//
// Why this exists: older clients had no recording size cap, so an unattended
// camera left recording for a long time could upload > 250 MB (up to 500 MB)
// files. This utility scans Firebase Storage, cross-references PostgreSQL
// metadata + holds + alternate recordings for the same tracking ID, keeps
// protected videos (legal hold, disputed, active share link, Ajio WFR), and
// deletes oversized objects cleanly (Storage first, then DB rows).

import type { Pool } from 'pg';

export const DEFAULT_OVERSIZED_THRESHOLD_MB = 250;
export const BYTES_PER_MB = 1024 * 1024;
export const OVERSIZED_MAX_LIMIT = 5_000;

export type OversizedHoldReason = 'legal_hold' | 'disputed' | 'shared' | 'ajio_wfr';

export interface OversizedStorageFileLike {
  name: string;
  metadata?: {
    size?: string | number;
    updated?: string;
    timeCreated?: string;
  };
}

export interface OversizedStorageBucket {
  getFiles(options?: {
    prefix?: string;
    autoPaginate?: boolean;
    maxResults?: number;
    pageToken?: string;
  }): Promise<[OversizedStorageFileLike[], unknown?, { nextPageToken?: string }?]>;
  file(path: string): {
    delete(options?: { ignoreNotFound?: boolean }): Promise<unknown>;
  };
}

export interface OversizedVideoItem {
  storagePath: string;
  sizeBytes: number;
  sizeMb: number;
  updatedAt: string | null;
  organizationId: string | null;
  videoAssetId: string | null;
  recordingSessionId: string | null;
  trackingId: string | null;
  orderId: string | null;
  marketplace: string | null;
  alternateVideoCount: number;
  hasAlternateVideo: boolean;
  holdReasons: OversizedHoldReason[];
  action: 'would_delete' | 'deleted' | 'kept_held' | 'kept_only_copy' | 'failed';
  error?: string;
}

export interface OversizedCleanupOptions {
  organizationId?: string | null;
  thresholdMb?: number;
  dryRun?: boolean;
  keepHeld?: boolean;
  requireAlternate?: boolean;
  limit?: number;
  concurrency?: number;
}

export interface OversizedCleanupResult {
  dryRun: boolean;
  thresholdMb: number;
  thresholdBytes: number;
  filesScanned: number;
  oversizedFound: number;
  oversizedTotalBytes: number;
  deletedCount: number;
  deletedBytes: number;
  keptHeldCount: number;
  keptOnlyCopyCount: number;
  unlinkedStorageCount: number;
  failures: number;
  items: OversizedVideoItem[];
}

interface AssetLookupRow {
  video_asset_id: string;
  recording_session_id: string | null;
  organization_id: string;
  storage_path: string;
  tracking_id: string | null;
  order_id: string | null;
  marketplace: string | null;
  legal_hold: boolean;
  disputed: boolean;
  shared: boolean;
  ajio_wfr: boolean;
}

interface AlternatePathRow {
  video_asset_id: string;
  storage_path: string | null;
  size_bytes: string | number | null;
}

async function listPrefixFiles(
  bucket: OversizedStorageBucket,
  prefix: string
): Promise<OversizedStorageFileLike[]> {
  const collected: OversizedStorageFileLike[] = [];
  let pageToken: string | undefined;
  let pages = 0;

  while (pages < 500) {
    pages += 1;
    const response = await bucket.getFiles({
      prefix,
      autoPaginate: false,
      maxResults: 1000,
      ...(pageToken ? { pageToken } : {}),
    });
    const batch = Array.isArray(response?.[0]) ? response[0] : [];
    collected.push(...batch);

    const apiResponse = response?.[2];
    const nextToken = typeof apiResponse?.nextPageToken === 'string' && apiResponse.nextPageToken
      ? apiResponse.nextPageToken
      : undefined;
    if (!nextToken || batch.length === 0) break;
    pageToken = nextToken;
  }

  return collected;
}

function roundMb(bytes: number): number {
  return Math.round((bytes / BYTES_PER_MB) * 100) / 100;
}

function parseSizeBytes(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

export async function cleanupOversizedVideos(
  pool: Pick<Pool, 'query'>,
  bucket: OversizedStorageBucket | null,
  options: OversizedCleanupOptions = {}
): Promise<OversizedCleanupResult> {
  const thresholdMb = Math.max(1, Math.min(10_240, Math.floor(options.thresholdMb ?? DEFAULT_OVERSIZED_THRESHOLD_MB)));
  const thresholdBytes = thresholdMb * BYTES_PER_MB;
  const dryRun = Boolean(options.dryRun);
  const keepHeld = options.keepHeld !== false;
  const requireAlternate = Boolean(options.requireAlternate);
  const limit = Math.max(1, Math.min(OVERSIZED_MAX_LIMIT, Math.floor(options.limit ?? 500)));
  const concurrency = Math.max(1, Math.min(8, Math.floor(options.concurrency ?? 4)));
  const orgId = typeof options.organizationId === 'string' && options.organizationId.trim().length > 0
    ? options.organizationId.trim()
    : null;

  const result: OversizedCleanupResult = {
    dryRun,
    thresholdMb,
    thresholdBytes,
    filesScanned: 0,
    oversizedFound: 0,
    oversizedTotalBytes: 0,
    deletedCount: 0,
    deletedBytes: 0,
    keptHeldCount: 0,
    keptOnlyCopyCount: 0,
    unlinkedStorageCount: 0,
    failures: 0,
    items: [],
  };

  if (!bucket) return result;

  const prefix = orgId ? `packing-videos/${orgId}/` : 'packing-videos/';
  const allFiles = await listPrefixFiles(bucket, prefix);
  result.filesScanned = allFiles.length;

  const oversizedFiles = allFiles
    .map((file) => ({
      storagePath: file.name,
      sizeBytes: parseSizeBytes(file.metadata?.size),
      updatedAt: file.metadata?.updated || file.metadata?.timeCreated || null,
    }))
    .filter((file) => file.storagePath && file.sizeBytes > thresholdBytes)
    .sort((a, b) => b.sizeBytes - a.sizeBytes);

  result.oversizedFound = oversizedFiles.length;
  result.oversizedTotalBytes = oversizedFiles.reduce((sum, file) => sum + file.sizeBytes, 0);

  if (oversizedFiles.length === 0) return result;

  const oversizedPathSet = new Set(oversizedFiles.map((f) => f.storagePath));
  const boundedFiles = oversizedFiles.slice(0, limit);
  const orgFilter = orgId ? 'AND va.organization_id = $2' : '';

  const items: OversizedVideoItem[] = [];
  for (const file of boundedFiles) {
    const params: unknown[] = orgId ? [file.storagePath, orgId] : [file.storagePath];
    const assetRes = await pool.query<AssetLookupRow>(
      `SELECT va.id AS video_asset_id,
              va.recording_session_id,
              va.organization_id,
              va.storage_path,
              rs.tracking_id,
              rs.order_id,
              rs.marketplace,
              (COALESCE(va.legal_hold, FALSE) OR COALESCE(rs.legal_hold, FALSE)) AS legal_hold,
              (COALESCE(va.review_status, 'none') = 'disputed') AS disputed,
              EXISTS (
                SELECT 1 FROM video_share_links l
                WHERE l.video_asset_id = va.id AND l.revoked_at IS NULL
              ) AS shared,
              (
                va.recording_session_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM ajio_wfr_requests w
                  WHERE w.recording_session_id = va.recording_session_id
                    AND w.organization_id = va.organization_id
                )
              ) AS ajio_wfr
       FROM video_assets va
       LEFT JOIN recording_sessions rs
         ON rs.id = va.recording_session_id AND rs.organization_id = va.organization_id
       WHERE va.storage_path = $1
         ${orgFilter}
       LIMIT 1`,
      params
    );

    const row = assetRes.rows?.[0] || null;
    if (!row) {
      result.unlinkedStorageCount += 1;
    }

    const holdReasons: OversizedHoldReason[] = [];
    if (row?.legal_hold) holdReasons.push('legal_hold');
    if (row?.disputed) holdReasons.push('disputed');
    if (row?.shared) holdReasons.push('shared');
    if (row?.ajio_wfr) holdReasons.push('ajio_wfr');

    let alternateVideoCount = 0;
    const trackingId = row?.tracking_id?.trim() || null;
    if (row && trackingId && trackingId.toUpperCase() !== 'UNKNOWN') {
      const altRes = await pool.query<AlternatePathRow>(
        `SELECT va2.id AS video_asset_id, va2.storage_path, va2.size_bytes
         FROM video_assets va2
         JOIN recording_sessions rs2
           ON rs2.id = va2.recording_session_id AND rs2.organization_id = va2.organization_id
         WHERE va2.organization_id = $1
           AND UPPER(BTRIM(rs2.tracking_id)) = UPPER(BTRIM($2))
           AND va2.id <> $3
           AND va2.upload_status IN ('completed', 'uploaded')
           AND COALESCE(va2.storage_path, '') <> ''`,
        [row.organization_id, trackingId, row.video_asset_id]
      );
      for (const alt of altRes.rows || []) {
        const altSize = parseSizeBytes(alt.size_bytes);
        if (alt.storage_path && oversizedPathSet.has(alt.storage_path)) continue;
        if (altSize > thresholdBytes) continue;
        alternateVideoCount += 1;
      }
    }

    const hasAlternateVideo = alternateVideoCount > 0;
    let action: OversizedVideoItem['action'] = 'would_delete';
    if (keepHeld && holdReasons.length > 0) {
      action = 'kept_held';
      result.keptHeldCount += 1;
    } else if (requireAlternate && !hasAlternateVideo) {
      action = 'kept_only_copy';
      result.keptOnlyCopyCount += 1;
    }

    items.push({
      storagePath: file.storagePath,
      sizeBytes: file.sizeBytes,
      sizeMb: roundMb(file.sizeBytes),
      updatedAt: file.updatedAt,
      organizationId: row?.organization_id ?? orgId,
      videoAssetId: row?.video_asset_id ?? null,
      recordingSessionId: row?.recording_session_id ?? null,
      trackingId,
      orderId: row?.order_id ?? null,
      marketplace: row?.marketplace ?? null,
      alternateVideoCount,
      hasAlternateVideo,
      holdReasons,
      action,
    });
  }

  result.items = items;
  if (dryRun) return result;

  const queue = items.filter((item) => item.action === 'would_delete');
  const workers: Array<Promise<void>> = [];
  for (let i = 0; i < concurrency; i += 1) {
    workers.push(
      (async () => {
        while (queue.length > 0) {
          const item = queue.shift();
          if (!item) return;
          try {
            await bucket.file(item.storagePath).delete({ ignoreNotFound: true });
            if (item.videoAssetId) {
              await pool.query(`DELETE FROM video_assets WHERE id = $1`, [item.videoAssetId]);
              if (item.recordingSessionId) {
                await pool.query(
                  `DELETE FROM recording_sessions
                   WHERE id = $1
                     AND NOT EXISTS (
                       SELECT 1 FROM video_assets va WHERE va.recording_session_id = recording_sessions.id
                     )`,
                  [item.recordingSessionId]
                );
              }
            }
            await pool.query(
              `DELETE FROM pending_storage_deletions WHERE storage_path = $1`,
              [item.storagePath]
            );
            item.action = 'deleted';
            result.deletedCount += 1;
            result.deletedBytes += item.sizeBytes;
          } catch (err) {
            item.action = 'failed';
            item.error = String((err as Error)?.message ?? err).slice(0, 500);
            result.failures += 1;
          }
        }
      })()
    );
  }
  await Promise.all(workers);

  return result;
}

export function summarizeOversizedCleanup(result: OversizedCleanupResult): string {
  const totalMb = roundMb(result.oversizedTotalBytes);
  const deletedMb = roundMb(result.deletedBytes);
  return (
    `scanned ${result.filesScanned} file(s), found ${result.oversizedFound} > ${result.thresholdMb} MB (${totalMb} MB total); ` +
    `${result.dryRun ? 'would delete' : 'deleted'} ${result.deletedCount} (${deletedMb} MB), ` +
    `kept ${result.keptHeldCount} held, ${result.keptOnlyCopyCount} only-copy, ` +
    `${result.unlinkedStorageCount} unlinked in Storage, ${result.failures} failure(s)`
  );
}
