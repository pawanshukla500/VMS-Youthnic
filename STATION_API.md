# Station API (packing page and station apps)

The endpoints a packing station calls. External applications use the separate,
read-only [integration API](INTEGRATION_API.md) instead.

- Base URL: the value of `VITE_API_URL` (production: `https://vms.youthnic.shop`).
- Auth: `Authorization: Bearer <Firebase ID token>`. The server derives the
  user, organization and role from the token and the database; a client cannot
  choose a tenant.
- Errors: `{ "error": "..." }` with a 4xx/5xx status. In production 5xx
  messages are generic; the detail is in the server log.
- Rate limit: 300 requests per minute per signed-in user.
- Full OpenAPI 3 description with examples, roles and error codes:
  `GET /api/openapi.json` (any signed-in account; limited to what it may call).
  The integration API's is `GET /api/v1/openapi.json` with an `X-API-Key`.

The same station routes, with examples and error codes, are readable without
signing in at `https://vms.youthnic.shop/docs/api`.

## Flipkart and Myntra parcels

Flipkart, Myntra Ethnic Junction and Myntra VB Export parcels are packed in the
separate Flipkart VMS application, not here. Both resolve routes answer with
`scanBlock`: `null`, or `{ code: "scan_blocked", marketplace, account, message }`.
A station must not record when it is set: beep, show `message`, keep the scan
input focused. Attempt registration and `POST /api/videos/upload` answer `422`
with `code: "scan_blocked"`; do not retry, keep the local file. Without a server
answer a station refuses barcodes shaped like `FMP…`, `OD` + 18 digits, `MYS…`
and `MYE…`. Recordings made before the rule went live are accepted for 72 hours, and ones
the server already held as queued before it are accepted at any time.

## Order of one parcel

1. `GET /api/me` once after sign-in.
2. Scan: `GET /api/order-context/resolve?trackingId=…` (item-wise details).
3. Record locally. Nothing below needs the network while packing.
4. Upload the video: register the attempt, send the bytes to Firebase Storage,
   then `POST /api/videos/upload`.
5. Send item ticks and photos to `/api/recordings/{id}/…`.

Steps 4 and 5 run from the station's persistent queue and repeat until they
succeed, so every request is safe to send twice.

## Session and order data

### `GET /api/me`

`{ user_id, organization_id, role, station: {id, code, name} | null, packing: { recordingSecondsPerItem }, claimsUpdated, serverTimeMs }`.
`serverTimeMs` is the clock recordings are stamped with: a station corrects its
own by it, so a wrong PC clock cannot misdate a video.
When `claimsUpdated` is true, refresh the ID token before uploading (Storage
rules read the organization claim from it).

### `GET /api/order-context/resolve?trackingId=`

Marketplace, order id, item lines (SKU, title, quantity, photo URL) and the
scan match (`scannedTrackingId`, `canonicalTrackingId`, `matchKind`,
`candidates`). `400` for a missing or over-long id.

Each item carries `sku` (the master SKU on the order) and `marketplaceSku`: the
channel listing name(s) for it, up to three joined with ", ", or `null` when the
nightly listing copy has none. It is matched from the listings, not stored on the
order.

### `GET /api/order-mappings/resolve?trackingId=`

Order id and marketplace only. Fallback for the upload step.

## Video upload

### `POST /api/video-upload-queue/attempt`

Body: `{ deviceId, uploadAttemptGeneration, uploadAttemptToken, recording }`.
Registers this attempt so a delayed older one cannot overwrite it. `409` means a
newer attempt exists.

### Firebase Storage

`packing-videos/{organizationId}/{year}/{month}/{day}/{orderId or trackingId}/{recordingId}.{mp4|webm}`,
resumable upload. See [storage.rules](storage.rules) for the required metadata.

### `POST /api/videos/upload`

Body: `id` (recording UUID), `trackingId`, `timestamp` (ms, capture start),
`duration` (seconds), `stationId`, `packerId`, `storagePath`, `mimeType`,
`sizeBytes`, `width`, `height`, `fps`, `videoBitrate`, `orderId`, `marketplace`,
`recordingStats` (`mode`: `worker`, `video-frame`, `animation-frame`, or
`native` for the Windows app), and the attempt fence (`deviceId`,
`uploadAttemptGeneration`, `uploadAttemptToken`).

The Windows app also sends `endedAt` (ms), `stationName`, `timeSource`
(`server` or `device`), `items` (`[{sku, marketplaceSku, quantity}]`, as shown
to the packer) and `md5` (base64 MD5 of the file). A stored file whose MD5
differs is refused with `409`.

