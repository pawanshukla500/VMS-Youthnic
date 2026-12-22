import Fastify, { FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerIntegrationApi } from '../integrationApi';
import { ensureIntegrationTables } from '../integrationSchema';
import { hashApiKey, INTEGRATION_ENDPOINTS, INTEGRATION_PERMISSIONS, newApiKey } from '../integrationContract';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const VIDEO = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_VIDEO = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SESSION = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const STATION = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ADMIN = { authorization: 'Bearer admin' };
const KEY_PATH = '/api/admin/integrations/keys';

describe('Integration API against isolated PostgreSQL', () => {
  let db: PGlite, app: FastifyInstance;
  const sign = vi.fn(async (_path: string, _expires: number): Promise<string | null> => 'https://storage.example/signed');
  async function sql(text: string, values: any[] = []) {
    if (text.includes('CREATE TABLE IF NOT EXISTS integration_api_keys')) {
      await db.exec(text); return { rows: [], rowCount: 0 };
    }
    const res = await db.query(text, values);
    return { rows: res.rows, rowCount: res.affectedRows || res.rows.length };
  }
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE TABLE organizations (id UUID PRIMARY KEY, active BOOLEAN DEFAULT TRUE);
      CREATE TABLE users (id UUID PRIMARY KEY);
      CREATE TABLE audit_logs (id UUID PRIMARY KEY, organization_id UUID, user_id UUID, action TEXT, resource TEXT, metadata JSONB, created_at TIMESTAMPTZ);
      CREATE TABLE recording_sessions (id UUID PRIMARY KEY, organization_id UUID, tracking_id TEXT, order_id TEXT, marketplace TEXT,
        station_id UUID, started_at TIMESTAMPTZ, ended_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE video_assets (id UUID PRIMARY KEY, organization_id UUID, recording_session_id UUID, storage_path TEXT,
        duration_ms BIGINT, size_bytes BIGINT, mime_type TEXT, width INT, height INT, fps NUMERIC, upload_status TEXT,
        uploaded_at TIMESTAMPTZ, retention_until TIMESTAMPTZ, review_status TEXT, legal_hold BOOLEAN);
      CREATE TABLE marketplace_orders (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), organization_id UUID, tracking_id TEXT,
        order_id TEXT, channel_order_id TEXT, sub_order_ids TEXT, marketplace TEXT, status TEXT, status_group TEXT,
        shipping_company TEXT, order_date TIMESTAMPTZ DEFAULT NOW(), awb_generated_at TIMESTAMPTZ, updated_at TIMESTAMPTZ,
        item_count INT, total_qty INT, items JSONB);
      CREATE TABLE marketplace_order_mappings (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), organization_id UUID, tracking_id TEXT, order_id TEXT, marketplace TEXT, rename_order BOOLEAN);
      CREATE TABLE stations (id UUID PRIMARY KEY, organization_id UUID, code TEXT, name TEXT, active BOOLEAN, created_at TIMESTAMPTZ);
      INSERT INTO organizations (id) VALUES ('${ORG}'), ('${OTHER}');
      INSERT INTO users VALUES ('${USER}');
      INSERT INTO recording_sessions (id, organization_id, tracking_id, order_id, marketplace, station_id)
        VALUES ('${SESSION}', '${ORG}', 'SF4729054594FPL', 'FN6042808575', 'Ajio', '${STATION}'),
        ('${OTHER_VIDEO}', '${OTHER}', 'SF4729054594FPL', 'FN6042808575', 'Ajio', NULL);
      INSERT INTO video_assets (id, organization_id, recording_session_id, storage_path, upload_status, review_status)
        VALUES ('${VIDEO}', '${ORG}', '${SESSION}', 'packing-videos/${ORG}/video.webm', 'completed', 'none'),
        ('${OTHER_VIDEO}', '${OTHER}', '${OTHER_VIDEO}', 'packing-videos/${OTHER}/video.webm', 'completed', 'none');
      INSERT INTO marketplace_orders (organization_id, tracking_id, order_id, marketplace, items)
        VALUES ('${ORG}', 'SF4729054594FPL', 'FN6042808575', 'Ajio', '[{"sku":"TEST_XL","quantity":2,"buyerEmail":"private@example.test"}]'),
        ('${OTHER}', 'SF4729054594FPL', 'FN6042808575', 'Ajio', '[]');
      INSERT INTO marketplace_order_mappings (organization_id, tracking_id, order_id, marketplace, rename_order)
        VALUES ('${ORG}', 'SF4729054594FPL', 'FN6042808575', 'Ajio', TRUE);
      INSERT INTO stations VALUES ('${STATION}', '${ORG}', 'S1', 'Station 1', TRUE, NOW());
    `);
    const pool: any = { query: sql, connect: async () => ({ query: sql, release: () => {} }) };
    await ensureIntegrationTables(pool);
    await ensureIntegrationTables(pool);
    app = Fastify();
    // Isolate edge/IP admission between requests; the shared database key
    // limiter remains enabled and is exercised with concurrent requests below.
    await app.register(rateLimit, { max: 10000, timeWindow: '1 minute', keyGenerator: req => req.id });
    await registerIntegrationApi(app, {
      pool: () => pool, signVideo: sign,
      requireAuth: async (req, reply) => {
        const token = req.headers.authorization?.slice(7);
        if (!['admin', 'manager', 'packer', 'other'].includes(token || '')) return reply.code(401).send({ error: 'Login required' });
        (req as any).user = { user_id: USER, organization_id: token === 'other' ? OTHER : ORG,
          role: token === 'manager' ? 'MANAGER' : token === 'packer' ? 'PACKER' : 'admin' };
      },
    });
    await app.ready();
  }, 60000);
  beforeEach(async () => {
    await db.exec('DELETE FROM integration_api_usage; DELETE FROM integration_api_keys; DELETE FROM audit_logs;');
    sign.mockClear();
    await sql('UPDATE organizations SET active = TRUE');
    await sql(`UPDATE video_assets SET storage_path = $1, upload_status = 'completed' WHERE id = $2`, [`packing-videos/${ORG}/video.webm`, VIDEO]);
  });
  afterAll(async () => { await app?.close(); await db?.close(); });
  async function create(permissions: readonly string[] = INTEGRATION_PERMISSIONS, extra: Record<string, any> = {}) {
    // Insert through the actual route, not a mocked credential fixture.
    const response = await app.inject({ method: 'POST', url: KEY_PATH, headers: ADMIN,
      payload: { name: 'Warehouse integration', permissions, expiresAt: null, ...extra } });
    expect(response.statusCode, response.body).toBe(201);
    return response.json();
  }
  const get = (url: string, key: string) => app.inject({ url, headers: { 'x-api-key': key } });
  it('generates 256-bit keys, persists only hashes, reveals full key once and audits without secrets', async () => {
    const issued = await create();
    expect(issued.key).toMatch(/^vms_live_[A-Za-z0-9_-]{43}$/);
    const stored: any = (await sql('SELECT * FROM integration_api_keys')).rows[0];
    expect(stored.key_hash).toBe(hashApiKey(issued.key));
    const list = await app.inject({ url: KEY_PATH, headers: ADMIN });
    expect(list.body).not.toContain(issued.key);
    expect(list.body).not.toContain(stored.key_hash);
    const audit = await sql('SELECT * FROM audit_logs');
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows)).not.toContain(issued.key);
    expect(issued.data.expires_at).toBeNull();
    expect(newApiKey().key).not.toBe(issued.key);
  });
  it('rejects missing, malformed and invalid keys and Firebase tokens on external routes', async () => {
    for (const key of ['', 'invalid', newApiKey().key]) expect((await get('/api/v1/videos', key)).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/v1/videos', headers: ADMIN })).statusCode).toBe(401);
  });
  it('rejects expired, disabled, revoked keys and inactive organizations, accepts never-expiring keys', async () => {
    const issued = await create();
    expect((await get('/api/v1/videos', issued.key)).statusCode).toBe(200);
    for (const mutation of ["expires_at = NOW() - INTERVAL '1 hour'", 'disabled = TRUE', 'revoked_at = NOW()']) {
      await sql(`UPDATE integration_api_keys SET expires_at = NULL, disabled = FALSE, revoked_at = NULL`);
      await sql(`UPDATE integration_api_keys SET ${mutation}`);
      expect((await get('/api/v1/videos', issued.key)).statusCode).toBe(401);
    }
    await sql('UPDATE integration_api_keys SET revoked_at = NULL');
    await sql('UPDATE organizations SET active = FALSE WHERE id = $1', [ORG]);
    expect((await get('/api/v1/videos', issued.key)).statusCode).toBe(401);
  });
  it('supports future expiry and rejects invalid provisioning input', async () => {
    await create(undefined, { expiresAt: new Date(Date.now() + 86400000).toISOString() });
    for (const change of [
      { name: ' ' }, { permissions: [] }, { permissions: ['admin:*'] }, { permissions: ['videos:list', 'videos:list'] },
      { expiresAt: '2020-01-01T00:00:00Z' }, { expiresAt: 'tomorrow' }, { rateLimit: 301 }, { unexpected: true },
    ]) {
      const res = await app.inject({ method: 'POST', url: KEY_PATH, headers: ADMIN,
        payload: { name: 'test', permissions: ['videos:list'], expiresAt: null, ...change } });
      expect(res.statusCode, res.body).toBe(400);
    }
  });
  it('searches tracking, exact case-sensitive order, video, marketplace, station and UTC date ranges without tenant leaks', async () => {
    const { key } = await create();
    for (const filter of ['trackingId=sf4729054594fpl', 'orderId=FN6042808575', `videoId=${VIDEO}`, 'marketplace=ajio',
      `stationId=${STATION}`, 'from=2020-01-01T00%3A00%3A00Z&to=2099-01-01T00%3A00%3A00Z', 'uploadStatus=completed&reviewStatus=none']) {
      const res = await get(`/api/v1/videos?${filter}`, key);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.map((r: any) => r.id)).toEqual([VIDEO]);
      expect(res.body).not.toContain('storage_path');
      expect(res.body).not.toContain(OTHER_VIDEO);
    }
    expect((await get('/api/v1/videos?orderId=fn6042808575', key)).json().data).toEqual([]);
    expect((await get(`/api/v1/videos/${OTHER_VIDEO}`, key)).statusCode).toBe(404);
    expect((await get(`/api/v1/videos/${OTHER_VIDEO}/playback`, key)).statusCode).toBe(404);
    const order = await get('/api/v1/orders?orderId=FN6042808575', key);
    expect(order.statusCode, order.body).toBe(200);
    expect(order.json().data[0].items).toEqual([{ sku: 'TEST_XL', quantity: 2 }]);
    expect(order.body).not.toContain('buyerEmail');
  });
  it('validates unknown, repeated, oversized, injection, date and pagination filters', async () => {
    const { key } = await create();
    for (const url of ['/api/v1/videos?limti=20', '/api/v1/videos?limit=101', '/api/v1/videos?offset=-1',
      '/api/v1/videos?offset=10001', '/api/v1/videos?limit=NaN', '/api/v1/videos?limit=1&limit=2',
      '/api/v1/videos?from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z', '/api/v1/videos?from=yesterday',
      '/api/v1/videos/not-a-uuid', '/api/v1/videos?uploadStatus=bad', `/api/v1/videos?orderId=${'a'.repeat(129)}`]) {
      expect((await get(url, key)).statusCode, url).toBe(400);
    }
    expect((await get("/api/v1/videos?orderId=' OR 1=1 --", key)).json().data).toEqual([]);
  });
  it('paginates results deterministically and returns associated tracking data with independent permission gates', async () => {
    const { key } = await create();
    expect((await get('/api/v1/videos?limit=1&offset=1', key)).json().data).toEqual([]);
    const history = (await get('/api/v1/tracking/sf4729054594fpl', key)).json().data;
    expect(history.videos.data).toHaveLength(1);
    expect(history.orders.data).toHaveLength(1);
    expect(history.mappings.data).toHaveLength(1);
    const narrow = await create(['tracking:read']);
    const restricted = (await get('/api/v1/tracking/SF4729054594FPL', narrow.key)).json().data;
    expect(restricted.videos).toBeNull();
    expect(restricted.orders.data).toEqual([]);
    expect((await get('/api/v1/videos', narrow.key)).statusCode).toBe(403);
  });
  it('enforces every endpoint permission', async () => {
    for (const endpoint of INTEGRATION_ENDPOINTS) {
      const issued = await create([endpoint.permission]);
      const path = '/api/v1' + endpoint.path.replace('{id}', VIDEO).replace('{trackingId}', 'SF4729054594FPL');
      expect((await get(path, issued.key)).statusCode, path).toBe(200);
      for (const other of INTEGRATION_ENDPOINTS.filter(e => e.permission !== endpoint.permission)) {
        const denied = '/api/v1' + other.path.replace('{id}', VIDEO).replace('{trackingId}', 'SF4729054594FPL');
        expect((await get(denied, issued.key)).statusCode, denied).toBe(403);
      }
    }
  });
  it('issues bounded, non-cacheable signed URLs only for completed owned files and safe paths', async () => {
    const issued = await create(['videos:playback']);
    const before = Date.now();
    const res = await get(`/api/v1/videos/${VIDEO}/playback`, issued.key);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Date.parse(res.json().data.expiresAt) - before).toBeGreaterThanOrEqual(300000);
    expect(sign.mock.calls[0][0]).toBe(`packing-videos/${ORG}/video.webm`);
    await sql('UPDATE video_assets SET storage_path = $1 WHERE id = $2', [`packing-videos/${OTHER}/video.webm`, VIDEO]);
    expect((await get(`/api/v1/videos/${VIDEO}/playback`, issued.key)).statusCode).toBe(404);
    await sql(`UPDATE video_assets SET storage_path = $1, upload_status = 'pending' WHERE id = $2`, [`packing-videos/${ORG}/video.webm`, VIDEO]);
    expect((await get(`/api/v1/videos/${VIDEO}/playback`, issued.key)).statusCode).toBe(404);
    await sql(`UPDATE video_assets SET upload_status = 'completed' WHERE id = $1`, [VIDEO]);
    sign.mockResolvedValueOnce(null);
    expect((await get(`/api/v1/videos/${VIDEO}/playback`, issued.key)).statusCode).toBe(404);
    sign.mockRejectedValueOnce(new Error('private SQL secret details'));
    const failure = await get(`/api/v1/videos/${VIDEO}/playback`, issued.key);
    expect(failure.statusCode).toBe(500);
    expect(failure.body).not.toContain('private');
    sign.mockRejectedValueOnce(Object.assign(new Error('Storage unavailable'), { statusCode: 503 }));
    const unavailable = await get(`/api/v1/videos/${VIDEO}/playback`, issued.key);
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json().error.code).toBe('SERVICE_UNAVAILABLE');
  });
  it('atomically rate-limits concurrent requests and logs without query values or credentials', async () => {
    const { key, data } = await create(['videos:list'], { rateLimit: 2 });
    const responses = await Promise.all(Array.from({ length: 5 }, () => get('/api/v1/videos?orderId=FN6042808575', key)));
    expect(responses.filter(r => r.statusCode === 200)).toHaveLength(2);
    expect(responses.filter(r => r.statusCode === 429)).toHaveLength(3);
    expect(responses.find(r => r.statusCode === 429)!.headers['retry-after']).toBe('60');
    const logs = await app.inject({ url: '/api/admin/integrations/usage', headers: ADMIN });
    expect(logs.json().data).toHaveLength(5);
    expect(logs.body).not.toContain(key);
    expect(logs.body).not.toContain('FN6042808575');
    const stored: any = (await sql('SELECT last_used_at, request_count FROM integration_api_keys WHERE id = $1', [data.id])).rows[0];
    expect(stored.last_used_at).toBeTruthy();
    expect(Number(stored.request_count)).toBe(2);
    await sql("UPDATE integration_api_keys SET window_start = NOW() - INTERVAL '2 minutes'");
    expect((await get('/api/v1/videos', key)).statusCode).toBe(200);
  });
  it("reports the key's own limit even though the server-wide limiter also runs", async () => {
    const { key } = await create(['videos:list'], { rateLimit: 120 });
    const first = await get('/api/v1/videos', key);
    expect(first.headers['x-ratelimit-limit']).toBe('120');
    expect(first.headers['x-ratelimit-remaining']).toBe('119');
    expect((await get('/api/v1/videos', key)).headers['x-ratelimit-remaining']).toBe('118');
  });
  it('refuses a key from the moment it expires, without repeating it back', async () => {
    const { key, data } = await create(['videos:list'], { expiresAt: new Date(Date.now() + 7200_000).toISOString() });
    expect((await get('/api/v1/videos', key)).statusCode).toBe(200);
    await sql("UPDATE integration_api_keys SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [data.id]);
    const expired = await get('/api/v1/videos', key);
    expect(expired.statusCode).toBe(401);
    expect(expired.json().error.code).toBe('UNAUTHORIZED');
    expect(expired.body).not.toContain(key);
  });
  it('restricts all admin routes to Firebase admins, scopes management to the organization, and rotates/revokes permanently', async () => {
    const issued = await create();
    for (const headers of [{}, { authorization: 'Bearer packer' }, { authorization: 'Bearer manager' }, { 'x-api-key': issued.key }]) {
      for (const url of ['/api/admin/integrations', KEY_PATH, '/api/admin/integrations/usage', '/api/admin/integrations/openapi.json']) {
        expect((await app.inject({ url, headers })).statusCode).toBe(headers.authorization ? 403 : 401);
      }
      expect((await app.inject({ method: 'POST', url: KEY_PATH, headers, payload: { name: 'attack', permissions: ['videos:list'], expiresAt: null } })).statusCode).toBe(headers.authorization ? 403 : 401);
    }
    for (const action of ['rotate', 'revoke']) {
      expect((await app.inject({ method: 'POST', url: `${KEY_PATH}/${issued.data.id}/${action}`, headers: { authorization: 'Bearer other' }, payload: {} })).statusCode).toBe(404);
      for (const role of ['manager', 'packer']) {
        expect((await app.inject({ method: 'POST', url: `${KEY_PATH}/${issued.data.id}/${action}`, headers: { authorization: `Bearer ${role}` }, payload: {} })).statusCode).toBe(403);
      }
    }
    for (const role of ['manager', 'packer', 'other']) {
      expect((await app.inject({ method: 'PATCH', url: `${KEY_PATH}/${issued.data.id}`, headers: { authorization: `Bearer ${role}` }, payload: { disabled: true } })).statusCode).toBe(role === 'other' ? 404 : 403);
    }
    const update = (disabled: boolean) => app.inject({ method: 'PATCH', url: `${KEY_PATH}/${issued.data.id}`, headers: ADMIN, payload: { disabled } });
    await update(true);
    expect((await get('/api/v1/videos', issued.key)).statusCode).toBe(401);
    await update(false);
    expect((await get('/api/v1/videos', issued.key)).statusCode).toBe(200);
    const rotated = await app.inject({ method: 'POST', url: `${KEY_PATH}/${issued.data.id}/rotate`, headers: ADMIN, payload: {} });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.json().key).not.toBe(issued.key);
    expect((await get('/api/v1/videos', issued.key)).statusCode).toBe(401);
    expect((await get('/api/v1/videos', rotated.json().key)).statusCode).toBe(200);
    await app.inject({ method: 'POST', url: `${KEY_PATH}/${issued.data.id}/revoke`, headers: ADMIN, payload: {} });
    expect((await get('/api/v1/videos', rotated.json().key)).statusCode).toBe(401);
    expect((await update(false)).statusCode).toBe(404);
  });
  it('filters usage by key/status/date and paginates real results', async () => {
    const issued = await create(['videos:list']);
    await get('/api/v1/videos', issued.key);
    await get('/api/v1/orders', issued.key);
    const response = await app.inject({ url: `/api/admin/integrations/usage?keyId=${issued.data.id}&status=403&from=2020-01-01T00:00:00Z&to=2099-01-01T00:00:00Z`, headers: ADMIN });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toHaveLength(1);
    expect(response.json().data[0].endpoint).toBe('/api/v1/orders');
    const page = await app.inject({ url: '/api/admin/integrations/usage?limit=1', headers: ADMIN });
    expect(page.json().pagination.hasMore).toBe(true);
    const other = await app.inject({ url: '/api/admin/integrations/usage', headers: { authorization: 'Bearer other' } });
    expect(other.json().data).toEqual([]);
    expect((await app.inject({ url: '/api/admin/integrations/usage?from=2099-01-01T00:00:00Z&to=2020-01-01T00:00:00Z', headers: ADMIN })).statusCode).toBe(400);
  });
  it('serves an authenticated OpenAPI contract whose endpoints and documented filters execute', async () => {
    const { key } = await create();
    const doc = await app.inject({ url: '/api/admin/integrations/openapi.json', headers: ADMIN });
    expect(doc.statusCode).toBe(200);
    const spec = doc.json();
    expect(spec.openapi).toBe('3.0.3');
    expect(Object.keys(spec.paths)).toHaveLength(7);
    for (const path of Object.keys(spec.paths)) {
      expect(spec.paths[path].get.responses['503'].content['application/json'].example.error.code).toBe('SERVICE_UNAVAILABLE');
      const res = await get('/api/v1' + path.replace('{id}', VIDEO).replace('{trackingId}', 'SF4729054594FPL'), key);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toHaveProperty('data');
    }
    expect((await get('/api/v1/videos?trackingId=SF4729054594FPL', key)).json().data).toHaveLength(1);
    expect((await get('/api/v1/videos?orderId=FN6042808575', key)).json().data).toHaveLength(1);
  });
});
