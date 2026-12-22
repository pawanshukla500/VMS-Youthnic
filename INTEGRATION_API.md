# VMS integration API

Packing stations and the desktop app use the [station API](STATION_API.md).

Developers without a VMS account can read the endpoints, parameters, examples,
error codes and limits at `https://vms.youthnic.shop/docs/api` (OpenAPI file:
`/api/public/openapi.json`).

## Administration

Log in as an **ADMIN**, then open **Settings → Manage API access**:

- Management: `https://vms.youthnic.shop/settings/api/management`
- Keys: `https://vms.youthnic.shop/settings/api/keys`
- Documentation and interactive explorer: `https://vms.youthnic.shop/settings/api/documentation`
- Request logs: `https://vms.youthnic.shop/settings/api/usage`

Create one named key per application. Select only the required endpoint permissions,
choose a future expiration or **Never expire**, and set its requests/minute allowance
(1–300, default 60). Save the full credential in a server-side secret manager,
because it is returned only once. The key list displays only a prefix.

Disable is reversible. Revoke is permanent. Rotate replaces the credential
immediately without changing permissions, expiry, or key identity. Rotation is
allowed only for enabled, unexpired, non-revoked keys. To change permissions or
expiry, create a replacement key and revoke the old one. Up to 500 keys, including
retired keys, are retained per organization.

Keys cannot authenticate staff endpoints; staff Firebase tokens cannot authenticate
integration endpoints. Managers and packers cannot open these admin pages or their
underlying endpoints. Backend authorization remains authoritative.

## Read-only endpoints

All requests use HTTPS and `X-API-Key`. Base: `https://vms.youthnic.shop/api/v1`.

| Method | Path | Permission | Purpose |
| --- | --- | --- | --- |
| GET | `/videos` | `videos:list` | Paginated video search |
| GET | `/videos/{id}` | `videos:read` | One video and recording metadata |
| GET | `/videos/{id}/playback` | `videos:playback` | Five-minute signed URL |
| GET | `/orders` | `orders:list` | Retained order and SKU/quantity information |
| GET | `/tracking/{trackingId}` | `tracking:read` | Imported mappings and related records |
| GET | `/marketplaces` | `marketplaces:list` | Marketplace video counts |
| GET | `/stations` | `stations:list` | Station identifiers and status |

Video search filters: `trackingId`, `orderId`, `videoId`, `marketplace`,
`stationId`, `uploadStatus`, `reviewStatus`, `from`, `to`, `limit`, `offset`.
Order search supports `trackingId`, `orderId`, `marketplace`, `from`, `to`,
`limit`, `offset`. Other collection endpoints support `limit` and `offset`.

Tracking IDs are trimmed and uppercased, then matched exactly. Order IDs retain
case and match exactly. Marketplace matches are exact and case-insensitive.
Identifiers and text filters are capped at 128 characters. Video/station IDs are
UUIDs. Unsupported filters are rejected, never silently ignored.

Dates must be ISO 8601 timestamps with timezone. `from` is inclusive, `to`
exclusive; `from` must precede `to`. Video dates filter recording creation time;
order dates filter the order date. Limits default to 25 and cannot exceed 100;
offset is capped at 10,000. Use narrower date ranges for larger exports.
Ordering is stable for an unchanged dataset; concurrent inserts can shift offset
pages. Responses use `{data, pagination: {limit, offset, hasMore}}`; individual
records and playback use `{data}`.

Tracking history includes mappings, plus videos only with `videos:list`, and
orders only with `orders:list`. Videos are paginated; orders and mappings are
capped at 100 each with `hasMore`. Continue order retrieval through `/orders`
and recording retrieval through `/videos`. Missing searches return empty lists.
Missing individual videos/files return 404, including cross-organization IDs.

Video metadata includes recording ID, tracking/order identifiers, marketplace,
station ID, recorded/start/end/update/upload timestamps, duration in milliseconds,
size in bytes, MIME type, dimensions, FPS, upload/review state, hold and retention.
BIGINT and NUMERIC values can be decimal strings. Staff/buyer PII, internal
storage paths, Firebase download tokens, API hashes and credentials are excluded.
The order API projects only SKU and quantity from item JSON, not arbitrary fields.
Order copies expire after 72 hours by default; video retention follows the
organization's existing policy. This API does not extend retention.

