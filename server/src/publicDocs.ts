// The API reference anyone may read, without signing in (web page /docs/api).
// It is built from the same route lists as the signed-in documents, holds only
// examples (no data from the database, no keys), and describes what an API
// key, a signed-in member or a packing station can call. Manager, admin and
// scheduled-job routes are described only to those who may call them
// (GET /api/openapi.json).
import type { FastifyInstance } from 'fastify';
import { staffOpenApi } from './apiDocs';
import { integrationOpenApi } from './integrationContract';

export const PUBLIC_DOCS_RATE_LIMIT = { max: 60, timeWindow: '1 minute' as const };

export interface GuideSection {
  title: string;
  body: string;
  code?: string;
}

const HOST = 'https://vms.youthnic.shop';
const KEY_RATE = '60 per minute per API key by default (an administrator may allow up to 300)';

export const GUIDE: GuideSection[] = [
  {
    title: 'Which API to use',
    body: 'The Integration API (/api/v1) is for your own systems: read-only, one organization, with an API key. '
      + 'The station API is what the web and packing apps use, with a staff sign-in. Other systems should not be built on a staff sign-in.',
  },
  {
    title: 'Station API sign-in',
    body: 'The apps sign in with Firebase Authentication and send Authorization: Bearer <ID token>. A token lasts one hour; the server reads the account, organization and role from it, never from the request.',
  },
  {
    title: 'Flipkart and Myntra parcels',
    body: 'These are packed in the separate Flipkart VMS application. Order lookups answer with scanBlock, and saving a recording for one answers HTTP 422 with code scan_blocked. Their orders stay readable.',
  },
  {
    title: 'Get access',
    body: 'Ask a VMS administrator for an API key (Settings, API Management). Each key lists the endpoints it may call and is shown once. '
      + 'Keep it on your server: never put it in a web page, a mobile app, a URL or a repository.',
  },
  {
    title: 'Make a request',
    body: 'Use HTTPS and send the key in the X-API-Key header. Answers are JSON; timestamps are UTC ISO 8601.',
    code: `curl --get '${HOST}/api/v1/videos' \\\n  --data-urlencode 'trackingId=SF0000000001FPL' \\\n  -H "X-API-Key: $VMS_API_KEY"`,
  },
  {
    title: 'Read a video',
    body: 'Find the video by tracking id or order id, take data[].id, then ask for a playback URL. The URL works for five minutes and needs no header: treat it as a password.',
    code: `curl '${HOST}/api/v1/videos/VIDEO_ID/playback' -H "X-API-Key: $VMS_API_KEY"`,
  },
  {
    title: 'Pages',
    body: 'Lists take limit (1 to 100, default 25) and offset (up to 10,000). Raise offset by limit while pagination.hasMore is true; split larger searches by date.',
  },
  {
    title: 'Limits and errors',
    body: 'Every operation below states its limit. Past it the answer is HTTP 429: wait the Retry-After seconds. '
      + 'Retry 500 and 503 with a growing delay; do not retry 400, 401, 403 or 404 unchanged. '
      + 'The Integration API answers errors as {"error":{"code","message","requestId"}}; the station API as {"error":"..."}.',
  },
];

type Operation = Record<string, unknown> & { description?: string };

function withTag(item: Record<string, Operation>, tag: string, rate?: string) {
  return Object.fromEntries(Object.entries(item).map(([method, operation]) => [method, {
    ...operation, tags: [tag, ...((operation.tags as string[] | undefined) ?? [])], ...(rate ? { 'x-rate-limit': rate } : {}),
  }]));
}

export function publicOpenApi() {
  const station = staffOpenApi((auth) => auth === 'public' || auth === 'user');
  const integration = integrationOpenApi();
  const paths: Record<string, unknown> = {};
  for (const [path, item] of Object.entries(integration.paths as Record<string, Record<string, Operation>>)) {
    paths[`/api/v1${path}`] = withTag(item, 'Integration API', KEY_RATE);
  }
  for (const [path, item] of Object.entries(station.paths as Record<string, Record<string, Operation>>)) {
    // A public return address for Google sits under /api/admin: not an API to build on.
    if (path.startsWith('/api/admin/') || path.startsWith('/api/jobs/')) continue;
    paths[path] = withTag(item, 'Station API');
  }
  return {
    openapi: '3.0.3',
    info: {
      title: 'VMS API reference',
      version: '1.0.0',
      description: GUIDE.map((section) => `${section.title}. ${section.body}`).join('\n\n'),
    },
    'x-guide': GUIDE,
    servers: [{ url: HOST }],
    components: {
      securitySchemes: {
        ApiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
        FirebaseIdToken: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
      schemas: integration.components.schemas,
    },
    paths,
  };
}

export function registerPublicDocsRoutes(app: FastifyInstance): void {
  // Built once: it never changes while the server runs and reads nothing.
  const body = JSON.stringify(publicOpenApi());
  app.get('/api/public/openapi.json', { config: { rateLimit: PUBLIC_DOCS_RATE_LIMIT } }, async (_req, reply) => {
    reply.header('Cache-Control', 'public, max-age=300').type('application/json; charset=utf-8');
    return reply.send(body);
  });
}
