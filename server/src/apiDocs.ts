// OpenAPI description of the signed-in API (web app and station app). The
// read-only integration API for other systems is described in
// integrationContract.ts. A test fails when a route is added without an entry
// here, or an entry outlives its route.
import type { FastifyInstance } from 'fastify';
import { isAdmin, isManagerOrAdmin } from './middleware/auth';

/** public: no token. user: any signed-in member. job: shared secret. */
export type DocAuth = 'public' | 'user' | 'manager' | 'admin' | 'job';

export interface DocRoute {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  auth: DocAuth;
  summary: string;
  /** Query parameters: name -> description. */
  query?: Record<string, string>;
  /** Example request body. */
  body?: unknown;
  /** Example 200 response. */
  response?: unknown;
  /** Extra status codes beyond those implied by auth, path and input. */
  errors?: Record<string, string>;
  /** Content type when not JSON. */
  requestType?: string;
  responseType?: string;
  note?: string;
  /** Requests allowed; the default follows from the auth kind. */
  rate?: string;
}

const r = (method: DocRoute['method'], path: string, auth: DocAuth, summary: string, extra: Partial<DocRoute> = {}): DocRoute =>
  ({ method, path, auth, summary, ...extra });

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEVICE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TRACKING = 'SF0000000001FPL';
/** One row of the upload queue as a station reports it. */
const REPORT = (status: string) => ({ id: ID, trackingId: TRACKING, status, retryCount: 0, uploadProgress: 0, sizeBytes: 5000000, timestamp: 1798000000000 });
const page = { limit: 'Page size.', offset: 'Rows to skip.' };
const scan = { trackingId: 'Scanned tracking id (required).' };
const videoFilters = { search: 'Tracking or order id.', station: 'Station code or id.', reviewStatus: 'none, disputed or resolved.', marketplace: 'Marketplace name.' };