## Fetch a video

Grant `videos:list`, `videos:read`, and `videos:playback`. Search by tracking ID:

```sh
curl --get 'https://vms.youthnic.shop/api/v1/videos' \
  --data-urlencode 'trackingId=SF4729054594FPL' \
  -H "X-API-Key: $VMS_API_KEY"
```

Or use `--data-urlencode 'orderId=FN6042808575'`. Select `data[].id`, then:

```sh
curl 'https://vms.youthnic.shop/api/v1/videos/VIDEO_UUID/playback' \
  -H "X-API-Key: $VMS_API_KEY"
```

The response contains `data.url` and `data.expiresAt`. Treat the URL as a
credential. It remains usable until expiry even after key disable/revoke/rotate.
Obtain another URL when necessary. Only completed videos with a safe path inside
the key's organization and an existing Firebase object can receive a URL.

Server-side JavaScript:

```js
const url = new URL('https://vms.youthnic.shop/api/v1/videos');
url.searchParams.set('orderId', 'FN6042808575');
const response = await fetch(url, {
  headers: { 'X-API-Key': process.env.VMS_API_KEY }
});
const body = await response.json();
if (!response.ok) throw new Error(body.error.message);
console.log(body.data);
```

Python:

```python
import os
import requests

response = requests.get(
    "https://vms.youthnic.shop/api/v1/videos",
    params={"trackingId": "SF4729054594FPL"},
    headers={"X-API-Key": os.environ["VMS_API_KEY"]},
    timeout=30,
)
response.raise_for_status()
print(response.json()["data"])
```

The admin documentation generates cURL, JavaScript and Python examples for every
integration endpoint, parameters, response examples, response schemas and error
reference from the same OpenAPI contract. Its explorer sends actual requests to
the current API origin with an explicitly supplied key, held only in page memory.
No production credential or data is needed to view the examples.

## Staff administration endpoints

Base: `/api/admin/integrations`. All require `Authorization: Bearer
<firebase-id-token>` and ADMIN membership in the current organization.

| Method | Path | Body / filters | Response |
| --- | --- | --- | --- |
| GET | (base) | None | `{data:{endpoints, permissions, baseUrl}}` |
| GET | `/openapi.json` | None | OpenAPI 3.0.3 document |
| GET | `/keys` | None | `{data:[key metadata]}` |
| POST | `/keys` | `name`, `permissions[]`, `expiresAt` (ISO timestamp or null), optional `rateLimit` | 201 `{data, key}` |
| PATCH | `/keys/{id}` | `{"disabled":true}` or false | `{data}` |
| POST | `/keys/{id}/rotate` | `{}` | `{data, key}` |
| POST | `/keys/{id}/revoke` | `{}` | `{data}` |
| GET | `/usage` | `keyId`, `from`, `to`, `status`, `limit`, `offset` | `{data,pagination}` |

Provisioning and rotation/revocation endpoints additionally have a 10/minute
IP allowance. Never send credentials as query parameters. The OpenAPI document
can be downloaded from the documentation page and imported into Swagger/Postman.

## Errors, rate limits and logs

```json
{"error":{"code":"FORBIDDEN","message":"This key does not allow this endpoint","requestId":"req-1"}}
```

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | Invalid body, identifier, unknown filter, date range or pagination |
| 401 | `UNAUTHORIZED` | Missing, malformed, unknown, expired, disabled or revoked credential |
| 403 | `FORBIDDEN` | Missing endpoint permission or non-admin staff access |
| 404 | `NOT_FOUND` | Resource absent, outside organization, or key ineligible for action |
| 429 | `RATE_LIMITED` | Key minute limit or IP limit exceeded; honor `Retry-After` |
| 500 | `INTERNAL_ERROR` | Unexpected failure, no database/storage exception details returned |
| 503 | `SERVICE_UNAVAILABLE` | Video storage is not configured |

