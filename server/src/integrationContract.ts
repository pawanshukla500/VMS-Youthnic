import { createHash, randomBytes } from 'crypto';

export const INTEGRATION_ENDPOINTS = [
  { path: '/videos', permission: 'videos:list', summary: 'Search video records', kind: 'videos' },
  { path: '/videos/{id}', permission: 'videos:read', summary: 'Get one video and recording', kind: 'video' },
  { path: '/videos/{id}/playback', permission: 'videos:playback', summary: 'Issue a five-minute signed video URL', kind: 'playback' },
  { path: '/orders', permission: 'orders:list', summary: 'Search retained order and SKU information', kind: 'orders' },
  { path: '/tracking/{trackingId}', permission: 'tracking:read', summary: 'Get shipment recording history and order mappings', kind: 'tracking' },
  { path: '/marketplaces', permission: 'marketplaces:list', summary: 'List marketplaces with video counts', kind: 'marketplaces' },
  { path: '/stations', permission: 'stations:list', summary: 'List packing stations', kind: 'stations' },
] as const;
export const INTEGRATION_PERMISSIONS = INTEGRATION_ENDPOINTS.map(e => e.permission);
export const hashApiKey = (key: string) => createHash('sha256').update(key).digest('hex');
export function newApiKey() {
  const key = `vms_live_${randomBytes(32).toString('base64url')}`;
  return { key, hash: hashApiKey(key), prefix: key.slice(0, 17) };
}
export const textFilter = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[^\\u0000-\\u001f\\u007f]+$' };
export const paginationProperties = {
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
  offset: { type: 'integer', minimum: 0, maximum: 10000, default: 0 },
};
export const searchProperties = {
  ...paginationProperties,
  trackingId: textFilter, orderId: textFilter, marketplace: textFilter,
  from: { type: 'string', format: 'date-time' },
  to: { type: 'string', format: 'date-time' },
};
export const videoSearchProperties = {
  ...searchProperties, videoId: { type: 'string', format: 'uuid' }, stationId: { type: 'string', format: 'uuid' },
  uploadStatus: { type: 'string', enum: ['pending', 'uploading', 'completed', 'failed'] },
  reviewStatus: { type: 'string', enum: ['none', 'disputed', 'resolved'] },
};
export function querySchema(properties: Record<string, unknown> = {}) {
  return { type: 'object', additionalProperties: false, properties };
}
export const keyFields = `id, name, key_prefix, permissions, expires_at, disabled, revoked_at,
  created_at, last_used_at, request_count, rate_limit`;

const nullableText = { type: 'string', nullable: true };
const nullableDate = { ...nullableText, format: 'date-time' };
const nullableId = { ...nullableText, format: 'uuid' };
const bigNumber = { oneOf: [{ type: 'string', pattern: '^[0-9]+$' }, { type: 'number' }], nullable: true };
const pagination = { type: 'object', required: ['limit', 'offset', 'hasMore'], properties: {
  limit: { type: 'integer' }, offset: { type: 'integer' }, hasMore: { type: 'boolean' },
} };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const list = (name: string) => ({ type: 'object', required: ['data', 'pagination'],
  properties: { data: { type: 'array', items: ref(name) }, pagination } });
