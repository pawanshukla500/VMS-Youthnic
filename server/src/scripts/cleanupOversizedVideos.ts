import { Pool } from 'pg';
import dotenv from 'dotenv';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getStorage } from 'firebase-admin/storage';
import { buildPostgresPoolConfig } from '../db/poolConfig';
import {
  cleanupOversizedVideos,
  DEFAULT_OVERSIZED_THRESHOLD_MB,
  summarizeOversizedCleanup,
} from '../db/oversizedVideos';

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
  if (!bucketName) {
    throw new Error('FIREBASE_STORAGE_BUCKET is not configured');
  }
  return getStorage().bucket(bucketName);
}

async function run() {
  const dryRun = parseBool(process.env.DRY_RUN, !process.argv.includes('--apply'));
  const keepHeld = parseBool(process.env.KEEP_HELD, true);
  const requireAlternate = parseBool(process.env.REQUIRE_ALTERNATE, false);
  const thresholdMb = Number(process.env.THRESHOLD_MB || DEFAULT_OVERSIZED_THRESHOLD_MB);
  const limit = Number(process.env.LIMIT || 1000);
  const organizationId = process.env.ORGANIZATION_ID?.trim() || null;

  console.log('=====================================================');
  console.log('FIREBASE STORAGE OVERSIZED VIDEO AUDIT & CLEANUP');
  console.log(`MODE: ${dryRun ? 'DRY RUN (NO DELETIONS)' : 'LIVE EXECUTION (DELETING MATCHED FILES)'}`);
  console.log(`THRESHOLD: > ${thresholdMb} MB | KEEP_HELD=${keepHeld} | REQUIRE_ALTERNATE=${requireAlternate}`);
  console.log('=====================================================\n');

  const bucket = initFirebaseStorage();
  const result = await cleanupOversizedVideos(pool, bucket as any, {
    organizationId,
    thresholdMb,
    dryRun,
    keepHeld,
    requireAlternate,
    limit,
  });

  console.log(`Summary: ${summarizeOversizedCleanup(result)}\n`);

  if (result.items.length === 0) {
    console.log(`No files larger than ${result.thresholdMb} MB found in Firebase Storage.`);
  } else {
    console.log(`Detailed list (${result.items.length} file(s)):`);
    for (const item of result.items) {
      const holds = item.holdReasons.length > 0 ? item.holdReasons.join(',') : 'none';
      console.log(
        `  - [${item.action.toUpperCase()}] ${item.sizeMb} MB (${item.sizeBytes} bytes) | ` +
        `path=${item.storagePath} | tracking=${item.trackingId || 'UNKNOWN'} | ` +
        `order=${item.orderId || '-'} | marketplace=${item.marketplace || '-'} | ` +
        `altVideos=${item.alternateVideoCount} | holds=${holds} | updated=${item.updatedAt || '-'}` +
        (item.error ? ` | error=${item.error}` : '')
      );
    }
  }

  if (!dryRun && result.deletedCount > 0) {
    const orgIds = new Set(
      result.items
        .filter((i) => i.action === 'deleted' && i.organizationId)
        .map((i) => String(i.organizationId))
    );
    for (const orgId of orgIds) {
      const deletedForOrg = result.items.filter((i) => i.action === 'deleted' && i.organizationId === orgId);
      await pool.query(
        `INSERT INTO audit_logs (id, organization_id, user_id, action, resource, metadata, created_at)
         VALUES (gen_random_uuid(), $1, NULL, 'OVERSIZED_VIDEO_CLEANUP', 'cli', $2::jsonb, NOW())`,
        [
          orgId,
          JSON.stringify({
            thresholdMb: result.thresholdMb,
            deletedCount: deletedForOrg.length,
            deletedBytes: deletedForOrg.reduce((sum, item) => sum + item.sizeBytes, 0),
            paths: deletedForOrg.map((item) => item.storagePath),
          }),
        ]
      ).catch((err) => console.warn('[oversized] audit log insert failed:', err instanceof Error ? err.message : err));
    }
  }

  if (result.failures > 0) {
    throw new Error(`Completed with ${result.failures} failure(s)`);
  }
}

run()
  .then(async () => {
    await pool.end();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error('Oversized video cleanup failed:', err);
    await pool.end().catch(() => undefined);
    process.exit(1);
  });