export const API_ROUTES: DocRoute[] = [
  // ------------------------------------------------------------- session
  r('GET', '/api/me', 'user', 'Account, role, assigned station, packing settings and server time', {
    response: { user_id: ID, organization_id: ID, role: 'PACKER', station: { id: ID, code: 'PACK-01', name: 'Table 1' },
      packing: { autoFlyerScan: false, recordingSecondsPerItem: 30 }, claimsUpdated: false, serverTimeMs: 1798000000000 },
    note: 'serverTimeMs is what recordings are stamped with. When claimsUpdated is true, refresh the ID token before uploading.' }),
  r('PUT', '/api/users/me', 'user', 'Change the own display name', { body: { name: 'Asha' }, response: { success: true } }),
  r('GET', '/api/packing-settings', 'user', 'Recording seconds allowed per item', { response: { recordingSecondsPerItem: 30, updatedAt: null } }),
  r('PUT', '/api/admin/packing-settings', 'admin', 'Set recording seconds per item (5 to 600)', { body: { recordingSecondsPerItem: 30 } }),

  // ------------------------------------------------------------- scanning
  r('GET', '/api/order-context/resolve', 'user', 'Order, SKU lines and photos for a scanned parcel', {
    query: scan,
    response: { scanBlock: null, trackingId: TRACKING, scannedTrackingId: TRACKING, canonicalTrackingId: TRACKING, matchKind: 'exact', candidates: [TRACKING] },
    note: 'A partial scan links only when exactly one shipment matches. scanBlock is null, or {code: "scan_blocked", marketplace, account, message}: show the message and record nothing (Flipkart and Myntra parcels).' }),
  r('GET', '/api/order-mappings/resolve', 'user', 'Order id and marketplace for a tracking id', {
    query: scan,
    note: 'scanBlock as in /api/order-context/resolve.',
    response: { scanBlock: null, mapping: { tracking_id: TRACKING, order_id: 'FN0000000001', marketplace: 'Ajio' }, source: 'mapping', matchKind: 'exact', candidates: [TRACKING] } }),

  // ------------------------------------------------------------- recording upload
  r('POST', '/api/video-upload-queue/attempt', 'user', 'Register an upload attempt before sending the file', {
    body: { deviceId: DEVICE, uploadAttemptGeneration: 1, uploadAttemptToken: ID, recording: REPORT('uploading') },
    response: { ok: true, uploadAttemptGeneration: 1 },
    errors: { '409': 'A newer attempt exists for this recording.', '422': 'code scan_blocked: a Flipkart or Myntra parcel. Do not retry; pack it in the Flipkart VMS application.' } }),
  r('POST', '/api/videos/upload', 'user', 'Save a recording after its file reached Storage', {
    body: { id: ID, trackingId: TRACKING, timestamp: 1798000000000, endedAt: 1798000030000, duration: 30, stationId: 'PACK-01', stationName: 'Table 1',
      timeSource: 'server', items: [{ sku: 'KURTA_XL', marketplaceSku: 'KURTA_XL_AI', quantity: 2 }],
      storagePath: `packing-videos/{organizationId}/2026/12/22/ORDER1/${ID}.mp4`, mimeType: 'video/mp4', sizeBytes: 5000000,
      md5: 'rL0Y20zC+Fzt72VPzMSk2A==', width: 2560, height: 1440, fps: 30, videoBitrate: 5000000, deviceId: DEVICE,
      uploadAttemptGeneration: 1, uploadAttemptToken: ID },
    response: { success: true, id: ID },
    errors: { '409': 'File missing, wrong size, wrong MD5 or owner, or a newer attempt exists. Upload again.', '503': 'Storage or the marketplace rule could not be checked. Retry.', '422': 'code scan_blocked: a Flipkart or Myntra parcel. Do not retry; pack it in the Flipkart VMS application.' },
    note: 'Safe to send twice. Delete the local file only after a 2xx answer.' }),
  r('POST', '/api/video-upload-queue/sync', 'user', 'Report the station queue and receive retry commands', {
    body: { deviceId: DEVICE, recordings: [REPORT('pending')] },
    response: { ok: true, commands: [{ commandId: ID, recordingId: ID }] } }),
  r('POST', '/api/video-upload-queue/commands/ack', 'user', 'Acknowledge a retry command', {
    body: { commandId: ID, deviceId: DEVICE, result: 'accepted' }, response: { ok: true },
    errors: { '404': 'The retry command was not found or has expired.' } }),
  r('POST', '/api/recordings/:id/item-events', 'user', 'Item ticks with time and video offset', {
    body: { events: [{ id: ID, lineIndex: 0, sku: 'KURTA_XL', quantity: 2, verified: true, at: 1798000004200, offsetMs: 4200 }] },
    response: { success: true, saved: 1 },
    errors: { '404': 'code recording_not_found: the video is not saved yet (retry after its upload) or was deleted.' } }),
  r('POST', '/api/recordings/:id/images', 'user', 'Packing photo (JPEG up to 2 MB)', {
    requestType: 'multipart/form-data', query: { imageId: 'UUID of the photo (required).', capturedAt: 'Time in ms (required).', offsetMs: 'Position in the video.' },
    response: { success: true },
    errors: { '404': 'code recording_not_found: the video is not saved yet (retry after its upload) or was deleted.',
      '409': 'The recording already has 12 photos, or the image id is used. Do not retry.', '413': 'Photo too large.' } }),
  r('GET', '/api/recordings/:id/evidence', 'manager', 'Photos and item ticks of a recording'),

  // ------------------------------------------------------------- live monitoring
  r('POST', '/api/station/heartbeat', 'user', 'Station status report (every 15 s and on change)', {
    rate: '90 per minute per signed-in account',
    body: { deviceId: DEVICE, deviceName: 'PACK-PC-1', version: '1.0.0', stationCode: 'PACK-01', stationName: 'Table 1', timeVerified: true,
      recording: { trackingId: TRACKING, startedAt: 1798000000000, limitSeconds: 60 }, uploads: { pending: 1, failed: 0, progress: 40 },
      system: { cpuPercent: 22, ramTotalMb: 4000, ramUsedMb: 2100, diskFreeMb: 90000 },
      camera: { connected: true, width: 1920, height: 1080, fps: 30 }, events: [{ at: 1798000000000, level: 'WARN', message: 'Camera restarted' }] },
    response: { serverTimeMs: 1798000000000, preview: false },
    note: 'Unknown fields are removed. preview=true asks for preview frames. {deviceId, closing: true} marks the station offline.',
    errors: { '409': 'Another account is using this device.', '429': 'This account already reports for 20 devices.' } }),
  r('GET', '/api/station/stream', 'user', 'Commands for a station (server-sent events)', {
    query: { deviceId: 'Station installation id (required).' }, responseType: 'text/event-stream',
    response: 'data: {"type":"preview","on":true}', errors: { '409': 'Another account is using this device.', '429': 'This account already reports for 20 devices.' } }),
  r('POST', '/api/station/preview', 'user', 'One low-resolution preview frame (JPEG up to 150 KB)', {
    rate: '240 per minute per signed-in account',
    requestType: 'multipart/form-data', query: { deviceId: 'Station installation id (required).' }, response: { watching: true },
    errors: { '409': 'Another account is using this device.', '413': 'Frame too large.', '415': 'Not a JPEG.' } }),
  r('GET', '/api/admin/station-monitor', 'manager', 'Every station with its last report', {
    response: { serverTimeMs: 1798000000000, devices: [{ deviceId: DEVICE, online: true, operatorEmail: 'packer@example.com', lastHeartbeatAt: '2026-12-22T10:00:00.000Z', status: { stationCode: 'PACK-01' } }] } }),
  r('GET', '/api/admin/station-monitor/stream', 'manager', 'Live station changes (server-sent events)', {
    responseType: 'text/event-stream', response: 'data: {"type":"snapshot","serverTimeMs":1798000000000,"devices":[]}',
    note: 'Messages: snapshot, device, offline. Read with fetch and an Authorization header; reconnect when it ends.' }),
  r('GET', '/api/admin/station-monitor/:deviceId/preview', 'manager', 'Live camera of one station (server-sent events)', {
    responseType: 'text/event-stream', response: 'data: {"type":"frame","at":1798000000000,"jpeg":"<base64>"}',
    note: 'Each viewing is written to the audit log. Frames are not stored. After 10 minutes an "ended" message arrives: ask again to keep watching.',
    errors: { '404': 'The station is offline.', '429': '10 people are already watching.' } }),
  r('GET', '/api/admin/station-monitor/:deviceId/events', 'manager', 'Device log, newest first', {
    query: { cursor: 'nextCursor of the previous page.', limit: '1 to 100 (default 50).', level: 'INFO, WARN or ERROR.' },
    response: { events: [{ id: 10, level: 'WARN', message: 'Camera restarted', at: '2026-12-22T10:00:00.000Z' }], nextCursor: null } }),

  // ------------------------------------------------------------- video library
  r('GET', '/api/videos', 'manager', 'Search recordings', {
    query: { ...videoFilters, page: 'Page number from 1.', limit: '1 to 100 (default 50).' }, response: { total: 1, marketplaces: [], videos: [] } }),
  r('GET', '/api/videos/report', 'manager', 'Recordings report as a spreadsheet', { query: { ...videoFilters, from: 'Start date.', to: 'End date.' }, responseType: 'application/octet-stream' }),
  r('GET', '/api/videos/:id/playback', 'manager', 'Short-lived playback URL', { response: { url: 'https://storage.googleapis.com/...', expiresAt: '2026-12-22T10:05:00.000Z' } }),
  r('GET', '/api/videos/:id/download', 'manager', 'Download the video file', { responseType: 'video/mp4' }),
  r('PUT', '/api/videos/:id/review', 'manager', 'Set the review status', { body: { status: 'disputed' }, response: { success: true } }),
  r('DELETE', '/api/videos/:id', 'manager', 'Delete a recording and its file', { response: { success: true } }),
  r('GET', '/api/videos/:id/share', 'manager', 'Public link state'),
  r('POST', '/api/videos/:id/share', 'manager', 'Create the public link', { response: { active: true, url: 'https://vms.youthnic.shop/share/<token>' } }),
  r('DELETE', '/api/videos/:id/share', 'manager', 'Revoke the public link'),
  r('GET', '/api/public/videos/:token', 'public', 'Video behind a public link (10-minute URL)', { rate: '60 per minute per IP address', errors: { '404': 'The link was revoked, or the video deleted.' }, response: { url: 'https://storage.googleapis.com/...', expiresAt: '2026-12-22T10:10:00.000Z', mimeType: 'video/mp4' } }),

  // ------------------------------------------------------------- order data
  r('POST', '/api/admin/order-mappings/import', 'manager', 'Import order mappings', { body: { rows: [{ trackingId: TRACKING, orderId: 'FN0000000001', marketplace: 'Ajio' }] } }),
  r('POST', '/api/admin/order-mappings/reconcile', 'manager', 'Apply mappings to existing recordings'),
  r('GET', '/api/admin/order-mappings', 'manager', 'Imported mappings', { query: { search: 'Tracking or order id.', marketplace: 'Marketplace.', limit: '1 to 500 (default 100).' } }),
  r('GET', '/api/admin/recordings/unmapped', 'manager', 'Recordings without order details', { query: { search: 'Tracking id.', stage: 'Processing stage.', limit: '1 to 500 (default 100).' } }),
  r('PUT', '/api/admin/recordings/:id/mapping', 'manager', 'Set one recording\'s order details', { body: { orderId: '408-1234567-1234567', marketplace: 'Amazon' } }),
  r('GET', '/api/synced-orders', 'manager', 'Orders copied from the order system', { query: { search: 'Tracking or order id.', marketplace: 'Marketplace.', meesho: 'Meesho filter.', source: 'Row source.', ...page } }),
  r('PUT', '/api/synced-orders', 'manager', 'Correct an order by hand', { body: { trackingId: TRACKING, orderId: '123', marketplace: 'Meesho', items: [{ sku: 'KURTA_XL', quantity: 1 }] } }),
  r('POST', '/api/synced-orders/revert', 'manager', 'Undo a manual correction', { body: { trackingId: TRACKING } }),
  r('GET', '/api/sku-images', 'manager', 'SKU photo links', { query: { search: 'SKU.', source: 'Photo source.', ...page } }),
  r('PUT', '/api/sku-images', 'manager', 'Set a SKU photo link', { body: { sku: 'KURTA_XL', imageUrl: 'https://example.com/kurta.jpg' } }),
  r('DELETE', '/api/sku-images', 'manager', 'Remove a manual SKU photo', { query: { sku: 'SKU (required).' } }),
  r('POST', '/api/sku-images/import', 'manager', 'Import SKU photo links from CSV or Excel', { body: { csv: 'sku,imageUrl\nKURTA_XL,https://example.com/kurta.jpg', filename: 'photos.csv' } }),
  r('GET', '/api/sku-images/export', 'manager', 'Export SKU photo links', { responseType: 'application/octet-stream' }),
  r('GET', '/api/sku-images/export-missing', 'manager', 'Export SKUs without a photo', { responseType: 'application/octet-stream' }),
  r('GET', '/api/admin/sku-images/sync-status', 'manager', 'Nightly SKU photo sync state'),
  r('POST', '/api/admin/sku-images/sync', 'admin', 'Run the SKU photo sync now', { body: { minutes: 15 }, errors: { '409': 'A run is already going.' } }),
  r('POST', '/api/admin/sku-images/reconcile', 'manager', 'Rebuild SKU photos from the listing copy'),
  r('POST', '/api/admin/sku-images/resync-sku', 'admin', 'Rebuild one SKU photo', { body: { sku: 'KURTA_XL' } }),
  r('GET', '/api/admin/forward-scan/status', 'manager', 'Order copy health'),
  r('POST', '/api/admin/forward-scan/sync', 'admin', 'Copy orders now'),
  r('GET', '/api/admin/shopify/status', 'manager', 'Shopify copy health'),
  r('POST', '/api/admin/shopify/sync', 'admin', 'Copy Shopify orders now'),
  r('GET', '/api/admin/omsguru-settings', 'admin', 'OMSGuru credentials (token masked)'),
  r('PUT', '/api/admin/omsguru-settings', 'admin', 'Change OMSGuru credentials', { body: { cid: '1234', token: '<token>', warehouseId: '6688' } }),
  r('POST', '/api/admin/omsguru-test', 'admin', 'Test the OMSGuru connection'),

  // ------------------------------------------------------------- upload queue (admin view)
  r('GET', '/api/admin/video-upload-queue', 'manager', 'Uploads still waiting on stations', { query: { limit: 'Page size.', cursor: 'Next page marker.' } }),
  r('POST', '/api/admin/video-upload-queue/:recordingId/retry', 'manager', 'Ask a station to retry one upload'),
  r('POST', '/api/admin/video-upload-queue/retry-all', 'manager', 'Ask stations to retry all uploads'),
  r('POST', '/api/admin/video-upload-queue/clear', 'manager', 'Remove entries from the server view'),

  // ------------------------------------------------------------- administration
  r('GET', '/api/admin/overview', 'manager', 'Dashboard figures'),
  r('GET', '/api/stats', 'manager', 'Recording totals'),
  r('GET', '/api/admin/system-health', 'manager', 'Service status and resources'),
  r('GET', '/api/admin/scan-history', 'manager', 'Latest 100 scans'),
  r('GET', '/api/admin/reports', 'manager', 'Packing reports'),
  r('GET', '/api/admin/users', 'manager', 'Members of the organization', { response: { users: [] } }),
  r('POST', '/api/admin/users', 'manager', 'Create an account (managers: packers only)', {
    body: { name: 'Asha', email: 'asha@example.com', role: 'PACKER' }, response: { success: true, uid: 'firebase-uid', password: '<temporary password>' } }),
  r('POST', '/api/admin/users/:id/reset-password', 'manager', 'Reset a password (managers: packers only)'),
  r('DELETE', '/api/admin/users/:id', 'admin', 'Remove an account'),
  r('PUT', '/api/admin/users/:id/station', 'manager', 'Assign the default station', { body: { stationId: ID } }),
  r('GET', '/api/admin/stations', 'manager', 'Packing stations', { response: { stations: [] } }),
  r('POST', '/api/admin/stations', 'manager', 'Create a station', { body: { code: 'PACK-01', name: 'Table 1' }, response: { success: true } }),
  r('DELETE', '/api/admin/stations/:id', 'admin', 'Delete a station'),
  r('GET', '/api/admin/retention-policies', 'manager', 'Retention days per marketplace'),
  r('PUT', '/api/admin/retention-policies', 'admin', 'Change retention days'),
  r('GET', '/api/admin/retention-purge/preview', 'admin', 'What the retention purge would delete'),
  r('POST', '/api/admin/retention-purge', 'admin', 'Run the retention purge', { query: { limit: '1 to 2000 (default 200).' } }),
  r('GET', '/api/admin/oversized-videos/preview', 'admin', 'Oversized video files', { query: { thresholdMb: 'Size limit.', requireAlternate: 'true to require another copy.' } }),
  r('POST', '/api/admin/oversized-videos/cleanup', 'admin', 'Delete oversized video files', { body: { thresholdMb: 250 } }),
  r('GET', '/api/admin/duplicate-recordings/preview', 'admin', 'Re-packed parcels with older videos'),
  r('POST', '/api/admin/duplicate-recordings/cleanup', 'admin', 'Delete superseded videos'),
  r('POST', '/api/admin/clear-data', 'admin', 'Wipe organization data'),

  // ------------------------------------------------------------- Ajio CCTV replies
  r('GET', '/api/admin/ajio-wfr', 'admin', 'CCTV requests and replies', { query: { status: 'Request status.' } }),
  r('POST', '/api/admin/ajio-wfr/run', 'admin', 'Process CCTV mails now', { body: { dryRun: true }, errors: { '409': 'A run is already going.' } }),
  r('GET', '/api/admin/ajio-wfr/health', 'admin', 'Mailbox and Drive status'),
  r('POST', '/api/admin/ajio-wfr/relink', 'manager', 'Link requests to recordings again'),
  r('GET', '/api/admin/ajio-settings', 'manager', 'Ajio reply settings'),
  r('PUT', '/api/admin/ajio-settings', 'manager', 'Change Ajio reply settings'),
  r('GET', '/api/admin/ajio-gmail/auth-url', 'admin', 'Start connecting Gmail'),
  r('GET', '/api/admin/ajio-gmail/status', 'admin', 'Gmail connection'),
  r('POST', '/api/admin/ajio-gmail/disconnect', 'admin', 'Disconnect Gmail'),
  r('GET', '/api/admin/ajio-gmail/callback', 'public', 'Google OAuth return address', { query: { code: 'From Google.', state: 'From Google.' }, responseType: 'text/html' }),

  // ------------------------------------------------------------- API keys
  r('GET', '/api/admin/integrations', 'admin', 'Integration API endpoints and permissions'),
  r('GET', '/api/admin/integrations/openapi.json', 'admin', 'Integration API OpenAPI document'),
  r('GET', '/api/admin/integrations/keys', 'admin', 'API keys', { query: page }),
  r('POST', '/api/admin/integrations/keys', 'admin', 'Create an API key (shown once)', { body: { name: 'Warehouse', permissions: ['videos:list'], expiresAt: null, rateLimit: 60 } }),
  r('PATCH', '/api/admin/integrations/keys/:id', 'admin', 'Disable or enable a key', { body: { disabled: true } }),
  r('POST', '/api/admin/integrations/keys/:id/revoke', 'admin', 'Revoke a key for good'),
  r('POST', '/api/admin/integrations/keys/:id/rotate', 'admin', 'Replace a key\'s secret'),
  r('GET', '/api/admin/integrations/usage', 'admin', 'API usage log', { query: page }),

  // ------------------------------------------------------------- downloads, jobs, health
  r('GET', '/api/downloads/info', 'user', 'Published station and desktop installers', { response: { available: true, file: 'PVMS-Packing-Setup-1.0.0-x64.exe', version: '1.0.0', sizeBytes: 143568156, updatedAt: '2026-12-22T10:00:00.000Z', station: { version: '1.0.0', file: 'PVMS-Station-Setup-1.0.0.exe' } } }),
  r('GET', '/api/downloads/latest', 'user', 'Redirect to the installer', { responseType: 'application/octet-stream' }),
  r('POST', '/api/downloads/ticket', 'user', 'One-time download ticket', { response: { ticket: ID, expiresIn: 60 }, errors: { '404': 'No desktop installer is published.' } }),
  r('GET', '/api/downloads/file', 'public', 'Download with a ticket', { rate: '30 per minute per IP address', query: { t: 'Ticket.' }, responseType: 'application/octet-stream' }),
  r('GET', '/api/downloads/files/:file', 'public', 'Update feed files', { rate: '30 per minute per IP address', responseType: 'application/octet-stream' }),
  r('POST', '/api/jobs/ajio-wfr', 'job', 'Scheduled CCTV replies', { query: { dryRun: '1 to skip sending.', limit: 'Max requests.', organizationId: 'One organization.' } }),
  r('POST', '/api/jobs/order-mappings/reconcile', 'job', 'Scheduled mapping reconcile'),
  r('POST', '/api/jobs/retention-purge', 'job', 'Scheduled retention purge'),
  r('POST', '/api/jobs/sku-image-sync', 'job', 'Scheduled SKU photo sync', { query: { minutes: 'Max run length.' } }),
  r('POST', '/api/jobs/forward-scan-sync', 'job', 'Scheduled order copy'),
  r('POST', '/api/jobs/omsguru-sync', 'job', 'Old name of the order copy job'),
  r('POST', '/api/jobs/shopify-sync', 'job', 'Scheduled Shopify copy'),
  r('POST', '/api/jobs/daily-report', 'job', 'Send the daily report mail', { query: { date: 'YYYY-MM-DD (IST).', dryRun: '1 to skip sending.', organizationId: 'One organization.' } }),
  r('GET', '/api/openapi.json', 'user', 'This document, limited to what the account may call', { response: { openapi: '3.0.3', info: { title: 'VMS API (web and station apps)' }, paths: {} } }),
  r('GET', '/api/public/openapi.json', 'public', 'The public API reference (no administrator or job routes)', { rate: '60 per minute per IP address', response: { openapi: '3.0.3', info: { title: 'VMS API reference' }, paths: {} } }),
  r('GET', '/health/live', 'public', 'Process is up', { rate: 'Not limited', response: { status: 'OK' } }),
  r('GET', '/health/ready', 'public', 'The database is reachable', { rate: 'Not limited', response: { status: 'OK', services: { db: 'OK' } }, errors: { '503': 'The database is down.' } }),
];

