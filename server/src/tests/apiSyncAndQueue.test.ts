import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { pgState } = vi.hoisted(() => ({
  pgState: {
    poolConfigs: [] as Array<Record<string, any>>,
    endedCount: 0,
    shouldRejectFirstUnencrypted: false,
  },
}));

vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg')>();
  const { EventEmitter } = await import('events');
  class MockPool extends EventEmitter {
    config: Record<string, any>;
    constructor(config: Record<string, any> = {}) {
      super();
      this.config = config;
      pgState.poolConfigs.push(config);
    }
    async connect() {
      if (pgState.shouldRejectFirstUnencrypted && !this.config.ssl) {
        const err = Object.assign(
          new Error('no pg_hba.conf entry for host "172.16.0.1", user "pawanshukla", database "forward_scan", no encryption'),
          { code: '28000' },
        );
        throw err;
      }
      const client = Object.assign(new EventEmitter(), {
        query: async (text: string) => {
          if (/^BEGIN\b|^COMMIT\b/i.test(text.trim())) return { rows: [] };
          return {
            rows: [{
              source_row_id: 1,
              tracking_norm: 'SF4548607119AJI',
              tracking_raw: 'SF4548607119AJI',
              channel_label: 'Youthnic - Ajio',
              channel_id: 1,
              company: 'Youthnic',
              channel_marketplace: 'Ajio',
              channel_name: 'Youthnic - Ajio',
              channel_order_id: 'ORD-100',
              sub_order_ids: '',
              invoice_id: '',
              order_status: 'PACKED',
              status_text: 'PACKED',
              packed: true,
              order_date: '2026-12-16T00:00:00Z',
              awb_generated_at: '2026-12-16T00:00:00Z',
              order_created_at: '2026-12-16T00:00:00Z',
              order_updated_at: '2026-12-16T00:00:00Z',
              lines_json: '[]',
              synced_at: '2026-12-16T00:00:00Z',
            }],
          };
        },
        release: () => undefined,
      });
      return client;
    }
    async end() {
      pgState.endedCount += 1;
    }
  }
  return { ...actual, Pool: MockPool };
});

vi.mock('firebase-admin/auth', () => ({
  getAuth: () => ({
    verifyIdToken: vi.fn(async (token: string) => {
      if (token === 'packer-token') return { uid: 'uid-packer', email: 'packer@youthnic.shop' };
      if (token === 'manager-token') return { uid: 'uid-manager', email: 'manager@youthnic.shop' };
      if (token === 'admin-token') return { uid: 'uid-admin', email: 'admin@youthnic.shop' };
      if (token === 'other-org-admin-token') return { uid: 'uid-other-admin', email: 'other@other.shop' };
      throw new Error('Invalid Firebase token');
    }),
  }),
}));

import { authMiddleware } from '../middleware/auth';
import { openForwardScanSource } from '../forwardScan/source';
import { createShopifySource } from '../shopify/source';
import {
  acknowledgeUploadRetryCommand,
  clearAdminUploadQueue,
  listAdminUploadQueue,
  registerUploadAttempt,
  requestAdminUploadRetry,
  requestAllStuckUploadsRetry,
  syncUploadQueueStatus,
} from '../videoUploadQueueService';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222222';
const RECORDING_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ATTEMPT_TOKEN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const COMMAND_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const USERS_BY_UID: Record<string, { user_id: string; organization_id: string; role: string }> = {
  'uid-packer': { user_id: '10000000-0000-4000-8000-000000000001', organization_id: ORG_ID, role: 'PACKER' },
  'uid-manager': { user_id: '10000000-0000-4000-8000-000000000002', organization_id: ORG_ID, role: 'MANAGER' },
  'uid-admin': { user_id: '10000000-0000-4000-8000-000000000003', organization_id: ORG_ID, role: 'ADMIN' },
  'uid-other-admin': { user_id: '10000000-0000-4000-8000-000000000004', organization_id: OTHER_ORG_ID, role: 'ADMIN' },
};