Per-key counters are atomic in PostgreSQL and shared across instances. Their
window resets each UTC minute, with `X-RateLimit-Limit` and
`X-RateLimit-Remaining` on admitted requests. The existing 300/minute IP limit
also applies, so aggregate traffic from one NAT may be limited sooner.
Use exponential backoff for transient errors and respect 429 retry hints.

`request_count` counts requests admitted by the key limiter, including permission
denials, but not over-limit attempts. `last_used_at` records admission time.
Usage rows include recognized-key denials and rate-limit failures, route template,
method, status, latency and request ID. Query values, IP addresses, request/response
bodies, credentials and signed URLs are not stored in this ledger.
Unrecognized credentials are not attributed to any organization.
Usage retention is 90 days, pruned daily and at startup. Usage logging is
best-effort after response; a database failure can lose a usage row.
Key lifecycle audits are transactional, so their failure rolls back the action.

## Deployment and verification

No new runtime secrets or services are required. Integration tables and indexes
are created idempotently during API startup and by `npm run migrate`. Existing
recording, queue, upload, order copy and sharing routes are unchanged.
Deploy the server and client together using the existing production workflow.

`server/src/tests/integrationApi.test.ts` uses a fresh in-memory **PostgreSQL
engine (PGlite)**, not mocked SQL, to verify schema installation, key lifecycle,
tenant isolation, permissions, filters, injection handling, pagination,
concurrent rate limiting, logging and OpenAPI routes. Firebase storage signing
and staff identity are isolated adapters in these tests; production IAM/signing
and a real administrator browser session require separate live verification.

### Security boundaries and threat model

- **Spoofing:** 256 random secret bits; SHA-256-only database storage; no API key
  fallback to staff identity; inactive organizations fail closed.
- **Tampering:** read-only data routes, explicit schema validation, parameterized
  SQL, UUID validation and bounded filters; all queries scope organization.
- **Repudiation:** transactional lifecycle audit plus attributed, secret-free
  request ledger; no key deletion endpoint removes evidence.
- **Disclosure:** allowlisted metadata, per-endpoint permissions, no raw JSON
  item passthrough, five-minute signed URLs and `Cache-Control: no-store`.
- **Denial of service:** shared atomic key limit, existing IP limiter, capped
  result sizes/offsets, bounded key count and usage retention.
- **Privilege escalation:** normalized ADMIN-only management hooks and frontend
  guards; related tracking collections independently check their permissions;
  rotate/revoke actions recheck org and current state atomically.

Remaining operational concerns: restrict trusted proxy forwarding at the ingress,
keep PostgreSQL/backups protected, rotate compromised keys promptly, and monitor
usage-log retention and signing failures. Key rotation preserves existing key
identity and counters; scheduled requests already executing at revocation may
complete, and issued signed URLs cannot be instantly revoked.

### Local verification (2026-12-18)

- Server production TypeScript build and all **635 tests** passed.
- Client production Vite build and all **187 tests** passed.
- Electron TypeScript build passed.
- Real Chrome checks at 1440 px and 390 px each passed seven admin interaction
  scenarios using the actual React page with an isolated identity/API adapter.
  PostgreSQL-backed HTTP tests independently exercise the actual server module.
- Compatible dependency updates remove the reported high/critical advisories,
  including Fastify, Vite, gRPC, tar and the ExcelJS ZIP reader. Explicit
  `unzipper`, gRPC and tar overrides prevent vulnerable transitive versions.
  An ExcelJS write/load round-trip regression verifies reader compatibility.
- `npm audit` still exits nonzero: **8 moderate server and 17 moderate client**
  findings remain in existing archive/glob, image tooling and desktop packaging
  dependency chains. No high or critical findings remain in the local audit.
  Forced breaking downgrades/replacements were not applied.
- The repository's marketing-page taste gate returned **GATE: FAIL 6** against
  the SPA HTML shell. It could not inspect an authenticated admin route, and
  its optional `assets/layout/check.mjs` is absent from the installed skill.
  Its hero/visual/moment checks are not evidence of admin UI defects. The
  dedicated Chrome interaction checks and responsive screenshots passed;
  the marketing gate itself is not reported as passed.
- Live Firebase IAM/signing and a logged-in production administrator session
  are not covered by these isolated checks.