const DEFAULT_RATE: Record<DocAuth, string> = {
  public: '300 per minute per IP address',
  user: '300 per minute per signed-in account',
  manager: '300 per minute per signed-in account',
  admin: '300 per minute per signed-in account',
  job: '10 per minute per IP address',
};

const AUTH_TEXT: Record<DocAuth, string> = {
  public: 'No login.',
  user: 'Any signed-in member (Firebase ID token).',
  manager: 'Manager or admin.',
  admin: 'Admin only.',
  job: 'Job secret in x-cron-secret (x-report-secret for the daily report) or Authorization: Bearer.',
};

function errorsFor(route: DocRoute): Record<string, string> {
  const errors: Record<string, string> = {};
  if (route.query || route.body !== undefined || route.path.includes(':')) errors['400'] = 'Missing or invalid input.';
  if (route.auth !== 'public') errors['401'] = 'Missing, expired or revoked credentials.';
  if (route.auth === 'manager' || route.auth === 'admin') errors['403'] = 'The role does not allow this.';
  if (route.path.includes(':')) errors['404'] = 'Not found in this organization.';
  errors['429'] = 'Too many requests; wait and retry.';
  errors['500'] = 'Server error. Safe to retry reads and uploads.';
  return { ...errors, ...route.errors };
}

