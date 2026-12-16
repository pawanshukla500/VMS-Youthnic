import dotenv from 'dotenv';
import { describeForwardScanSource, forwardScanSslConfig, openForwardScanSource, resolveDataSyncSource } from '../forwardScan/source';

dotenv.config();

async function run() {
  console.log('=== Step 1: Checking Forward Scan Environment Configuration ===');
  const resolved = resolveDataSyncSource(process.env);
  console.log('Source env var:', resolved.envName || '(unset)');
  console.log('SSL mode:', process.env.DATA_SYNC_SSL_MODE || '(unset)');
  console.log('SSL rejectUnauthorized:', process.env.DATA_SYNC_SSL_REJECT_UNAUTHORIZED || '(unset)');

  if (!resolved.config) {
    console.error('Forward Scan source not configured:', resolved.error || 'DATA_SYNC_DATABASE_URL is missing');
    process.exit(1);
  }

  console.log('Target (redacted):', describeForwardScanSource(resolved.config));
  if (resolved.config.kind === 'postgres') {
    console.log('Resolved TLS config:', forwardScanSslConfig(resolved.config.target, process.env) ?? '(default/auto-fallback)');
  }

  console.log('\n=== Step 2: Testing Read-Only Forward Scan Connection (sync profile) ===');
  const syncSource = openForwardScanSource(resolved.config, { profile: 'sync' });
  let canWrite: boolean | null = null;
  let sampleTracking: string | null = null;

  try {
    if (syncSource.canWrite) {
      canWrite = await syncSource.canWrite();
      console.log('has_table_privilege write check (canWrite):', canWrite);
    }

    const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const orders = await syncSource.fetchOrdersSince(cutoff);
    console.log(`Fetched ${orders.length} order(s) from last 24h.`);
    if (orders.length > 0) {
      sampleTracking = orders[0].tracking_norm ?? null;
    }

    const photos = await syncSource.fetchPhotosAfter({ updatedAt: null, sku: null }, 5);
    console.log(`Fetched ${photos.length} sample SKU photo(s).`);
  } catch (err: any) {
    console.error('Forward Scan sync-profile probe failed:', err?.code || '', err?.message || err);
    process.exit(1);
  } finally {
    await syncSource.close();
  }

  if (sampleTracking) {
    console.log('\n=== Step 3: Testing Scan-Time Lookup (scan profile) ===');
    const scanSource = openForwardScanSource(resolved.config, { profile: 'scan' });
    try {
      const hit = await scanSource.fetchOrderByTracking([sampleTracking]);
      console.log('Scan-time lookup OK:', Boolean(hit));
    } catch (err: any) {
      console.error('Forward Scan scan-profile lookup failed:', err?.code || '', err?.message || err);
      process.exit(1);
    } finally {
      await scanSource.close();
    }
  }

  if (canWrite === true) {
    console.warn('\nWARNING: Login still has write privileges on Forward Scan tables (sourceCanWrite=true).');
  } else if (canWrite === false) {
    console.log('\nPASS: Login is verified SELECT-only (canWrite=false) and all Forward Scan reads succeeded.');
  }
}

run().catch((err) => {
  console.error('Fatal error:', err?.message || err);
  process.exit(1);
});