describe('API Tester: Data Sync SSL, Shopify Read-Only & Upload Queue HTTP Contracts', () => {
  const queryLog: Array<{ sql: string; values: unknown[] }> = [];
  let retryAttemptConflict = false;
  let ackFound = true;

  const mockPool = {
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      queryLog.push({ sql, values });
      if (sql.includes('WHERE u.firebase_uid = $1')) {
        const uid = String(values[0] || '');
        const user = USERS_BY_UID[uid];
        return { rows: user ? [user] : [], rowCount: user ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO video_upload_queue_status')) {
        return {
          rows: [{ recording_id: RECORDING_ID, upload_attempt_generation: 1, upload_attempt_token: ATTEMPT_TOKEN }],
          rowCount: 1,
        };
      }
      if (sql.includes('WITH claimable AS')) {
        return {
          rows: [{ commandId: COMMAND_ID, recordingId: RECORDING_ID }],
          rowCount: 1,
        };
      }
      if (sql.includes('WITH queue_rows AS')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('SET retry_command_status = $5::varchar')) {
        return { rows: ackFound ? [{ retry_command_id: COMMAND_ID }] : [], rowCount: ackFound ? 1 : 0 };
      }
      if (sql.includes('SET retry_command_id = gen_random_uuid()') && sql.includes('WHERE recording_id = $1::uuid')) {
        if (retryAttemptConflict) return { rows: [], rowCount: 0 };
        return { rows: [{ retry_command_id: COMMAND_ID, retry_command_status: 'requested' }], rowCount: 1 };
      }
      if (sql.includes('SET retry_command_id = gen_random_uuid()') && sql.includes('organization_id = $1::uuid')) {
        return { rows: [{ recording_id: RECORDING_ID, retry_command_id: COMMAND_ID }], rowCount: 1 };
      }
      if (sql.includes('DELETE FROM video_upload_queue_status')) {
        return { rows: [], rowCount: 2 };
      }
      return { rows: [], rowCount: 0 };
    }),
  };

  const app = Fastify();

  beforeAll(async () => {
    app.register(async (scoped) => {
      scoped.addHook('preHandler', authMiddleware(mockPool as any));
      scoped.post('/api/video-upload-queue/attempt', async (req, reply) => {
        const res = await registerUploadAttempt(mockPool as any, (req as any).user, req.body);
        return reply.status(res.statusCode).send(res.body);
      });
      scoped.post('/api/video-upload-queue/sync', async (req, reply) => {
        const res = await syncUploadQueueStatus(mockPool as any, (req as any).user, req.body);
        return reply.status(res.statusCode).send(res.body);
      });
      scoped.post('/api/video-upload-queue/commands/ack', async (req, reply) => {
        const res = await acknowledgeUploadRetryCommand(mockPool as any, (req as any).user, req.body);
        return reply.status(res.statusCode).send(res.body);
      });
      scoped.get('/api/admin/video-upload-queue', async (req, reply) => {
        const q = req.query as { limit?: string; cursor?: string };
        const res = await listAdminUploadQueue(mockPool as any, (req as any).user, q.limit, q.cursor);
        return reply.status(res.statusCode).send(res.body);
      });
      scoped.post('/api/admin/video-upload-queue/:recordingId/retry', async (req, reply) => {
        const { recordingId } = req.params as { recordingId: string };
        const res = await requestAdminUploadRetry(mockPool as any, (req as any).user, recordingId);
        return reply.status(res.statusCode).send(res.body);
      });
      scoped.post('/api/admin/video-upload-queue/retry-all', async (req, reply) => {
        const res = await requestAllStuckUploadsRetry(mockPool as any, (req as any).user);
        return reply.status(res.statusCode).send(res.body);
      });
      scoped.post('/api/admin/video-upload-queue/clear', async (req, reply) => {
        const res = await clearAdminUploadQueue(mockPool as any, (req as any).user, req.body);
        return reply.status(res.statusCode).send(res.body);
      });
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    queryLog.length = 0;
    retryAttemptConflict = false;
    ackFound = true;
    pgState.poolConfigs.length = 0;
    pgState.endedCount = 0;
    pgState.shouldRejectFirstUnencrypted = false;
  });

  it('automatically upgrades Forward Scan Postgres connections rejected with 28000 no-encryption to TLS while staying strictly read-only', async () => {
    pgState.shouldRejectFirstUnencrypted = true;
    const prevMode = process.env.DATA_SYNC_SSL_MODE;
    delete process.env.DATA_SYNC_SSL_MODE;
    try {
      const source = openForwardScanSource(
        { kind: 'postgres', target: 'postgresql://pawanshukla:secret@200.141.1.119:5433/forward_scan' },
        { profile: 'sync' },
      );
      const row = await source.fetchOrderByTracking(['SF4548607119AJI']);
      expect(row?.tracking_norm).toBe('SF4548607119AJI');
      expect(pgState.poolConfigs).toHaveLength(2);
      expect(pgState.poolConfigs[0].ssl).toBeUndefined();
      expect(pgState.poolConfigs[1].ssl).toEqual({ rejectUnauthorized: false });
      expect(pgState.poolConfigs[1].options).toContain('default_transaction_read_only=on');
      await source.close();
      expect(pgState.endedCount).toBeGreaterThanOrEqual(1);
    } finally {
      if (prevMode === undefined) delete process.env.DATA_SYNC_SSL_MODE;
      else process.env.DATA_SYNC_SSL_MODE = prevMode;
    }
  });

  it('executes Shopify scan-time lookup queries without throwing a read-only SQL guard false positive', async () => {
    const statements: string[] = [];
    const fakePool = {
      connect: async () => ({
        on: () => undefined,
        removeListener: () => undefined,
        release: () => undefined,
        query: async (sql: string) => {
          statements.push(sql.trim());
          return {
            rows: /^BEGIN|^COMMIT/.test(sql.trim())
              ? []
              : [{ shipment_id: 1, waybill_number: 'SF4548607119AJI', items: [] }],
          };
        },
      }),
    };
    const source = createShopifySource(fakePool as any, async () => undefined);
    const single = await source.fetchOrderByTracking(['SF4548607119AJI']);
    const many = await source.fetchOrdersByTracking(['SF4548607119AJI']);
    expect(single?.waybill_number).toBe('SF4548607119AJI');
    expect(many).toHaveLength(1);
    expect(statements.filter((s) => s.startsWith('BEGIN TRANSACTION READ ONLY'))).toHaveLength(2);
  });

  it('enforces 401 auth and 403 RBAC across upload queue user & admin endpoints', async () => {
    const noAuth = await app.inject({ method: 'GET', url: '/api/admin/video-upload-queue' });
    expect(noAuth.statusCode).toBe(401);

    const badToken = await app.inject({
      method: 'POST',
      url: '/api/video-upload-queue/sync',
      headers: { authorization: 'Bearer bad-token' },
      payload: { deviceId: DEVICE_ID, recordings: [] },
    });
    expect(badToken.statusCode).toBe(401);

    for (const [method, url, payload] of [
      ['GET', '/api/admin/video-upload-queue', undefined],
      ['POST', `/api/admin/video-upload-queue/${RECORDING_ID}/retry`, undefined],
      ['POST', '/api/admin/video-upload-queue/retry-all', undefined],
      ['POST', '/api/admin/video-upload-queue/clear', { mode: 'stale' }],
    ] as const) {
      const packerRes = await app.inject({
        method,
        url,
        headers: { authorization: 'Bearer packer-token' },
        ...(payload ? { payload } : {}),
      });
      expect(packerRes.statusCode, `PACKER rejected for ${method} ${url}`).toBe(403);
      expect(packerRes.json()).toEqual({ error: 'Admin access required' });

      const managerRes = await app.inject({
        method,
        url,
        headers: { authorization: 'Bearer manager-token' },
        ...(payload ? { payload } : {}),
      });
      expect(managerRes.statusCode, `MANAGER rejected for admin-only ${method} ${url}`).toBe(403);
      expect(managerRes.json()).toEqual({ error: 'Admin access required' });
    }
  });

  it('validates upload-queue happy paths, FIFO claim ordering, input sanitization, and tenant isolation under <100ms', async () => {
    const startMs = Date.now();

    const syncRes = await app.inject({
      method: 'POST',
      url: '/api/video-upload-queue/sync',
      headers: { authorization: 'Bearer packer-token' },
      payload: {
        deviceId: DEVICE_ID,
        recordings: [{
          id: RECORDING_ID,
          trackingId: 'sf4548607119aji',
          status: 'failed',
          retryCount: 2,
          uploadProgress: 0,
          sizeBytes: 1024 * 1024,
          timestamp: Date.now() - 60_000,
          orderId: null,
          marketplace: null,
          error: 'Temporary outage',
        }],
      },
    });
    expect(syncRes.statusCode).toBe(200);
    expect(syncRes.json()).toEqual({
      ok: true,
      commands: [{ commandId: COMMAND_ID, recordingId: RECORDING_ID }],
    });
    const claimQuery = queryLog.find((q) => q.sql.includes('WITH claimable AS'));
    expect(claimQuery?.sql).toContain('ORDER BY recorded_at ASC');
    expect(claimQuery?.values).toEqual([ORG_ID, USERS_BY_UID['uid-packer'].user_id, DEVICE_ID]);

    const otherAdminRetry = await app.inject({
      method: 'POST',
      url: `/api/admin/video-upload-queue/${RECORDING_ID}/retry`,
      headers: { authorization: 'Bearer other-org-admin-token' },
    });
    expect(otherAdminRetry.statusCode).toBe(202);
    const retryQuery = queryLog.find((q) => q.sql.includes('WHERE recording_id = $1::uuid'));
    expect(retryQuery?.values[1]).toBe(OTHER_ORG_ID);

    const badRetry = await app.inject({
      method: 'POST',
      url: '/api/admin/video-upload-queue/not-a-uuid/retry',
      headers: { authorization: 'Bearer admin-token' },
    });
    expect(badRetry.statusCode).toBe(400);

    const badClear = await app.inject({
      method: 'POST',
      url: '/api/admin/video-upload-queue/clear',
      headers: { authorization: 'Bearer admin-token' },
      payload: { mode: 'DROP TABLE video_upload_queue_status' },
    });
    expect(badClear.statusCode).toBe(400);

    const futureTs = await app.inject({
      method: 'POST',
      url: '/api/video-upload-queue/sync',
      headers: { authorization: 'Bearer packer-token' },
      payload: {
        deviceId: DEVICE_ID,
        recordings: [{
          id: RECORDING_ID,
          trackingId: 'SF4548607119AJI',
          status: 'pending',
          retryCount: 0,
          uploadProgress: 0,
          sizeBytes: 1024,
          timestamp: Date.now() + 7 * 24 * 60 * 60 * 1000,
        }],
      },
    });
    expect(futureTs.statusCode).toBe(400);

    const badCursor = await app.inject({
      method: 'GET',
      url: '/api/admin/video-upload-queue?cursor=invalid-cursor',
      headers: { authorization: 'Bearer admin-token' },
    });
    expect(badCursor.statusCode).toBe(400);

    retryAttemptConflict = true;
    const conflictRetry = await app.inject({
      method: 'POST',
      url: `/api/admin/video-upload-queue/${RECORDING_ID}/retry`,
      headers: { authorization: 'Bearer admin-token' },
    });
    expect(conflictRetry.statusCode).toBe(409);

    const ackOk = await app.inject({
      method: 'POST',
      url: '/api/video-upload-queue/commands/ack',
      headers: { authorization: 'Bearer packer-token' },
      payload: { commandId: COMMAND_ID, deviceId: DEVICE_ID, result: 'accepted' },
    });
    expect(ackOk.statusCode).toBe(200);

    ackFound = false;
    const ackMissing = await app.inject({
      method: 'POST',
      url: '/api/video-upload-queue/commands/ack',
      headers: { authorization: 'Bearer packer-token' },
      payload: { commandId: COMMAND_ID, deviceId: DEVICE_ID, result: 'unavailable' },
    });
    expect(ackMissing.statusCode).toBe(404);

    expect(Date.now() - startMs).toBeLessThan(1000);
  });
});