const errorBody = { type: 'object', required: ['error'], properties: { error: { type: 'string' } } };

export function staffOpenApi(visible: (auth: DocAuth) => boolean = () => true) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of API_ROUTES) {
    if (!visible(route.auth)) continue;
    const path = route.path.replace(/:(\w+)/g, '{$1}');
    const parameters = [
      ...[...route.path.matchAll(/:(\w+)/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
      ...Object.entries(route.query ?? {}).map(([name, description]) => ({ name, in: 'query', description, required: description.includes('(required)'), schema: { type: 'string' } })),
    ];
    const operation: Record<string, unknown> = {
      operationId: `${route.method.toLowerCase()}${path.replace(/[^A-Za-z0-9]+/g, '_')}`,
      tags: [route.path.split('/')[2] === 'admin' ? 'admin' : route.path.split('/')[2] ?? 'health'],
      summary: route.summary,
      description: [AUTH_TEXT[route.auth], route.note].filter(Boolean).join(' '),
      'x-rate-limit': route.rate ?? DEFAULT_RATE[route.auth],
      security: route.auth === 'public' ? [] : [route.auth === 'job' ? { JobSecret: [] } : { FirebaseIdToken: [] }],
      parameters,
      responses: Object.fromEntries([
        ['200', { description: 'Success.', content: { [route.responseType ?? 'application/json']: route.response === undefined ? {} : { example: route.response } } }],
        ...Object.entries(errorsFor(route)).map(([status, description]) => [status, { description, content: { 'application/json': { schema: errorBody, example: { error: description } } } }]),
      ]),
    };
    if (route.body !== undefined) {
      operation.requestBody = { required: true, content: { 'application/json': { example: route.body } } };
    } else if (route.requestType) {
      operation.requestBody = { required: true, content: { [route.requestType]: { schema: { type: 'object', properties: { image: { type: 'string', format: 'binary' } } } } } };
    }
    paths[path] = { ...paths[path], [route.method.toLowerCase()]: operation };
  }
  return {
    openapi: '3.0.3',
    info: {
      title: 'VMS API (web and station apps)',
      version: '1.0.0',
      description: 'Sign in with Firebase and send Authorization: Bearer <ID token>. The server takes user, organization and role from the token and its database; a client cannot choose a tenant. '
        + 'Errors are {"error": "..."}. Limit: 300 requests per minute per signed-in user unless a route says otherwise. '
        + 'Other systems use the read-only integration API (GET /api/v1/openapi.json with an X-API-Key).',
    },
    servers: [{ url: 'https://vms.youthnic.shop' }],
    components: {
      securitySchemes: {
        FirebaseIdToken: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        JobSecret: { type: 'apiKey', in: 'header', name: 'x-cron-secret' },
      },
    },
    paths,
  };
}

export function registerApiDocsRoutes(app: FastifyInstance): void {
  app.get('/api/openapi.json', async (req) => {
    const user = (req as any).user;
    return staffOpenApi((auth) => {
      if (auth === 'public' || auth === 'user') return true;
      if (auth === 'manager') return isManagerOrAdmin(user);
      return isAdmin(user);
    });
  });
}
