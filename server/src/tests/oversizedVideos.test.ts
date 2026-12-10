import { describe, it, expect } from 'vitest';
import {
  cleanupOversizedVideos,
  DEFAULT_OVERSIZED_THRESHOLD_MB,
  BYTES_PER_MB,
  OversizedStorageBucket,
  OversizedStorageFileLike,
  summarizeOversizedCleanup,
} from '../db/oversizedVideos';

function makeFile(name: string, sizeMb: number, updated = '2026-12-01T10:00:00Z'): OversizedStorageFileLike {
  return {
    name,
    metadata: {
      size: String(Math.round(sizeMb * BYTES_PER_MB)),
      updated,
    },
  };
}

function makeFakeBucket(
  pages: OversizedStorageFileLike[][],
  failingDeletes: Set<string> = new Set()
): { bucket: OversizedStorageBucket; deletedPaths: string[]; requestedPrefixes: string[] } {
  const deletedPaths: string[] = [];
  const requestedPrefixes: string[] = [];
  const bucket: OversizedStorageBucket = {
    getFiles: async (opts) => {
      requestedPrefixes.push(opts?.prefix ?? '');
      const pageIndex = opts?.pageToken ? Number(opts.pageToken) : 0;
      const files = pages[pageIndex] ?? [];
      const nextPageToken = pageIndex + 1 < pages.length ? String(pageIndex + 1) : undefined;
      return [files, undefined, nextPageToken ? { nextPageToken } : undefined];
    },
    file: (filePath: string) => ({
      delete: async () => {
        if (failingDeletes.has(filePath)) {
          throw new Error('storage delete failed');
        }
        deletedPaths.push(filePath);
        return [{ status: 'ok' }];
      },
    }),
  };
  return { bucket, deletedPaths, requestedPrefixes };
}