export const integrationSchemas = {
  Video: { type: 'object', properties: {
    id: { type: 'string', format: 'uuid' }, recording_session_id: nullableId, tracking_id: nullableText, order_id: nullableText,
    marketplace: nullableText, station_id: nullableId, started_at: nullableDate, ended_at: nullableDate, recorded_at: nullableDate,
    updated_at: nullableDate, duration_ms: { ...bigNumber, description: 'Duration in milliseconds.' },
    size_bytes: { ...bigNumber, description: 'Size in bytes; PostgreSQL BIGINT values are serialized as decimal strings.' },
    mime_type: nullableText, width: { type: 'integer', nullable: true }, height: { type: 'integer', nullable: true },
    fps: bigNumber, upload_status: nullableText, uploaded_at: nullableDate, retention_until: nullableDate,
    review_status: nullableText, legal_hold: { type: 'boolean', nullable: true },
  } },
  Order: { type: 'object', properties: {
    id: nullableId, tracking_id: nullableText, order_id: nullableText, channel_order_id: nullableText, sub_order_ids: nullableText,
    marketplace: nullableText, status: nullableText, status_group: nullableText, shipping_company: nullableText,
    order_date: nullableDate, awb_generated_at: nullableDate, updated_at: nullableDate,
    item_count: { type: 'integer', nullable: true }, total_qty: { type: 'integer', nullable: true },
    items: { type: 'array', items: { type: 'object', properties: { sku: nullableText, quantity: { type: 'number', nullable: true } } } },
  } },
  Playback: { type: 'object', required: ['url', 'expiresAt'], properties: {
    url: { type: 'string', format: 'uri', description: 'Secret bearer URL. Do not log or persist beyond expiry.' },
    expiresAt: { type: 'string', format: 'date-time' },
  } },
  Station: { type: 'object', properties: { id: nullableId, code: nullableText, name: nullableText,
    active: { type: 'boolean' }, created_at: nullableDate } },
  Marketplace: { type: 'object', properties: { marketplace: { type: 'string' }, video_count: { type: 'integer' } } },
  Tracking: { type: 'object', properties: {
    trackingId: { type: 'string' }, videos: { ...list('Video'), nullable: true },
    orders: { type: 'object', properties: { data: { type: 'array', items: ref('Order') }, hasMore: { type: 'boolean' } } },
    mappings: { type: 'object', properties: { hasMore: { type: 'boolean' }, data: { type: 'array', items: {
      type: 'object', properties: { tracking_id: nullableText, order_id: nullableText, marketplace: nullableText, rename_order: { type: 'boolean' } },
    } } } },
  } },
  Error: { type: 'object', required: ['error'], properties: { error: {
    type: 'object', required: ['code', 'message', 'requestId'],
    properties: { code: { type: 'string' }, message: { type: 'string' }, requestId: { type: 'string' } },
  } } },
};
export const integrationExamples: Record<string, unknown> = {
  videos: { data: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', tracking_id: 'SF0000000001FPL', order_id: 'FN0000000001', marketplace: 'Ajio', upload_status: 'completed', recorded_at: '2026-12-18T12:00:00Z', duration_ms: '20000', size_bytes: '5000000' }], pagination: { limit: 25, offset: 0, hasMore: false } },
  video: { data: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', tracking_id: 'SF0000000001FPL', order_id: 'FN0000000001', marketplace: 'Ajio', upload_status: 'completed', recorded_at: '2026-12-18T12:00:00Z' } },
  playback: { data: { url: 'https://storage.googleapis.com/bucket/video?signature=EXAMPLE', expiresAt: '2026-12-18T12:05:00Z' } },
  orders: { data: [{ tracking_id: 'SF0000000001FPL', order_id: 'FN0000000001', marketplace: 'Ajio', items: [{ sku: 'KURTA_XL', quantity: 2 }] }], pagination: { limit: 25, offset: 0, hasMore: false } },
  tracking: { data: { trackingId: 'SF0000000001FPL', videos: { data: [], pagination: { limit: 25, offset: 0, hasMore: false } }, orders: { data: [], hasMore: false }, mappings: { data: [], hasMore: false } } },
  marketplaces: { data: [{ marketplace: 'Ajio', video_count: 12 }], pagination: { limit: 25, offset: 0, hasMore: false } },
  stations: { data: [{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', code: 'S1', name: 'Station 1', active: true, created_at: '2026-12-18T12:00:00Z' }], pagination: { limit: 25, offset: 0, hasMore: false } },
};
export function integrationOpenApi() {
  const paths: Record<string, unknown> = {};
  for (const e of INTEGRATION_ENDPOINTS) {
    const properties: Record<string, any> = e.kind === 'videos'
      ? videoSearchProperties
      : e.kind === 'orders' ? searchProperties
      : ['tracking', 'stations', 'marketplaces'].includes(e.kind) ? paginationProperties : {};
    const parameters: unknown[] = Object.entries(properties).map(([name, schema]) => ({ name, in: 'query', schema,
      description: name === 'from' || name === 'to' ? `UTC ISO 8601 ${name === 'from' ? 'inclusive start' : 'exclusive end'}; filters ${e.kind === 'orders' ? 'order_date' : 'recorded_at'}.`
        : name === 'trackingId' ? 'Exact tracking ID, normalized to uppercase.'
        : name === 'orderId' ? 'Exact, case-sensitive order ID.'
        : name === 'marketplace' ? 'Exact, case-insensitive marketplace name.' : undefined }));
    const resource = { videos: 'Video', video: 'Video', orders: 'Order', playback: 'Playback', tracking: 'Tracking', marketplaces: 'Marketplace', stations: 'Station' }[e.kind];
    const successSchema = ['videos', 'orders', 'marketplaces', 'stations'].includes(e.kind)
      ? list(resource) : { type: 'object', required: ['data'], properties: { data: ref(resource) } };
    if (e.path.includes('{')) {
      const name = e.kind === 'tracking' ? 'trackingId' : 'id';
      parameters.unshift({ name, in: 'path', required: true, schema: name === 'id' ? { type: 'string', format: 'uuid' } : textFilter });
    }
    paths[e.path] = { get: {
      operationId: e.kind, summary: e.summary,
      description: `Requires ${e.permission}. ${e.kind === 'tracking' ? 'Returns paginated recordings (requires videos:list), up to 100 retained orders (requires orders:list) and 100 imported mappings. Each collection reports hasMore; continue orders through /orders and recordings through /videos.' : ''}`,
      security: [{ ApiKey: [] }], parameters,
      responses: Object.fromEntries([
        ['200', 'Success: {data, pagination?}. Pagination: {limit, offset, hasMore}.'],
        ['400', 'Invalid or unsupported filters, invalid ID, or from later than to.'],
        ['401', 'Missing, invalid, expired, disabled or revoked key.'],
        ['403', 'Endpoint permission not granted.'], ['404', 'Record or completed video file not found.'],
        ['429', 'Rate limit exceeded; honor Retry-After.'], ['500', 'Internal error.'], ['503', 'Video storage unavailable.'],
      ].map(([status, description]) => [status, { description, content: { 'application/json': {
        schema: status === '200' ? successSchema : ref('Error'),
        example: status === '200' ? integrationExamples[e.kind] : { error: { code: status === '403' ? 'FORBIDDEN' : status === '401' ? 'UNAUTHORIZED' : status === '400' ? 'INVALID_REQUEST' : status === '404' ? 'NOT_FOUND' : status === '429' ? 'RATE_LIMITED' : status === '503' ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR',
          message: description, requestId: 'req-1' } },
      } } }])) ,
    } };
  }
  return {
    openapi: '3.0.3', info: { title: 'VMS Integration API', version: '1.0.0',
      description: 'Read-only, organization-scoped server-to-server API. All timestamps are UTC ISO 8601. Tracking IDs normalize to uppercase; order IDs are exact and case-sensitive. from is inclusive; to is exclusive. Never send credentials in URLs. Limits reset each UTC minute (default 60/key/minute); edge/IP limits also apply. No buyer or staff PII is returned. Orders are retained for 72 hours by default; video retention is organization-specific. Playback URLs are bearer credentials valid for 300 seconds, even after key revocation. Keep keys on your backend.' },
    servers: [{ url: 'https://vms.youthnic.shop/api/v1' }],
    components: { securitySchemes: { ApiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' } }, schemas: integrationSchemas },
    paths,
  };
}