| Status | Meaning |
| --- | --- |
| 200 | Saved. The station may delete its copy. |
| 400 | Invalid field, path outside the organization, or under 720p. |
| 409 | Object missing, wrong size/owner, or a newer attempt exists. Upload again. |
| 422 | `scan_blocked`: a Flipkart or Myntra parcel. Do not retry. |
| 503 | Storage or the marketplace rule could not be checked. Retry. |

### `POST /api/video-upload-queue/sync` and `/commands/ack`

The station reports `{ deviceId, recordings: [...] }` (up to 200) and receives
`{ commands: [{commandId, recordingId}] }`, retries an admin asked for. Answer
each with `{ commandId, deviceId, result: "accepted" | "unavailable" }`.

## Packing record: item ticks and photos

Both require the video to be saved already (`POST /api/videos/upload`), and the
caller to be its packer or a manager. `404` with
`code: "recording_not_found"` means "not saved yet, or deleted".

### `POST /api/recordings/{id}/item-events`

```json
{ "events": [ {
  "id": "uuid-chosen-by-the-station",
  "lineIndex": 0,
  "sku": "KURTI_BLUE_XL",
  "title": "Blue kurti XL",
  "quantity": 2,
  "verified": true,
  "at": 1790000000000,
  "offsetMs": 4200
} ] }
```

1 to 100 events. `verified: false` records an un-tick. `offsetMs` is the position
in the video. A repeated `id` is ignored. One invalid event rejects the request.

### `POST /api/recordings/{id}/images?imageId=&capturedAt=&offsetMs=`

`multipart/form-data` with one field `file`: a JPEG of at most 2 MB. At most 12
photos per recording. `imageId` is a station-chosen UUID, so a repeat returns
`{ success: true, duplicate: true }`. `409` limit reached, `413` too large,
`415` not a JPEG.

### `GET /api/recordings/{id}/evidence` (manager, admin)

`{ startedAt, endedAt, durationMs, itemEvents: [...], images: [{ id, capturedAt, offsetMs, url }] }`.
Photo URLs expire after 10 minutes.

Photos are deleted with their video (manual delete, retention, clean-up jobs,
wipe); their files go through the same retry queue as videos.

## Live monitoring

The station reports; the server pushes to admins. Nothing is polled.

| Endpoint | Use |
| --- | --- |
| `POST /api/station/heartbeat` | Every 15 s and on a change: station, recording, order and SKUs, upload queue, CPU, RAM, disk, camera, version, warnings. Answer: `{ serverTimeMs, preview }`. `{ deviceId, closing: true }` goes offline at once. |
| `GET /api/station/stream?deviceId=` | Server-sent events: `{"type":"preview","on":true}` when an admin starts watching. |
| `POST /api/station/preview?deviceId=` | Only while watched: one JPEG (field `file`, 480 px wide, at most 150 KB), about two a second. `{ watching: false }` means stop. |
| `GET /api/admin/station-monitor` (manager) | All devices with their last report. |
| `GET /api/admin/station-monitor/stream` (manager) | `snapshot`, `device` and `offline` events. |
| `GET /api/admin/station-monitor/{deviceId}/preview` (manager) | `frame` events (base64 JPEG), then `ended` after 10 minutes. At most 10 viewers (429). Written to the audit log; frames are not stored. |
| `GET /api/admin/station-monitor/{deviceId}/events` (manager) | Device log, `cursor`, `limit` (≤100), `level`. Kept 14 days. |

One account can report for 20 devices at most (429). Admin streams close within a
minute when the account is removed or loses its role.

A device is offline 45 s after its last report. Live connections are held in the
API process, which runs as one instance.

## Station app updates (no sign-in)

`GET /api/downloads/files/station-latest.json` →
`{ "version": "1.2.3", "file": "PVMS-Station-Setup-1.2.3.exe", "sha256": "…" }`,
then `GET /api/downloads/files/{file}`. Both are served from
`DESKTOP_DOWNLOAD_DIR`; `404` means nothing is published. The station installs
only a newer version whose SHA-256 matches.

## Logs on a station

Windows app (`station/`): tray icon → **Open logs folder**
(`%LOCALAPPDATA%\PVMS Station\logs\station.log`, rotated at 5 MB); **Report
issue** writes a diagnostics file. Electron app: `%APPDATA%\…\logs\pvms.log`.
Tokens and signed-URL secrets are removed from both. Web: Settings → diagnostics.