describe('cleanupOversizedVideos (> 250 MB)', () => {
  it('returns empty summary when bucket is null', async () => {
    const fakePool = { query: async () => ({ rows: [], rowCount: 0 }) } as any;
    const result = await cleanupOversizedVideos(fakePool, null);
    expect(result.thresholdMb).toBe(DEFAULT_OVERSIZED_THRESHOLD_MB);
    expect(result.oversizedFound).toBe(0);
    expect(result.deletedCount).toBe(0);
  });

  it('scans paginated Storage, keeps held videos, and deletes unheld >250 MB videos + DB rows', async () => {
    const p1 = [
      makeFile('packing-videos/org-1/2026/12/1/AWB1/normal.mp4', 45),
      makeFile('packing-videos/org-1/2026/12/1/AWB1/huge-unheld.mp4', 310),
    ];
    const p2 = [
      makeFile('packing-videos/org-1/2026/12/1/AWB2/huge-disputed.mp4', 280),
      makeFile('packing-videos/org-1/2026/12/1/AWB3/orphan-huge.mp4', 260),
    ];
    const { bucket, deletedPaths, requestedPrefixes } = makeFakeBucket([p1, p2]);
    const deletedSql: Array<{ sql: string; params: unknown[] }> = [];

    const fakePool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (/^\s*DELETE FROM/i.test(sql)) {
          deletedSql.push({ sql, params });
          return { rowCount: 1, rows: [] };
        }
        if (/FROM video_assets va\b/i.test(sql)) {
          const storagePath = String(params[0]);
          if (storagePath.endsWith('huge-unheld.mp4')) {
            return {
              rowCount: 1,
              rows: [{
                video_asset_id: 'va-1',
                recording_session_id: 'rs-1',
                organization_id: 'org-1',
                storage_path: storagePath,
                tracking_id: 'AWB1',
                order_id: 'ORD-1',
                marketplace: 'Meesho',
                legal_hold: false,
                disputed: false,
                shared: false,
                ajio_wfr: false,
              }],
            };
          }
          if (storagePath.endsWith('huge-disputed.mp4')) {
            return {
              rowCount: 1,
              rows: [{
                video_asset_id: 'va-2',
                recording_session_id: 'rs-2',
                organization_id: 'org-1',
                storage_path: storagePath,
                tracking_id: 'AWB2',
                order_id: 'ORD-2',
                marketplace: 'Ajio',
                legal_hold: false,
                disputed: true,
                shared: false,
                ajio_wfr: false,
              }],
            };
          }
          return { rowCount: 0, rows: [] };
        }
        if (/FROM video_assets va2\b/i.test(sql)) {
          const trackingId = String(params[1]);
          if (trackingId === 'AWB1') {
            return {
              rowCount: 1,
              rows: [{
                video_asset_id: 'va-normal',
                storage_path: 'packing-videos/org-1/2026/12/1/AWB1/normal.mp4',
                size_bytes: 45 * BYTES_PER_MB,
              }],
            };
          }
          return { rowCount: 0, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      },
    } as any;

    const result = await cleanupOversizedVideos(fakePool, bucket, {
      organizationId: 'org-1',
      dryRun: false,
    });

    expect(requestedPrefixes).toEqual(['packing-videos/org-1/', 'packing-videos/org-1/']);
    expect(result.filesScanned).toBe(4);
    expect(result.oversizedFound).toBe(3);
    expect(result.keptHeldCount).toBe(1);
    expect(result.unlinkedStorageCount).toBe(1);
    expect(result.deletedCount).toBe(2);
    expect(result.failures).toBe(0);
    expect(deletedPaths).toEqual([
      'packing-videos/org-1/2026/12/1/AWB1/huge-unheld.mp4',
      'packing-videos/org-1/2026/12/1/AWB3/orphan-huge.mp4',
    ]);
    expect(deletedSql.some((d) => /DELETE FROM video_assets/i.test(d.sql) && d.params[0] === 'va-1')).toBe(true);
    expect(deletedSql.some((d) => /DELETE FROM recording_sessions/i.test(d.sql) && d.params[0] === 'rs-1')).toBe(true);
    expect(deletedSql.some((d) => /DELETE FROM video_assets/i.test(d.sql) && d.params[0] === 'va-2')).toBe(false);
    expect(summarizeOversizedCleanup(result)).toContain('deleted 2');
  });

  it('respects requireAlternate=true and keeps only-copy oversized videos', async () => {
    const { bucket, deletedPaths } = makeFakeBucket([[
      makeFile('packing-videos/org-1/2026/12/1/AWB9/only-copy.mp4', 300),
    ]]);
    const fakePool = {
      query: async (sql: string) => {
        if (/FROM video_assets va/i.test(sql)) {
          return {
            rowCount: 1,
            rows: [{
              video_asset_id: 'va-only',
              recording_session_id: 'rs-only',
              organization_id: 'org-1',
              storage_path: 'packing-videos/org-1/2026/12/1/AWB9/only-copy.mp4',
              tracking_id: 'AWB9',
              order_id: null,
              marketplace: 'Flipkart',
              legal_hold: false,
              disputed: false,
              shared: false,
              ajio_wfr: false,
            }],
          };
        }
        return { rowCount: 0, rows: [] };
      },
    } as any;

    const result = await cleanupOversizedVideos(fakePool, bucket, {
      dryRun: false,
      requireAlternate: true,
    });

    expect(result.oversizedFound).toBe(1);
    expect(result.keptOnlyCopyCount).toBe(1);
    expect(result.deletedCount).toBe(0);
    expect(deletedPaths).toHaveLength(0);
  });

  it('does not delete DB row if Firebase Storage delete throws', async () => {
    const path = 'packing-videos/org-1/2026/12/1/AWB5/fail.mp4';
    const { bucket } = makeFakeBucket([[makeFile(path, 275)]], new Set([path]));
    const dbDeletes: string[] = [];
    const fakePool = {
      query: async (sql: string) => {
        if (/FROM video_assets va/i.test(sql)) {
          return {
            rowCount: 1,
            rows: [{
              video_asset_id: 'va-fail',
              recording_session_id: 'rs-fail',
              organization_id: 'org-1',
              storage_path: path,
              tracking_id: 'AWB5',
              order_id: null,
              marketplace: null,
              legal_hold: false,
              disputed: false,
              shared: false,
              ajio_wfr: false,
            }],
          };
        }
        if (/DELETE FROM/i.test(sql)) {
          dbDeletes.push(sql);
        }
        return { rowCount: 0, rows: [] };
      },
    } as any;

    const result = await cleanupOversizedVideos(fakePool, bucket, { dryRun: false });
    expect(result.failures).toBe(1);
    expect(result.deletedCount).toBe(0);
    expect(result.items[0].action).toBe('failed');
    expect(dbDeletes).toHaveLength(0);
  });
});
