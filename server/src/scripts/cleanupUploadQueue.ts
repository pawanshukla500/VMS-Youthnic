import { Pool } from 'pg';
import dotenv from 'dotenv';
import { buildPostgresPoolConfig } from '../db/poolConfig';
import {
  buildPruneStaleUploadQueueQuery,
  buildUploadQueueCleanupPreviewQuery,
  UPLOAD_QUEUE_STALE_DAYS_DEFAULT,
} from '../videoUploadQueue';

dotenv.config();

const pool = new Pool(buildPostgresPoolConfig());

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  const normalized = value.trim().toLowerCase();
  if (['true', '1', 'yes', 'y'].includes(normalized)) return true;
  if (['false', '0', 'no', 'n'].includes(normalized)) return false;
  return fallback;
}

function parseMode(value: string | undefined): 'stale' | 'all' {
  return value?.trim().toLowerCase() === 'all' ? 'all' : 'stale';
}

async function run() {
  const dryRun = parseBool(process.env.DRY_RUN, !process.argv.includes('--apply'));
  const mode = parseMode(process.env.CLEAR_MODE);
  const rawDays = Number(process.env.STALE_DAYS || UPLOAD_QUEUE_STALE_DAYS_DEFAULT);
  const staleDays = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 365
    ? rawDays
    : UPLOAD_QUEUE_STALE_DAYS_DEFAULT;
  const organizationId = process.env.ORGANIZATION_ID?.trim() || null;

  console.log('=====================================================');
  console.log('ORGANIZATION UPLOAD QUEUE AUDIT & CLEANUP');
  console.log(`MODE: ${dryRun ? 'DRY RUN (NO DELETIONS)' : 'LIVE EXECUTION (DELETING MATCHED ROWS)'}`);
  console.log(`SCOPE: CLEAR_MODE=${mode} | STALE_DAYS=${staleDays} | ORG=${organizationId || 'ALL'}`);
  console.log('=====================================================\n');

  const countResult = await pool.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
            COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
            COUNT(*) FILTER (WHERE status = 'uploading')::int AS uploading,
            COUNT(*) FILTER (WHERE size_bytes > 262144000)::int AS oversized,
            MIN(recorded_at) AS oldest_recorded_at,
            MAX(last_seen_at) AS newest_seen_at
     FROM video_upload_queue_status
     WHERE ($1::uuid IS NULL OR organization_id = $1::uuid)`,
    [organizationId],
  );
  const summary = countResult.rows[0];
  console.log(
    `Before cleanup: total=${summary.total}, failed=${summary.failed}, pending=${summary.pending}, ` +
    `uploading=${summary.uploading}, >250MB=${summary.oversized}, ` +
    `oldest=${summary.oldest_recorded_at ? new Date(summary.oldest_recorded_at).toISOString() : '-'}, ` +
    `newestSeen=${summary.newest_seen_at ? new Date(summary.newest_seen_at).toISOString() : '-'}`,
  );

  if (mode === 'all') {
    if (dryRun) {
      console.log(`Dry run: would clear all ${summary.total} queue telemetry row(s).`);
    } else {
      const deleted = await pool.query(
        `DELETE FROM video_upload_queue_status WHERE ($1::uuid IS NULL OR organization_id = $1::uuid) RETURNING recording_id`,
        [organizationId],
      );
      console.log(`Deleted all ${deleted.rowCount ?? 0} queue telemetry row(s).`);
    }
  } else {
    const previewQuery = buildUploadQueueCleanupPreviewQuery(organizationId, staleDays);
    const previewResult = await pool.query(previewQuery.text, previewQuery.values);
    const rows = previewResult.rows;
    const completedMatches = rows.filter((r) => r.matches_completed_recording || r.matches_completed_tracking).length;
    const oversizedCount = rows.filter((r) => r.is_oversized_stale).length;
    const ageStaleCount = rows.filter((r) => r.is_age_stale).length;

    console.log(
      `Matched stale rows: ${rows.length} (completed=${completedMatches}, >250MB=${oversizedCount}, age>${staleDays}d=${ageStaleCount})`,
    );
    for (const row of rows.slice(0, 25)) {
      console.log(
        `  - ${row.recording_id} | tracking=${row.tracking_id} | status=${row.status} | ` +
        `progress=${row.progress_percent}% | sizeMB=${(Number(row.size_bytes) / (1024 * 1024)).toFixed(1)} | ` +
        `recorded=${new Date(row.recorded_at).toISOString()} | seen=${new Date(row.last_seen_at).toISOString()} | ` +
        `reasons=${[
          row.matches_completed_recording ? 'completed_rec' : null,
          row.matches_completed_tracking ? 'completed_trk' : null,
          row.is_oversized_stale ? 'oversized' : null,
          row.is_age_stale ? 'age_stale' : null,
        ].filter(Boolean).join(',') || 'unavailable'}`,
      );
    }
    if (rows.length > 25) {
      console.log(`  ... and ${rows.length - 25} more row(s).`);
    }

    if (!dryRun && rows.length > 0) {
      const pruneQuery = buildPruneStaleUploadQueueQuery(organizationId, staleDays);
      const deleted = await pool.query(pruneQuery.text, pruneQuery.values);
      console.log(`\nDeleted ${deleted.rowCount ?? 0} stale upload queue row(s).`);
    }
  }

  const afterResult = await pool.query(
    `SELECT COUNT(*)::int AS remaining FROM video_upload_queue_status WHERE ($1::uuid IS NULL OR organization_id = $1::uuid)`,
    [organizationId],
  );
  console.log(`Remaining queue rows after run: ${afterResult.rows[0].remaining}`);
}

run()
  .catch((err) => {
    console.error('Upload queue cleanup failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
