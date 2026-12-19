import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { UPLOAD_FAILURE_SCHEMA } from '../uploadFailureSchema';
import { buildAutoRetryStuckQuery, buildCompletedQueueDelete, buildUploadAttemptFenceQuery } from '../videoUploadQueue';
import { listAdminUploadQueue, pruneStaleUploadQueueRows, registerUploadAttempt, syncUploadQueueStatus } from '../videoUploadQueueService';

const uuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const ORG = uuid(1);
const OTHER_ORG = uuid(2);
const actor = (user: number) => ({ user_id: uuid(100 + user), organization_id: ORG, role: 'PACKER' });
const device = (user: number) => uuid(200 + user);
const recording = (user: number, status = 'uploading', retryCount = 0) => ({
  id: uuid(300 + user), trackingId: `SYN-${user}-12345678`,
  orderId: `ORDER-${user}`, marketplace: 'Test',
  status, retryCount, uploadProgress: 45, sizeBytes: 12345,
  timestamp: Date.now() - 3_600_000, error: status === 'failed' ? `Network loss PC-${user}` : null,
});
const token = (user: number, generation: number) => uuid(1000 + generation * 10 + user);

describe('concurrent upload telemetry against PostgreSQL', () => {
  let db: PGlite;
  const pool = {
    query: async (text: string, values: unknown[] = []) => {
      const result = await db.query(text, values);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    },
  } as unknown as Pool;

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE TABLE organizations (id UUID PRIMARY KEY);
      CREATE TABLE users (id UUID PRIMARY KEY, name TEXT, email TEXT);
      CREATE TABLE stations (id UUID PRIMARY KEY, organization_id UUID, code TEXT);
      CREATE TABLE organization_members (organization_id UUID, user_id UUID, default_station_id UUID);
      CREATE TABLE recording_sessions (id UUID PRIMARY KEY, organization_id UUID, tracking_id TEXT, started_at TIMESTAMPTZ, created_at TIMESTAMPTZ);
      CREATE TABLE video_assets (id UUID PRIMARY KEY, recording_session_id UUID, organization_id UUID, upload_status TEXT);
      INSERT INTO organizations VALUES ('${ORG}'), ('${OTHER_ORG}');
    `);
    for (let user = 0; user < 10; user++) {
      await db.query('INSERT INTO users VALUES ($1, $2, $3)', [actor(user).user_id, `Packer ${user}`, `packer-${user}@test.invalid`]);
      await db.query('INSERT INTO stations VALUES ($1, $2, $3)', [uuid(400 + user), ORG, `PC-${user}`]);
      await db.query('INSERT INTO organization_members VALUES ($1, $2, $3)', [ORG, actor(user).user_id, uuid(400 + user)]);
    }
    await db.exec(readFileSync(join(__dirname, '../db/migrations/005_video_upload_queue_status.sql'), 'utf8'));
    await db.exec(UPLOAD_FAILURE_SCHEMA);
  }, 60000);
  beforeEach(async () => {
    await db.exec('TRUNCATE video_upload_queue_status, video_upload_failures, video_assets, recording_sessions');
  });
  afterAll(async () => { await db?.close(); });

  async function register(user: number, generation = 1, retryCount = 0) {
    return registerUploadAttempt(pool, actor(user), {
      deviceId: device(user), uploadAttemptGeneration: generation,
      uploadAttemptToken: token(user, generation), recording: recording(user, 'uploading', retryCount),
    });
  }
  async function fail(user: number, generation: number) {
    return syncUploadQueueStatus(pool, actor(user), {
      deviceId: device(user),
      recordings: [{
        ...recording(user, 'failed', generation),
        uploadAttemptGeneration: generation, uploadAttemptToken: token(user, generation),
      }],
    });
  }

  it('handles ten users independently and logs all three failures without duplicates or fence regressions', async () => {
    const registered = await Promise.all(Array.from({ length: 10 }, (_, user) => register(user)));
    expect(registered.map((result) => result.statusCode)).toEqual(Array(10).fill(200));
    for (let generation = 1; generation <= 3; generation++) {
      if (generation > 1) expect((await register(7, generation, generation - 1)).statusCode).toBe(200);
      expect((await fail(7, generation)).statusCode).toBe(200);
      // Re-sent failed telemetry, including after its fence was invalidated,
      // must remain observable without granting a stale metadata commit.
      expect((await fail(7, generation)).statusCode).toBe(200);
      const fence = buildUploadAttemptFenceQuery(recording(7).id, ORG, actor(7).user_id!, device(7), generation, token(7, generation));
      expect((await db.query(fence.text, fence.values)).rows).toHaveLength(0);
    }
    const failed = await db.query<{ failure_count: number; details: { error: string; terminal: boolean } }>(
      'SELECT failure_count, details FROM video_upload_failures ORDER BY failure_count',
    );
    expect(failed.rows.map((row) => row.failure_count)).toEqual([1, 2, 3]);
    expect(failed.rows[2].details).toMatchObject({ error: 'Network loss PC-7', terminal: true });
    const healthy = await db.query("SELECT * FROM video_upload_queue_status WHERE status = 'uploading'");
    expect(healthy.rows).toHaveLength(9);
    // Superseded generation cannot undo PC-7's terminal state.
    await fail(7, 1);
    const status = await db.query<{ retry_count: number }>('SELECT retry_count FROM video_upload_queue_status WHERE recording_id = $1', [recording(7).id]);
    expect(status.rows[0].retry_count).toBe(3);
    const automatic = buildAutoRetryStuckQuery();
    expect((await db.query(automatic.text, automatic.values)).affectedRows).toBe(0);
    const monitor = await listAdminUploadQueue(pool, { ...actor(0), role: 'ADMIN' });
    const monitored = monitor.body.items as { recording_id: string; assigned_station_code: string; retry_count: number }[];
    expect(monitored).toHaveLength(10);
    expect(monitored.find((row) => row.recording_id === recording(7).id)).toMatchObject({ assigned_station_code: 'PC-7', retry_count: 3 });
  });

  it('does not let another user or organization overwrite a recording or its failure log', async () => {
    await register(7);
    await fail(7, 1);
    for (const attacker of [actor(8), { ...actor(7), organization_id: OTHER_ORG }]) {
      await syncUploadQueueStatus(pool, attacker, {
        deviceId: device(8), recordings: [{ ...recording(7, 'failed', 99), error: 'forged' }],
      });
    }
    const rows = await db.query<{ operator_user_id: string; last_error: string }>('SELECT operator_user_id, last_error FROM video_upload_queue_status');
    expect(rows.rows).toEqual([{ operator_user_id: actor(7).user_id, last_error: 'Network loss PC-7' }]);
    expect((await db.query('SELECT * FROM video_upload_failures')).rows).toHaveLength(1);
  });

  it('preserves pending and failed recordings, cleans only exact completed duplicates, and keeps the ledger', async () => {
    await syncUploadQueueStatus(pool, actor(1), { deviceId: device(1), recordings: [recording(1, 'pending')] });
    await register(7);
    await fail(7, 1);
    await db.exec("UPDATE video_upload_queue_status SET last_seen_at = NOW() - INTERVAL '30 days'");
    expect(await pruneStaleUploadQueueRows(pool)).toBe(0);
    await db.query('INSERT INTO video_assets VALUES ($1, $2, $3, $4)', [uuid(999), recording(1).id, ORG, 'completed']);
    expect(await pruneStaleUploadQueueRows(pool)).toBe(1);
    const completed = buildCompletedQueueDelete(recording(7).id, ORG, actor(7).user_id!);
    await db.query(completed.text, completed.values);
    expect((await db.query('SELECT * FROM video_upload_failures')).rows).toHaveLength(1);
  });

  it('keeps runtime and migration failure schemas equivalent and safe to repeat', async () => {
    const migration = readFileSync(join(__dirname, '../db/migrations/007_video_upload_failures.sql'), 'utf8');
    expect(migration.replace(/\s+/g, '')).toBe(UPLOAD_FAILURE_SCHEMA.replace(/\s+/g, ''));
    await register(7);
    await fail(7, 1);
    await db.exec(UPLOAD_FAILURE_SCHEMA);
    await db.exec(UPLOAD_FAILURE_SCHEMA);
    expect((await db.query('SELECT * FROM video_upload_failures')).rows).toHaveLength(1);
  });
});
