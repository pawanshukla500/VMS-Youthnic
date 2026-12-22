import { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Pool } from 'pg';
import { isAdmin } from './middleware/auth';
import { isAcceptableStoragePath } from './security';
import {
  INTEGRATION_ENDPOINTS, INTEGRATION_PERMISSIONS, hashApiKey, newApiKey,
  integrationOpenApi, keyFields, paginationProperties, querySchema, searchProperties, textFilter, videoSearchProperties,
} from './integrationContract';

type Principal = { id: string; organization_id: string; permissions: string[]; rate_limit: number };
type Request = FastifyRequest & { integrationKey?: Principal };
type Options = {
  pool: () => Pool;
  requireAuth: (req: FastifyRequest, reply: FastifyReply) => any;
  signVideo: (path: string, expires: number) => Promise<string | null>;
};
function fail(reply: FastifyReply, status: number, code: string, message: string, req: FastifyRequest) {
  return reply.code(status).send({ error: { code, message, requestId: req.id } });
}
const idParams = { type: 'object', required: ['id'], additionalProperties: false, properties: { id: { type: 'string', format: 'uuid' } } };
const videoSelect = `SELECT va.id, va.recording_session_id, rs.tracking_id, rs.order_id, rs.marketplace,
  rs.station_id, rs.started_at, rs.ended_at, rs.created_at AS recorded_at, rs.updated_at,
  va.duration_ms, va.size_bytes, va.mime_type, va.width, va.height, va.fps,
  va.upload_status, va.uploaded_at, va.retention_until, va.review_status, va.legal_hold
  FROM video_assets va JOIN recording_sessions rs ON rs.id = va.recording_session_id
    AND rs.organization_id = va.organization_id`;
const orderSelect = `SELECT mo.id, mo.tracking_id, mo.order_id, mo.channel_order_id, mo.sub_order_ids,
  mo.marketplace, mo.status, mo.status_group, mo.shipping_company, mo.order_date,
  mo.awb_generated_at, mo.updated_at, mo.item_count, mo.total_qty,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('sku', item->>'sku', 'quantity', item->'quantity'))
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(mo.items) = 'array' THEN mo.items ELSE '[]'::jsonb END) item), '[]') AS items
  FROM marketplace_orders mo`;

