import { Pool } from 'pg';
import dotenv from 'dotenv';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getSecurityRules } from 'firebase-admin/security-rules';
import { getStorage } from 'firebase-admin/storage';
import { buildPostgresPoolConfig } from '../db/poolConfig';
import {
  buildPruneStaleUploadQueueQuery,
  buildUploadQueueCleanupPreviewQuery,
  UPLOAD_QUEUE_STALE_DAYS_DEFAULT,
} from '../videoUploadQueue';

dotenv.config();

// Read-only: explains Firebase Storage "permission" failures without printing
// identities. Compares each failing upload with the deployed rules' inputs.
async function diagnoseStoragePermissionFailures(organizationId: string | null): Promise<void> {
  const failing = await pool.query(
    `SELECT q.recording_id, q.organization_id, q.last_error, q.size_bytes,
            COALESCE(s.code, 'Unassigned') AS pc, u.firebase_uid, u.email
     FROM video_upload_queue_status q
     JOIN users u ON u.id = q.operator_user_id
     LEFT JOIN organization_members om ON om.user_id = q.operator_user_id AND om.organization_id = q.organization_id
     LEFT JOIN stations s ON s.id = om.default_station_id AND s.organization_id = q.organization_id
     WHERE q.last_error ILIKE '%permission%'
       AND ($1::uuid IS NULL OR q.organization_id = $1::uuid)
     ORDER BY q.updated_at DESC LIMIT 15`,
    [organizationId],
  );
  console.log(`Storage permission failures in queue: ${failing.rowCount ?? 0} (showing up to 15)`);
  if (!failing.rowCount) return;

  let bucketName = process.env.FIREBASE_STORAGE_BUCKET;
  if (!getApps().length) {
    const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (json) {
      const account = JSON.parse(json);
      bucketName = bucketName || `${account.project_id}.firebasestorage.app`;
      initializeApp({ credential: cert(account), storageBucket: bucketName });
    } else {
      initializeApp(bucketName ? { storageBucket: bucketName } : undefined);
    }
  }
  if (!bucketName) throw new Error('FIREBASE_STORAGE_BUCKET is not configured');
  const bucket = getStorage().bucket(bucketName);
  try {
    const ruleset = await getSecurityRules().getStorageRuleset(bucketName);
    const source = ruleset.source.map((file) => file.content).join('\n');
    console.log(`Deployed storage rules: created=${ruleset.createTime}, ` +
      `bindsUploader=${source.includes('claimsCaller')}, requiresSessionId=${source.includes('recordingSessionId')}`);
  } catch (err) {
    console.log(`Deployed storage rules: unreadable (${err instanceof Error ? err.message : err})`);
  }

  for (const row of failing.rows) {
    const match = String(row.last_error).match(/'(packing-videos\/[^']+)'/);
    const objectPath = match?.[1];
    let claim = 'unknown';
    try {
      const user = await getAuth().getUser(row.firebase_uid);
      const orgId = user.customClaims?.orgId;
      claim = orgId === row.organization_id ? 'match' : orgId ? 'other-org' : 'missing';
    } catch {
      claim = 'lookup-failed';
    }
    let object = 'path-not-in-error';
    if (objectPath) {
      const pathOrg = objectPath.split('/')[1];
      const [exists] = await bucket.file(objectPath).exists();
      if (!exists) {
        object = `absent, pathOrgMatches=${pathOrg === row.organization_id}`;
      } else {
        const [meta] = await bucket.file(objectPath).getMetadata();
        const custom = (meta.metadata || {}) as Record<string, unknown>;
        object = `exists size=${meta.size} type=${meta.contentType} pathOrgMatches=${pathOrg === row.organization_id} ` +
          `uploaderUidSet=${Boolean(custom.uploaderUid)} uploaderIsOwner=${custom.uploaderUid === row.firebase_uid} ` +
          `operatorIsOwner=${String(custom.operatorUid || '').toLowerCase() === String(row.email || '').toLowerCase()} ` +
          `sessionIdMatches=${custom.recordingSessionId === row.recording_id}`;
      }
    }
    console.log(`  permission failure: pc=${row.pc}, rec=${String(row.recording_id).slice(0, 8)}, queuedBytes=${row.size_bytes}, ` +
      `orgClaim=${claim}, object=${object}`);
  }
}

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

  // Aggregate diagnostics only: never print packer email, tracking ids, tokens,
  // or raw error bodies in workflow logs. Assignment is not device ownership.
  const devices = await pool.query(
    `SELECT COALESCE(s.code, 'Unassigned') AS assigned_pc, q.device_id,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE q.status = 'pending')::int AS pending,
            COUNT(*) FILTER (WHERE q.status = 'uploading')::int AS uploading,
            COUNT(*) FILTER (WHERE q.status = 'failed')::int AS failed,
            COUNT(*) FILTER (WHERE q.status = 'failed' AND q.retry_count >= 3)::int AS exhausted,
            MAX(q.last_seen_at) AS last_seen_at,
            MAX(q.last_seen_at) >= NOW() - INTERVAL '2 minutes' AS online,
            MIN(q.recorded_at) FILTER (WHERE q.status <> 'completed') AS oldest_recorded_at,
            MAX(q.last_attempt_at) AS last_attempt_at,
            COALESCE(MAX(q.progress_percent), 0) AS max_progress,
            (ARRAY_AGG(q.last_error ORDER BY q.updated_at DESC) FILTER (WHERE q.last_error IS NOT NULL))[1] AS latest_error
     FROM video_upload_queue_status q
     LEFT JOIN organization_members om
       ON om.user_id = q.operator_user_id AND om.organization_id = q.organization_id
     LEFT JOIN stations s ON s.id = om.default_station_id AND s.organization_id = q.organization_id
     WHERE ($1::uuid IS NULL OR q.organization_id = $1::uuid)
     GROUP BY q.organization_id, s.code, q.device_id ORDER BY s.code, q.device_id`,
    [organizationId],
  );
  const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : '-');
  for (const device of devices.rows) {
    console.log(`Device summary: assignedPC=${device.assigned_pc}, device=${String(device.device_id).slice(0, 8)}, ` +
      `online=${device.online}, total=${device.total}, pending=${device.pending}, uploading=${device.uploading}, ` +
      `failed=${device.failed}, exhausted=${device.exhausted}, oldestRecorded=${iso(device.oldest_recorded_at)}, ` +
      `lastAttempt=${iso(device.last_attempt_at)}, maxProgress=${device.max_progress}%, lastSeen=${iso(device.last_seen_at)}`);
    if (device.latest_error) console.log(`  latestError=${String(device.latest_error).replace(/\s+/g, ' ').slice(0, 160)}`);
  }

  // Diagnostics must never block the cleanup itself.
  try {
  // Server-confirmed uploads per recording PC, to tell a draining queue from a stuck one.
  const uploads = await pool.query(
    `SELECT COALESCE(s.code, 'Unknown') AS pc,
            COUNT(*) FILTER (WHERE va.created_at >= NOW() - INTERVAL '1 hour')::int AS last_hour,
            COUNT(*)::int AS last_day, MAX(va.created_at) AS latest
     FROM video_assets va
     JOIN recording_sessions rs ON rs.id = va.recording_session_id
     LEFT JOIN stations s ON s.id = rs.station_id
     WHERE va.created_at >= NOW() - INTERVAL '1 day'
       AND va.upload_status IN ('completed', 'uploaded')
       AND ($1::uuid IS NULL OR va.organization_id = $1::uuid)
     GROUP BY s.code ORDER BY s.code`,
    [organizationId],
  );
  for (const row of uploads.rows) {
    console.log(`Uploads confirmed: pc=${row.pc}, lastHour=${row.last_hour}, last24h=${row.last_day}, latest=${iso(row.latest)}`);
  }

  // Item-count recording limit: seconds-per-item x total quantity, checked
  // against uploaded durations (5 s grace for the 2 s chunk boundary).
  const limits = await pool.query(
    `SELECT COALESCE(s.code, 'Unknown') AS pc,
            COALESCE(ps.recording_seconds_per_item, 30) AS per_item,
            COUNT(*)::int AS videos,
            COUNT(mo.id)::int AS with_qty,
            COUNT(*) FILTER (WHERE COALESCE(mo.total_qty, 0) <= 1)::int AS qty1,
            COUNT(*) FILTER (WHERE mo.total_qty = 2)::int AS qty2,
            COUNT(*) FILTER (WHERE mo.total_qty = 3)::int AS qty3,
            COUNT(*) FILTER (WHERE mo.total_qty > 3)::int AS qty_more,
            COUNT(*) FILTER (WHERE va.duration_ms >
              (GREATEST(COALESCE(mo.total_qty, 1), 1) * COALESCE(ps.recording_seconds_per_item, 30) + 5) * 1000)::int AS over_limit,
            ROUND(MAX(va.duration_ms) / 1000.0)::int AS max_seconds
     FROM video_assets va
     JOIN recording_sessions rs ON rs.id = va.recording_session_id
     LEFT JOIN stations s ON s.id = rs.station_id
     LEFT JOIN packing_settings ps ON ps.organization_id = va.organization_id
     LEFT JOIN LATERAL (
       SELECT m.id, m.total_qty FROM marketplace_orders m
       WHERE m.organization_id = va.organization_id AND UPPER(m.tracking_id) = UPPER(rs.tracking_id)
       ORDER BY m.updated_at DESC NULLS LAST LIMIT 1
     ) mo ON TRUE
     WHERE va.created_at >= NOW() - INTERVAL '1 day' AND va.duration_ms IS NOT NULL
       AND ($1::uuid IS NULL OR va.organization_id = $1::uuid)
     GROUP BY s.code, ps.recording_seconds_per_item ORDER BY s.code`,
    [organizationId],
  );
  for (const row of limits.rows) {
    console.log(`Recording limit (24h): pc=${row.pc}, secondsPerItem=${row.per_item}, videos=${row.videos}, withQty=${row.with_qty}, ` +
      `qty1=${row.qty1}, qty2=${row.qty2}, qty3=${row.qty3}, qtyMore=${row.qty_more}, overLimit=${row.over_limit}, maxSeconds=${row.max_seconds}`);
  }
  await diagnoseStoragePermissionFailures(organizationId);
  } catch (err) {
    console.warn('Upload/recording diagnostics skipped:', err instanceof Error ? err.message : err);
  }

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
    console.log('Only telemetry for the exact recording with a confirmed completed upload is auto-pruned; unconfirmed pending and failed recordings are preserved.');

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
