import { Pool } from 'pg';
import dotenv from 'dotenv';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getStorage } from 'firebase-admin/storage';
import { buildPostgresPoolConfig } from '../db/poolConfig';
import { buildPurgeCountStatements, purgeRetentionDays, runRetentionPurgeBatched } from '../db/purge';

dotenv.config();

const pool = new Pool(buildPostgresPoolConfig());

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  const normalized = value.trim().toLowerCase();
  if (['true', '1', 'yes', 'y'].includes(normalized)) return true;
  if (['false', '0', 'no', 'n'].includes(normalized)) return false;
  return fallback;
}

function initFirebaseStorage() {
  let bucketName = process.env.FIREBASE_STORAGE_BUCKET;
  if (!getApps().length) {
    const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (serviceAccountJson) {
      const serviceAccount = JSON.parse(serviceAccountJson);
      bucketName = bucketName || `${serviceAccount.project_id}.firebasestorage.app`;
      initializeApp({
        credential: cert(serviceAccount),
        storageBucket: bucketName,
      });
    } else {
      initializeApp(bucketName ? { storageBucket: bucketName } : undefined);
    }
  }
  return bucketName ? getStorage().bucket(bucketName) : null;
}

async function run() {
  const dryRun = parseBool(process.env.DRY_RUN, true);
  const mappingDays = purgeRetentionDays(process.env.MAPPING_RETENTION_DAYS, 30);
  const auditDays = purgeRetentionDays(process.env.AUDIT_RETENTION_DAYS, 90);
  const intervalMin = Number(process.env.RETENTION_PURGE_INTERVAL_MINUTES ?? '1440');

  console.log('=====================================================');
  console.log('RETENTION AUTO-DELETE DIAGNOSTIC & PURGE');
  console.log(`MODE: ${dryRun ? 'DRY RUN (PREVIEW ONLY)' : 'LIVE PURGE'}`);
  console.log(`SCHEDULE INTERVAL MIN: ${intervalMin} | MAPPING_DAYS: ${mappingDays} | AUDIT_DAYS: ${auditDays}`);
  console.log('=====================================================\n');

  const policiesRes = await pool.query(
    `SELECT o.name AS org_name, mrp.organization_id, mrp.marketplace,
            mrp.video_retention_days, mrp.data_retention_days, mrp.updated_at
     FROM marketplace_retention_policies mrp
     JOIN organizations o ON o.id = mrp.organization_id
     ORDER BY o.name, mrp.marketplace`
  );
  console.log(`Configured Marketplace Retention Policies (${policiesRes.rows.length}):`);
  for (const row of policiesRes.rows) {
    console.log(
      `  - ${row.org_name} | ${row.marketplace}: video=${row.video_retention_days ?? 'forever'}d, ` +
      `data=${row.data_retention_days ?? 'forever'}d (updated ${row.updated_at})`
    );
  }

  const recentRuns = await pool.query(
    `SELECT action, resource, metadata, created_at
     FROM audit_logs
     WHERE action = 'RETENTION_PURGE'
     ORDER BY created_at DESC
     LIMIT 5`
  );
  console.log(`\nRecent RETENTION_PURGE Audit Logs (${recentRuns.rows.length}):`);
  for (const row of recentRuns.rows) {
    console.log(`  - ${row.created_at} [${row.resource}]: ${JSON.stringify(row.metadata)}`);
  }

  const countStatements = buildPurgeCountStatements(mappingDays, auditDays);
  console.log('\nCurrent Expired / Purgeable Counts:');
  for (const stmt of countStatements) {
    const res = await pool.query(stmt.text, stmt.values);
    console.log(`  - ${stmt.key}: ${res.rows[0]?.count ?? 0}`);
  }

  const missingRetentionRes = await pool.query(
    `SELECT COUNT(*)::int AS count
     FROM video_assets va
     JOIN recording_sessions rs ON rs.id = va.recording_session_id
     JOIN marketplace_retention_policies mrp
       ON mrp.organization_id = rs.organization_id
      AND LOWER(BTRIM(mrp.marketplace)) = LOWER(COALESCE(NULLIF(BTRIM(rs.marketplace), ''), 'Unassigned'))
     WHERE mrp.video_retention_days IS NOT NULL
       AND va.retention_until IS NULL`
  );
  console.log(`  - videosMissingRetentionUntilWithPolicy: ${missingRetentionRes.rows[0]?.count ?? 0}`);

  if (!dryRun) {
    const bucket = initFirebaseStorage();
    const orgs = await pool.query<{ id: string; name: string }>(`SELECT id, name FROM organizations WHERE active = TRUE`);
    for (const org of orgs.rows) {
      const result = await runRetentionPurgeBatched(pool, bucket as any, { organizationId: org.id });
      console.log(`\nPurged org ${org.name} (${org.id}):`, result);
    }
  }
}

run()
  .then(async () => {
    await pool.end();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error('Retention check failed:', err);
    await pool.end().catch(() => undefined);
    process.exit(1);
  });