export async function registerIntegrationApi(app: FastifyInstance, options: Options) {
  const db = () => options.pool();
  // Encapsulated errors never expose SQL, headers, keys, paths or signed URLs.
  function errors(scope: FastifyInstance) {
    scope.setErrorHandler((err: FastifyError, req, reply) => {
      const status = err.validation ? 400 : (err.statusCode && (err.statusCode < 500 || err.statusCode === 503) ? err.statusCode : 500);
      req.log.warn({ requestId: req.id, status }, 'Integration request failed');
      return fail(reply, status, status === 400 ? 'INVALID_REQUEST' : status === 429 ? 'RATE_LIMITED' : status === 503 ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR',
        status === 400 ? 'Invalid parameters or request body' : status === 429 ? 'Rate limit exceeded' : 'Request could not be completed', req);
    });
    scope.addHook('onRequest', async (_req, reply) => { reply.header('Cache-Control', 'no-store'); });
    // Fastify normally removes additional properties. Reject them instead so a
    // misspelled filter cannot silently turn a targeted search into a full list.
    scope.addHook('preValidation', async req => {
      const schema = req.routeOptions.schema;
      for (const [value, definition] of [[req.query, schema?.querystring], [req.body, schema?.body]] as any[]) {
        if (definition?.additionalProperties === false && value && typeof value === 'object') {
          if (Object.keys(value).some(key => !Object.hasOwn(definition.properties || {}, key))) {
            throw Object.assign(new Error('Unknown parameter'), { statusCode: 400 });
          }
        }
      }
    });
  }
  await app.register(async api => {
    errors(api);
    // The server-wide limiter runs after our onRequest hook and writes its own
    // X-RateLimit headers, so the key's budget is set as the answer leaves.
    const keyBudget = new WeakMap<FastifyRequest, { limit: number; left: number }>();
    api.addHook('onSend', async (req, reply, payload) => {
      const budget = keyBudget.get(req);
      if (budget && reply.statusCode !== 429) {
        reply.header('X-RateLimit-Limit', String(budget.limit));
        reply.header('X-RateLimit-Remaining', String(budget.left));
      }
      return payload;
    });
    api.addHook('onRequest', async (req: Request, reply) => {
      const key = req.headers['x-api-key'];
      if (typeof key !== 'string' || !/^vms_live_[A-Za-z0-9_-]{43}$/.test(key)) {
        return fail(reply, 401, 'UNAUTHORIZED', 'A valid X-API-Key is required', req);
      }
      const result = await db().query(
        `SELECT k.id, k.organization_id, k.permissions, k.rate_limit FROM integration_api_keys k
         JOIN organizations o ON o.id = k.organization_id AND o.active = TRUE
         WHERE key_hash = $1 AND disabled = FALSE AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > NOW())`, [hashApiKey(key)]);
      const principal = result.rows[0] as Principal | undefined;
      if (!principal) return fail(reply, 401, 'UNAUTHORIZED', 'A valid X-API-Key is required', req);
      req.integrationKey = principal;
      // Atomic, shared by all processes; recheck revocation/expiry during admission.
      const admitted = await db().query(
        `UPDATE integration_api_keys SET
           window_count = CASE WHEN window_start = date_trunc('minute', NOW()) THEN window_count + 1 ELSE 1 END,
           window_start = date_trunc('minute', NOW()), last_used_at = NOW(), request_count = request_count + 1
         WHERE id = $1 AND key_hash = $2 AND disabled = FALSE AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())
           AND (window_start IS DISTINCT FROM date_trunc('minute', NOW()) OR window_count < rate_limit)
         RETURNING window_count, rate_limit`, [principal.id, hashApiKey(key)]);
      if (!admitted.rows.length) {
        reply.header('Retry-After', '60');
        return fail(reply, 429, 'RATE_LIMITED', 'Key is unavailable or its minute rate limit was reached', req);
      }
      keyBudget.set(req, { limit: admitted.rows[0].rate_limit, left: Math.max(0, admitted.rows[0].rate_limit - admitted.rows[0].window_count) });
      // Any valid key may read the description of the API.
      if (req.routeOptions.url === '/api/v1/openapi.json') return;
      const endpoint = INTEGRATION_ENDPOINTS.find(e => `/api/v1${e.path.replace('{id}', ':id').replace('{trackingId}', ':trackingId')}` === req.routeOptions.url);
      if (!endpoint || !principal.permissions.includes(endpoint.permission)) {
        return fail(reply, 403, 'FORBIDDEN', 'This key does not allow this endpoint', req);
      }
    });
    api.addHook('onResponse', async (req: Request, reply) => {
      if (!req.integrationKey) return;
      await db().query(
        `INSERT INTO integration_api_usage (organization_id, api_key_id, endpoint, method, status_code, duration_ms, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [req.integrationKey.organization_id, req.integrationKey.id, req.routeOptions.url || '/api/v1/unknown',
          req.method, reply.statusCode, Math.min(2147483647, Math.round(reply.elapsedTime)), req.id.slice(0, 100)]
      ).catch(() => { req.log.warn('Integration usage log could not be saved'); });
    });
    function page(rows: any[], q: any) {
      const limit = q.limit ?? 25, offset = q.offset ?? 0;
      return { data: rows.slice(0, limit), pagination: { limit, offset, hasMore: rows.length > limit } };
    }
    function filters(req: Request, alias: 'rs' | 'mo', video = false) {
      const q = req.query as any;
      if (q.from && q.to && Date.parse(q.from) >= Date.parse(q.to)) {
        throw Object.assign(new Error('Invalid range'), { statusCode: 400 });
      }
      const values: any[] = [req.integrationKey!.organization_id];
      const where = [`${alias}.organization_id = $1`];
      const add = (sql: string, value: any) => { values.push(value); where.push(`${sql} $${values.length}`); };
      if (q.trackingId) add(`${alias}.tracking_id =`, q.trackingId.trim().toUpperCase());
      if (q.orderId) add(`${alias}.order_id =`, q.orderId);
      if (q.marketplace) add(`LOWER(${alias}.marketplace) =`, q.marketplace.toLowerCase());
      const date = alias === 'rs' ? 'created_at' : 'order_date';
      if (q.from) add(`${alias}.${date} >=`, q.from);
      if (q.to) add(`${alias}.${date} <`, q.to);
      if (video) {
        if (q.videoId) add('va.id =', q.videoId);
        if (q.stationId) add('rs.station_id =', q.stationId);
        if (q.uploadStatus) add('va.upload_status =', q.uploadStatus);
        if (q.reviewStatus) add('va.review_status =', q.reviewStatus);
      }
      return { q, values, where: ` WHERE ${where.join(' AND ')}` };
    }
    api.get('/api/v1/openapi.json', { schema: { querystring: querySchema() } }, async () => integrationOpenApi());
    api.get('/api/v1/videos', { schema: { querystring: querySchema(videoSearchProperties) } }, async (req: Request) => {
      const { q, values, where } = filters(req, 'rs', true);
      values.push((q.limit ?? 25) + 1, q.offset ?? 0);
      const res = await db().query(`${videoSelect}${where} ORDER BY rs.created_at DESC, va.id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`, values);
      return page(res.rows, q);
    });
    api.get('/api/v1/videos/:id', { schema: { params: idParams, querystring: querySchema() } }, async (req: Request, reply) => {
      const res = await db().query(`${videoSelect} WHERE va.id = $1 AND va.organization_id = $2`, [(req.params as any).id, req.integrationKey!.organization_id]);
      return res.rows.length ? { data: res.rows[0] } : fail(reply, 404, 'NOT_FOUND', 'Video not found', req);
    });
    api.get('/api/v1/videos/:id/playback', { schema: { params: idParams, querystring: querySchema() } }, async (req: Request, reply) => {
      const res = await db().query(`SELECT storage_path FROM video_assets WHERE id = $1 AND organization_id = $2 AND upload_status = 'completed'`,
        [(req.params as any).id, req.integrationKey!.organization_id]);
      const path = res.rows[0]?.storage_path;
      if (!isAcceptableStoragePath(path, req.integrationKey!.organization_id)) return fail(reply, 404, 'NOT_FOUND', 'Completed video not found', req);
      const expires = Date.now() + 300_000;
      const url = await options.signVideo(path, expires);
      return url ? { data: { url, expiresAt: new Date(expires).toISOString() } } : fail(reply, 404, 'NOT_FOUND', 'Video file not found', req);
    });
    api.get('/api/v1/orders', { schema: { querystring: querySchema(searchProperties) } }, async (req: Request) => {
      const { q, values, where } = filters(req, 'mo');
      values.push((q.limit ?? 25) + 1, q.offset ?? 0);
      const res = await db().query(`${orderSelect}${where} ORDER BY mo.order_date DESC NULLS LAST, mo.id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`, values);
      return page(res.rows, q);
    });
    api.get('/api/v1/tracking/:trackingId', { schema: {
      params: { type: 'object', required: ['trackingId'], additionalProperties: false, properties: { trackingId: textFilter } },
      querystring: querySchema(paginationProperties),
    } }, async (req: Request) => {
      const tracking = (req.params as any).trackingId.trim().toUpperCase();
      const org = req.integrationKey!.organization_id, q = req.query as any;
      const [videos, orders, mappings] = await Promise.all([
        db().query(`${videoSelect} WHERE rs.organization_id = $1 AND rs.tracking_id = $2 ORDER BY rs.created_at DESC, va.id DESC LIMIT $3 OFFSET $4`,
          [org, tracking, (q.limit ?? 25) + 1, q.offset ?? 0]),
        req.integrationKey!.permissions.includes('orders:list') ? db().query(`${orderSelect} WHERE mo.organization_id = $1 AND mo.tracking_id = $2 ORDER BY mo.id LIMIT 101`, [org, tracking]) : Promise.resolve({ rows: [] }),
        db().query(`SELECT tracking_id, order_id, marketplace, rename_order FROM marketplace_order_mappings
          WHERE organization_id = $1 AND tracking_id = $2 ORDER BY id LIMIT 101`, [org, tracking]),
      ]);
      // Related collections cannot bypass their own endpoint permissions.
      return { data: { trackingId: tracking,
        videos: req.integrationKey!.permissions.includes('videos:list') ? page(videos.rows, q) : null,
        orders: { data: orders.rows.slice(0, 100), hasMore: orders.rows.length > 100 },
        mappings: { data: mappings.rows.slice(0, 100), hasMore: mappings.rows.length > 100 } } };
    });
    api.get('/api/v1/marketplaces', { schema: { querystring: querySchema(paginationProperties) } }, async (req: Request) => {
      const q = req.query as any;
      const res = await db().query(`SELECT rs.marketplace, COUNT(*)::int AS video_count
        FROM recording_sessions rs JOIN video_assets va ON va.recording_session_id = rs.id AND va.organization_id = rs.organization_id
        WHERE rs.organization_id = $1 AND rs.marketplace IS NOT NULL
        GROUP BY rs.marketplace ORDER BY rs.marketplace LIMIT $2 OFFSET $3`, [req.integrationKey!.organization_id, (q.limit ?? 25) + 1, q.offset ?? 0]);
      return page(res.rows, q);
    });
    api.get('/api/v1/stations', { schema: { querystring: querySchema(paginationProperties) } }, async (req: Request) => {
      const q = req.query as any;
      const res = await db().query(`SELECT id, code, name, active, created_at FROM stations WHERE organization_id = $1 ORDER BY code, id LIMIT $2 OFFSET $3`,
        [req.integrationKey!.organization_id, (q.limit ?? 25) + 1, q.offset ?? 0]);
      return page(res.rows, q);
    });
  });

  await app.register(async admin => {
    errors(admin);
    admin.addHook('onRequest', options.requireAuth);
    admin.addHook('onRequest', async (req, reply) => {
      if (!isAdmin((req as any).user)) return fail(reply, 403, 'FORBIDDEN', 'Admin access required', req);
    });
    const user = (req: FastifyRequest) => (req as any).user;
    async function audit(client: any, req: FastifyRequest, action: string, id: string) {
      await client.query(`INSERT INTO audit_logs (id, organization_id, user_id, action, resource, metadata, created_at)
        VALUES (gen_random_uuid(), $1, $2, $3, $4, '{}'::jsonb, NOW())`, [user(req).organization_id, user(req).user_id, action, id]);
    }
    async function transaction<T>(fn: (client: any) => Promise<T>) {
      const client = await db().connect();
      try { await client.query('BEGIN'); const result = await fn(client); await client.query('COMMIT'); return result; }
      catch (err) { await client.query('ROLLBACK'); throw err; }
      finally { client.release(); }
    }
    admin.get('/api/admin/integrations', async () => ({ data: { endpoints: INTEGRATION_ENDPOINTS, permissions: INTEGRATION_PERMISSIONS, baseUrl: 'https://vms.youthnic.shop/api/v1' } }));
    admin.get('/api/admin/integrations/openapi.json', async () => integrationOpenApi());
    admin.get('/api/admin/integrations/keys', async req => {
      const res = await db().query(`SELECT ${keyFields} FROM integration_api_keys WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 500`, [user(req).organization_id]);
      return { data: res.rows };
    });
    const keyBody = { type: 'object', additionalProperties: false, required: ['name', 'permissions', 'expiresAt'], properties: {
      name: { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' },
      permissions: { type: 'array', minItems: 1, maxItems: INTEGRATION_PERMISSIONS.length, uniqueItems: true, items: { type: 'string', enum: INTEGRATION_PERMISSIONS } },
      expiresAt: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] },
      rateLimit: { type: 'integer', minimum: 1, maximum: 300, default: 60 },
    } };
    admin.post('/api/admin/integrations/keys', { schema: { body: keyBody }, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
      const body = req.body as any;
      if (body.expiresAt !== null && Date.parse(body.expiresAt) <= Date.now()) return fail(reply, 400, 'INVALID_REQUEST', 'Expiration must be in the future', req);
      const secret = newApiKey();
      const row = await transaction(async client => {
        // Serialize org provisioning to bound key-list size and credential sprawl.
        await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [user(req).organization_id]);
        const count = await client.query('SELECT COUNT(*)::int AS count FROM integration_api_keys WHERE organization_id = $1', [user(req).organization_id]);
        if (count.rows[0].count >= 500) throw Object.assign(new Error('Key limit'), { statusCode: 400 });
        const res = await client.query(`INSERT INTO integration_api_keys (organization_id, name, key_hash, key_prefix, permissions, expires_at, rate_limit, created_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${keyFields}`,
          [user(req).organization_id, body.name.trim(), secret.hash, secret.prefix, body.permissions, body.expiresAt, body.rateLimit, user(req).user_id]);
        await audit(client, req, 'API_KEY_CREATED', res.rows[0].id);
        return res.rows[0];
      });
      return reply.code(201).send({ data: row, key: secret.key });
    });
    admin.patch('/api/admin/integrations/keys/:id', { schema: { params: idParams, body: {
      type: 'object', additionalProperties: false, required: ['disabled'], properties: { disabled: { type: 'boolean' } },
    } } }, async (req, reply) => {
      const disabled = (req.body as any).disabled;
      const row = await transaction(async client => {
        const res = await client.query(`UPDATE integration_api_keys SET disabled = $1 WHERE id = $2 AND organization_id = $3 AND revoked_at IS NULL RETURNING ${keyFields}`,
          [disabled, (req.params as any).id, user(req).organization_id]);
        if (res.rows[0]) await audit(client, req, disabled ? 'API_KEY_DISABLED' : 'API_KEY_ENABLED', res.rows[0].id);
        return res.rows[0];
      });
      return row ? { data: row } : fail(reply, 404, 'NOT_FOUND', 'Active key not found', req);
    });
    for (const action of ['revoke', 'rotate'] as const) {
      admin.post(`/api/admin/integrations/keys/:id/${action}`, { schema: { params: idParams, body: { type: 'object', additionalProperties: false, properties: {} } },
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
        const secret = newApiKey();
        const row = await transaction(async client => {
          const res = await client.query(`UPDATE integration_api_keys SET
            ${action === 'revoke' ? 'revoked_at = NOW()' : 'key_hash = $3, key_prefix = $4'}
            WHERE id = $1 AND organization_id = $2 AND revoked_at IS NULL
            ${action === 'rotate' ? 'AND disabled = FALSE AND (expires_at IS NULL OR expires_at > NOW())' : ''}
            RETURNING ${keyFields}`, action === 'revoke' ? [(req.params as any).id, user(req).organization_id]
            : [(req.params as any).id, user(req).organization_id, secret.hash, secret.prefix]);
          if (res.rows[0]) await audit(client, req, action === 'revoke' ? 'API_KEY_REVOKED' : 'API_KEY_ROTATED', res.rows[0].id);
          return res.rows[0];
        });
        return row ? { data: row, ...(action === 'rotate' ? { key: secret.key } : {}) } : fail(reply, 404, 'NOT_FOUND', 'Eligible key not found', req);
      });
    }
    admin.get('/api/admin/integrations/usage', { schema: { querystring: querySchema({
      ...paginationProperties, keyId: { type: 'string', format: 'uuid' }, from: searchProperties.from, to: searchProperties.to,
      status: { type: 'integer', minimum: 100, maximum: 599 },
    }) } }, async (req, reply) => {
      const q = req.query as any;
      if (q.from && q.to && Date.parse(q.from) >= Date.parse(q.to)) return fail(reply, 400, 'INVALID_REQUEST', 'from must precede to', req);
      const values: any[] = [user(req).organization_id];
      let where = 'organization_id = $1';
      for (const [key, column, op] of [['keyId', 'api_key_id', '='], ['from', 'created_at', '>='], ['to', 'created_at', '<'], ['status', 'status_code', '=']]) {
        if (q[key] !== undefined) { values.push(q[key]); where += ` AND ${column} ${op} $${values.length}`; }
      }
      values.push((q.limit ?? 25) + 1, q.offset ?? 0);
      const res = await db().query(`SELECT id, api_key_id, endpoint, method, status_code, duration_ms, request_id, created_at
        FROM integration_api_usage WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`, values);
      return { data: res.rows.slice(0, q.limit ?? 25), pagination: { limit: q.limit ?? 25, offset: q.offset ?? 0, hasMore: res.rows.length > (q.limit ?? 25) } };
    });
  });
}
