# VMS-Youthnic - Agent Instructions

## Agent setup: Graphify + taste-skill (REQUIRED at task start)

Every coding agent MUST do this before code changes, and refresh again after:

1. **Graphify** (repo graph; [Graphify-Labs/graphify](https://github.com/Graphify-Labs/graphify)).
   If `graphify --version` fails, install per the project README
   (`uv tool install graphifyy` on macOS/Linux, or `pip install graphifyy` /
   `pipx install graphifyy` on Windows; the PyPI package is `graphifyy`, the
   CLI is `graphify`), then verify with `graphify --version`. Refresh the
   graph at the start of the task with `graphify update .` (code-only, no LLM
   key needed) and consult it before editing: `graphify explain "<symbol>"`,
   `graphify query "<question>"`, `graphify path "<A>" "<B>"`. Output lands in
   `graphify-out/` (gitignored — generated files are never committed). After
   code changes, run `graphify update .` again so the graph reflects the
   branch being reviewed.
2. **taste-skill** ([leonxlnx/taste-skill](https://github.com/leonxlnx/taste-skill)):
   installed in this repo at `.agents/skills/design-taste-frontend/`
   (SKILL.md + scripts + references; the 33 MB template `assets/` are not
   committed — reinstall with
   `git clone --depth 1 https://github.com/leonxlnx/taste-skill` and copy
   `skills/taste-skill/` there if missing). Load it before ANY UI change and
   apply it to every new or changed screen, tab, and layout, alongside the
   existing design system (Tailwind tokens in `client/src/index.css`).

## Project Structure
- **Monorepo** with two packages:
  - `server/` - Fastify + TypeScript API (PostgreSQL, Firebase Admin)
  - `client/` - React + Vite + TypeScript SPA (Firebase Auth, Tailwind)

## Key Commands

### Server (run from `server/`)
```bash
npm run dev       # ts-node src/index.ts (dev)
npm run build     # tsc -> dist/
npm run start     # node dist/index.js (prod)
npm run migrate   # ts-node src/db/migrate.ts
npm test          # vitest (src/tests/**/*.test.ts)
```

### Client (run from `client/`)
```bash
npm run dev       # vite dev server
npm run build     # tsc && vite build
npm run preview   # vite preview
npm run electron:build  # tsc -p electron/tsconfig.json -> electron-dist/
npm run electron:dev    # vite + Electron shell at /; verified role selects landing page
npm run dist      # build + package Windows NSIS installer -> release/
```

### Docker (from root)
```bash
docker-compose -f docker-compose.hostinger.yml up --build
```

## Architecture Notes

- **Auth**: Firebase Auth (client) → Firebase Admin verifyIdToken (server) → PostgreSQL `organization_members` for multi-tenant scoping
- **Auth middleware** at `server/src/middleware/auth.ts` attaches `{uid, user_id, organization_id, role}` to request
- **All protected routes** require `Authorization: Bearer <firebase-id-token>`
- **Multi-tenancy**: Every query filters by `organization_id` from auth context
- **Video storage**: Firebase Storage (`packing-videos/` prefix), metadata in PostgreSQL `video_assets`
- **Storage rules deployment**: `storage.rules` is a separate Firebase deployable; the application deploy workflow does not publish Firebase Storage rules. After an approved rules change, deploy and verify it through the owner-controlled Firebase release process.
- **Desktop app** (`client/electron/`): thin Electron shell around the same Vite build; server-verified roles determine which pages each account can access. Finished videos are mirrored to an account-scoped OS user-data folder via preload IPC (`desktopMirror.ts`); uploads still run through the same IndexedDB queue + worker. Installer served from `GET /api/downloads/latest` (login-gated, 302 to the Firebase Storage CDN); updater feed is the Firebase `desktop-releases/` base (VPS `/api/downloads/files/*` mirrors it); publish via `Release desktop app` workflow.
- **Database migrations**: Run via `migrate.ts` (creates tables + indexes), also auto-runs `ensureRuntimeTables()` on server start

## Environment Variables

### Server (required)
| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | PostgreSQL connection string |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Firebase Admin service account (JSON string) |
| `FIREBASE_STORAGE_BUCKET` | Firebase Storage bucket name |
| `ORDER_RECONCILE_SECRET` | Secret for cron job endpoint |
| `ALLOWED_ORIGINS` | Comma-separated CORS origins |
| `AUTO_PROVISION_USERS` | Set `true` to auto-create org/user on first login (dev only) |
| `DESKTOP_DOWNLOAD_DIR` | Dir of published desktop installers (default `<cwd>/downloads`) |
| `AJIO_WFR_SECRET` | Secret for the Ajio WFR CCTV job endpoint |
| `AJIO_GMAIL_ADDRESS` / `AJIO_GMAIL_APP_PASSWORD` | Mailbox + App Password fallback that receives Ajio CCTV mails |
| `AJIO_GMAIL_OAUTH_CLIENT_ID` / `AJIO_GMAIL_OAUTH_CLIENT_SECRET` | Gmail OAuth client (one-click connect on Ajio page, preferred over App Password) |
| `AJIO_TEST_SENDERS` | CSV of extra accepted mail senders for trials (empty = Ajio only) |
| `AJIO_GDRIVE_SA_JSON` / `AJIO_GDRIVE_FOLDER_ID` | Service Account key + shared Drive folder for WFR video links |
| `AJIO_ALERT_EMAILS` | Failure/fallback/SLA-breach recipients (fallback `REPORT_TO_EMAILS`) — a missed CCTV reply risks an Ajio penalty, so every failed WFR run emails at once |
| `AJIO_WFR_INTERVAL_HOURS` / `AJIO_WFR_SLA_HOURS` | Safety-net sweep interval (default 6) / open-request escalation age in hours (default 12) |
| `PG_POOL_MAX` | Connection pool size (default 10) |
| `DATA_SYNC_DATABASE_URL` | Forward Scan's PostgreSQL (`postgresql://…@host.docker.internal:5433/forward_scan`). GitHub secret if set, else the deploy copies Forward Scan's own `DATABASE_URL` from `/opt/forward-scan/Forward-Scan/.env` (PostgreSQL only, never printed). Preferred over `FORWARD_SCAN_DATABASE_URL`; read-only connection (`default_transaction_read_only`, 30 s statement timeout, `application_name=vms-data-sync`). Written single-quoted to the VPS `.env` (a `$` in the password survives compose); a `localhost`/`127.0.0.1` host is rewritten to `DATA_SYNC_LOCALHOST_ALIAS` (compose: `host.docker.internal`) |
| `SHOPIFY_DATABASE_URL` | Remote Shopify PostgreSQL database connection string (`postgresql://pawanshukla:…@200.141.1.119:5433/shopify?sslmode=require`). Strictly read-only connection (`default_transaction_read_only`, 30 s statement timeout, SSL verification defaults to on; set `SHOPIFY_SSL_REJECT_UNAUTHORIZED=false` or `sslmode=no-verify` when connecting to hosts with self-signed certificates, or configure `SHOPIFY_SSL_CA_CERT`, `assertReadOnlySql`). Written single-quoted to VPS `.env` to protect `$` in password. Orders and tracking details are copied to `marketplace_orders` (source = `shopify`) and `sku_images`. Leading `#` is stripped from order names (e.g. `#26YOU6345` -> `26YOU6345`) for clean video filenames/paths. Buyer PII is strictly excluded. |
| `SHOPIFY_SYNC_INTERVAL_SECONDS` | Copy interval for Shopify orders, 30..3600 (default 300 = every 5 min) |
| `FORWARD_SCAN_DATABASE_URL` | Legacy/rollback source (e.g. `sqlite:////forward-scan-data/omsguru_forward_scan.db`). No compose default any more: that SQLite file is frozen since 2026-10-07 and the status card shows a red warning while it is the source |
| `FORWARD_SCAN_RETENTION_DAYS` | Days of copied orders kept (default 3 = 72 h; rule: `EXPIRED_ORDER_SQL`) |
| `FORWARD_SCAN_PURGE_HOUR_IST` | Hour (IST) of the nightly order clean-up + `VACUUM (ANALYZE)` (default 3) |
| `FORWARD_SCAN_SYNC_INTERVAL_SECONDS` | Copy interval, 30..3600 (default 300 = every 5 min) |
| `FORWARD_SCAN_EXCLUDE_MARKETPLACES` | Marketplaces NOT copied (default empty/`none` = copy all marketplaces including Flipkart, Myntra Youthnic, and Myntra PPMP; matches marketplace or Forward Scan channel type). Their copied rows are purged; manual rows kept |
| `FORWARD_SCAN_ORG_IDS` | CSV of org UUIDs that receive the copy. Empty = the single active org; with several active orgs the copy stays OFF until this is set (fail closed) |
| `SKU_IMAGE_SYNC_ENABLED` / `SKU_IMAGE_SYNC_HOUR_IST` / `SKU_IMAGE_SYNC_MAX_MINUTES` | Nightly OMSGuru SKU photo sync on/off (default on), start hour IST (default 2), max run length (default 60) |
| `SKU_IMAGE_SYNC_RESERVE` / `SKU_IMAGE_SYNC_FULL_REFRESH_DAYS` | Calls of every 60/5 min left for Forward Scan (default 25) / days before a full re-walk (default 30, 0 = never) |
| `DUPLICATE_RECORDING_CLEANUP_ENABLED` / `DUPLICATE_RECORDING_CLEANUP_HOUR_IST` | Nightly re-packed AWB clean-up on/off (default on) / start hour IST (default 2) |
| `DUPLICATE_RECORDING_MIN_SECONDS` / `DUPLICATE_RECORDING_MAX_GAP_DAYS` / `DUPLICATE_RECORDING_CLEANUP_LIMIT` | A newer video shorter than this is not a re-pack (default 5) / older recordings further back are a different shipment (default 30) / max older recordings deleted per org per night (default 500) |

### Client (build-time via Vite `VITE_*` prefix)
| Variable | Description |
|----------|-------------|
| `VITE_API_URL` | Backend API base URL |
| `VITE_ORG_ID` | Organization ID (fallback) |
| `VITE_FIREBASE_*` | Firebase Web SDK config |

## Testing
- **Server**: `npm test` runs the Vitest suite in `src/tests/**/*.test.ts`
- **Client**: `npm test` runs the Vitest suite in `client/src/tests/`

## Roles
- `ADMIN` = full access; `MANAGER` = everything except core controls:
  user deletes, non-packer roles, retention PUT, wipe, station delete,
  OMSGuru settings/sync. Managers CAN list users, create PACKER accounts,
  reset packer passwords, link stations, and create stations (server
  enforces via `effectiveCreateRole`/`canResetPassword` — never trust UI).
  `PACKER` = operational pages only.
- Helpers in `server/src/middleware/auth.ts`: `isAdmin`,
  `isManagerOrAdmin`, `normalizeRole` (uppercase). Never compare
  `user.role` to a literal — DB values mix cases by write path.

## Daily report email
- `POST /api/jobs/daily-report` (secret `REPORT_JOB_SECRET` via
  `x-report-secret` or Bearer; `?date=YYYY-MM-DD` IST day, `?dryRun=1`
  skips sending). Sends packed-today stats via Resend.
- Requires `RESEND_API_KEY` + `REPORT_TO_EMAILS`; sender domain
  (`REPORT_FROM_EMAIL`, default `reports@pkvm.youthnic.shop`) must be
  verified in Resend first. Schedule with cron (see DEPLOYMENT.md).

## Ajio WFR (CCTV replies)
- Triggers: VPS host cron 4x daily (`scripts/vps/`, installed by deploy),
  in-process safety net, admin Run button; the GitHub workflow is manual
  only. Every trigger MUST go through `withAjioWfrLock` (409 when busy) and
  `runRecordedAjioWfrJob` (ledger `ajio_wfr_runs` + Resend alerts).
- A reply must never be sent twice: `ajio_wfr_requests.status = 'done'` is
  sticky (guarded upserts), and a sent reply is recorded `done` even when
  its bookkeeping fails. Mail listing has no read-state filter — the ledger
  is the only dedupe.

## Recording quality
- Target 1080p (camera chain 1080p -> 720p -> any; no 1440p: it doubled
  software-encode work and many webcams run 2K at ~15 fps), floor 720p
  (`MIN_RECORDING_HEIGHT`); bitrate from `pickRecordingBitrate` (videoQueue).
  Video-only, no audio by policy. Client sends actual output dims; server
  falls back to 1920x1080. Live recordings auto-stop at 150 MB
  (`MAX_RECORDING_SIZE_MB`, `RecordingSizeMonitor` in `recordingSizeLimit.ts`)
  and immediately finalize + upload to Firebase Storage + `/api/videos/upload`
  so an unattended station never uploads >250 MB files.
- Oversized (> 250 MB) Firebase Storage audit/cleanup:
  `server/src/db/oversizedVideos.ts`, CLI `cleanupOversizedVideos.ts`,
  workflow `.github/workflows/oversized-videos-cleanup.yml`, and admin routes
  `GET /api/admin/oversized-videos/preview` + `POST /api/admin/oversized-videos/cleanup`.
  Keeps videos with `legal_hold`, `disputed`, active share links, or Ajio WFR
  and deletes unheld >250 MB files cleanly (Storage first, then DB rows).
- Retention auto-delete (`server/src/db/purge.ts`, `scheduleRetentionPurge`):
  deletes expired `video_assets` (Storage first, then DB) BEFORE expired
  `recording_sessions` (`NOT EXISTS` guard prevents `ON DELETE CASCADE`
  from orphaning Storage bytes), holds `legal_hold` and `disputed` videos,
  drains in batches (`runRetentionPurgeBatched`), and runs daily
  (`RETENTION_PURGE_INTERVAL_MINUTES` default 1440) plus the Sunday 20:00 IST
  schedule.
- Watermark pipeline (`client/src/utils/canvasWatermarker.ts`): NEVER go
  back to a requestAnimationFrame canvas + `captureStream(30)` — it repeated
  / skipped camera frames (25% duplicates in a real video = stutter) and
  froze whenever the main thread was busy or the window hidden. Order:
  'worker' (MediaStreamTrackProcessor -> `recordingCompositor.worker.ts`
  OffscreenCanvas -> MediaStreamTrackGenerator, camera timestamps kept) >
  'video-frame' (requestVideoFrameCallback + captureStream(0) +
  requestFrame) > 'animation-frame' (legacy). One session per recording
  (`startSession()` -> `stop()` returns frame stats); a per-recording clone
  of the camera track, so the preview is never touched. Bench (fake 30 fps
  camera, 1080p): worker = 30 fps / 0% repeats even with both cores
  saturated; legacy = 15-19 fps / 7-23% repeats under load.
- Chunks: one IndexedDB record per 2-second chunk (`recording_chunks`, DB
  v4, key [sessionId, seq]); `active_recording` holds metadata only. The old
  read-rewrite-the-whole-array append cost 63 ms per chunk after ~10 min
  (O(n^2) disk I/O); now ~0.4 ms flat. `getRecordingChunks` also reads
  legacy in-record chunks (crash recovery of pre-v4 sessions).
- A finished video is saved in the background (`finalizeQueue`), so the
  next parcel starts recording immediately; a page closed mid-save is
  recovered from its chunks on the next load (beforeunload guard covers it).
  Save and crash recovery share a Web Lock per recording id (recovery only
  takes free sessions).
- A recorder that stops without `stopRecording` (camera unplugged, worker
  gave up after 15 undrawable frames / 1.5 s / lost GPU context) resets the
  page to "not recording" with an error beep + toast; the camera track's
  `ended` event flips the camera card to error. The worker path is dropped
  for the main-thread fallback only after 2 failures in a row and is
  pre-warmed when the camera is ready. IndexedDB v4 open: `blocked` ->
  "close other VMS tabs" toast, `blocking` -> step aside, 8 s timeout so a
  scan never hangs.
- Frame stats (`RecordingStats`: camera/output fps, dropped, camera gaps,
  compose ms, mode) travel with the upload -> `recording_sessions.recording_stats`
  (sanitized, `server/src/recordingStats.ts`); laggy videos log
  `[recording] laggy video …`; System Health shows "Recording quality (24 h)".

## Station app video, time stamp and live monitoring
- Station app only (the web rule above is unchanged): quality ladder 2K / 1080p
  / 720p (`station/src/Core/Quality.cs`), picked from encoder, processors and
  RAM, stepped down after two laggy recordings.
- Burned-in time is server time in IST, `DD-MM-YYYY HH:mm:ss IST`, web and
  station alike (`serverTimeMs` on `/api/me`; `client/src/utils/serverClock.ts`,
  `TrustedClock`). Never stamp evidence with the raw PC clock.
- Live monitoring (`server/src/stationMonitor.ts`, web `/live-stations`,
  `station/src/App/LiveMonitor.cs`): heartbeat + server-sent events, no polling.
  Connections live in memory (one API instance). Preview frames are relayed,
  never stored; each viewing is audited; the packer sees it.
- A new server route needs an entry in `server/src/apiDocs.ts` (a test fails
  otherwise).

## Marketplace scan block (Flipkart, Myntra EJ and VB)
- Those parcels are packed in the separate Flipkart VMS application. Only
  packing is refused: the copy, sync, reports and viewing stay as they were.
- The rule is `server/src/scanRestriction.ts` (any Flipkart or Myntra account;
  record or claim names it, else the barcode shape `FMP…`, `OD`+18 digits,
  `MYS…`/`MYE…`). Resolve routes answer `scanBlock`; attempt and upload answer
  422 `scan_blocked`. Recordings made before the rule (`app_rules`) are
  accepted for 72 h (queued on the server before it: any time). A guess from
  the barcode shape refuses a scan but never stops or discards a running
  recording. Never add an upload path that skips `refuseUpload`.
- Web (`client/src/utils/scanBlock.ts`) and station (`ScanBlock` in
  `station/src/Core/Rules.cs`) repeat only the shape rule and the message:
  keep the three in step. A refused upload is terminal (no retries, the local
  file is kept).

## Public API reference
- `/docs/api` (no login) renders `GET /api/public/openapi.json`, built by
  `server/src/publicDocs.ts` from the integration contract and the `public` and
  `user` routes of `apiDocs.ts`. Manager, admin and job routes are never
  listed; examples use made-up ids. The page is under `/docs` because Traefik
  sends `/api*` to the backend.
- Root routes in `server/src/index.ts` must stay inside the
  `server.register` block: a route declared before the rate-limit plugin loads
  gets no limit (`publicDocs.test.ts` checks).

## Scanned ids (packing page)
- Tracking ids are stored in CAPITALS everywhere
  (`normalizeScannedId`, upload worker, server `normalizeScanId`, Order
  Imports); startup backfills older lowercase rows (collision-safe for
  `marketplace_order_mappings`). Order ids keep their case.
- Wrong-scan guard (`classifyScan`): codes with characters other than
  A-Z / 0-9 / '-', shorter than 8, longer than 40 or with fewer than 5 digits
  are rejected with `WrongScanAlert` (3 s, error beep) and change nothing.
  A Meesho flyer bag (`isFlyerBarcode`: TP…, PKT…, FLY…, BAG…) is refused the
  same way, so a habit scan of the bag never cuts the parcel's video.

## Packing photos and item ticks (`server/src/packingEvidence.ts`, `client/src/utils/packingEvidence.ts`)
- F8 / Photo button saves a tagged JPEG; every item tick is stored with its
  time and video offset. Both queue in IndexedDB (`packing_evidence`, DB v5)
  and upload only after the video's metadata is saved. API: `STATION_API.md`.
- Photos go through the API into `packing-images/` (no Storage rule change).
  DB triggers delete them with their video and queue the files in
  `pending_storage_deletions`: new delete paths need nothing extra.

## Desktop shell (`client/electron/`)
- Uploads run in the hidden tray app (no separate Windows service): auto-start
  is `--hidden`, Quit asks first while busy, a crashed page reloads, and a
  downloaded update installs itself when idle. Log: `userData/logs/pvms.log`.
- Uploads that used up their attempts because the server was unreachable are
  re-queued when it answers again (also after an app restart or sign-in), and
  otherwise after `CONNECTIVITY_REVIVE_AFTER_MS` (`reviveConnectivityFailures`).

## Native station app (`station/`, see `station/README.md`)
- Windows packing app in C# / WPF on .NET Framework 4.8, built with the inbox
  `csc.exe` (C# 5 syntax only) by `station/build.ps1`; no packages. `-Test`
  runs `station/tests/Tests.cs`. Not the Electron app and not a browser shell.
- It repeats the web packing rules (`src/Core/Rules.cs`): a change to scan
  checks, item limits, retry policy or storage paths in `PackingStation.tsx` /
  `client/src/utils` must be made there too.
- `-TestHooks` adds a localhost control port for tests; the installer build
  refuses it.
- Release: bump `station/VERSION`, run the `Release station app` workflow. It
  publishes to `/opt/pvms/downloads` and the GitHub Release `station-v<version>`
  (marked Latest), and installed stations update themselves.
- Download: the packing page **Desktop App** menu (`DesktopAppMenu.tsx`) lists
  PVMS Station first, from `station-latest.json` (`readStationRelease`), then
  the older Electron app. The `PVMS-Station-Setup-` prefix keeps the station
  installer from being served as the Electron one (`server/src/downloads.ts`).
- Unsigned: Quick Heal quarantined the installer in testing (Dec 2026). Sign it,
  or have station antivirus allow it, before rolling out.

## Order data: Forward Scan copy (no OMSGuru order calls from VMS)
- VMS does NOT sync orders from OMSGuru any more (no auto-sync, no per-scan
  live lookups). Only SKU photos come from OMSGuru, nightly (next section).
- Source: Forward Scan moved to PostgreSQL on 2026-10-07 (its PR #16), so
  the SQLite file below stopped changing. VMS reads the Postgres `oms_orders`
  / `channels` / `sku_photos` via `DATA_SYNC_DATABASE_URL` (`resolveDataSyncSource`
  prefers it) — same columns, verified end to end. The deploy fills it from
  Forward Scan's `/opt/forward-scan/Forward-Scan/.env` when the GitHub secret
  is unset; the backend has `host.docker.internal:host-gateway` to reach
  Forward Scan's host-published Postgres. Compose no longer defaults to the
  SQLite file (it silently showed stale orders as a healthy copy), and the
  admin status card shows a red warning if SQLite is ever the source again. Forward Scan (`scan.youthnic.shop`, same
  VPS, SQLite at `/opt/forward-scan/Forward-Scan/data`, mounted into the
  backend at `/forward-scan-data`) already syncs OMSGuru; VMS copies its
  `oms_orders` + `channels` + `sku_photos` read-only every 5 min into
  `marketplace_orders` / `sku_images` (`server/src/forwardScan/`).
- Why the copy exists: packing-time order context (marketplace, order id,
  SKU lines + photos, multi-qty / multi-SKU pop-up) so the right items go in
  the right parcel. Nothing older than 72 h is needed.
- Window: last `FORWARD_SCAN_RETENTION_DAYS` (3 = 72 h) by AWB date. Expired
  rows (`EXPIRED_ORDER_SQL`) are dropped by every 5-min run AND by the nightly
  clean-up at `FORWARD_SCAN_PURGE_HOUR_IST` (03:00 IST, `purgeExpiredOrders`,
  every org, runs even while Forward Scan is unreachable, then
  `VACUUM (ANALYZE) marketplace_orders`; ledger `audit_logs`
  `FORWARD_SCAN_ORDER_PURGE`, shown on the Synced Orders card). Only rows
  whose sha1 changed are written. Buyer PII is
  never copied. A scan-time miss reads that one AWB straight from the
  Forward Scan DB (`copyOneForwardScanOrder`, still zero API calls).
- Marketplace naming = right side of the channel label ("Tulip Prints -
  Meesho" -> "Meesho"), same as `normalizeMarketplace`; `channel_marketplace`
  keeps Forward Scan's `channels.marketplace`; `is_meesho` marks Meesho
  orders (order identity, Synced Orders).
- Order identity: Meesho = first sub-order id; others = channel order id.
  `recordingOrderId` never renames Ajio recordings (ExtraInfo flow only).
- Ajio renames: ONLY via the Order Imports upload and ONLY to Ajio customer
  order numbers (`isAjioRenameOrderId`: letters+digits, e.g. FN6042808575,
  EX...). Other Ajio rows get `marketplace_order_mappings.rename_order =
  FALSE`: acknowledged (video filed under Ajio, `order_date` stamped from the
  copy/Forward Scan) but never renamed — every apply path (import, admin
  reconcile, cron reconcile, upload-worker resolve, video metadata) honors it.
- Flipkart / Myntra (`ETHNIC JUNCTION - Flipkart`, `ETHNIC JUNCTION - Myntra Youthnic`, `VB EXPORT - Myntra PPMP`) are copied into VMS. The packing page treats `FMP…`/`MYS…`/
  `MYE…` AWBs as known non-Meesho (`isKnownNonMeeshoTracking`).
  `/api/order-mappings/resolve` and video metadata fall back to the copy
  when no Order Imports row exists, so videos get marketplace + order id.
- Manual fixes: Synced Orders page (`/synced-orders`, manager+).
  `PUT /api/synced-orders` sets `manual_override` (copy never overwrites),
  `POST /api/synced-orders/revert` undoes it. Manual SKU photo links are
  separate `sku_images` rows (`source='manual'`) and always win over the
  line image and the Forward Scan catalogue photo.
- `POST /api/jobs/forward-scan-sync` (alias `/api/jobs/omsguru-sync`,
  `ORDER_RECONCILE_SECRET`) and `POST /api/admin/forward-scan/sync`
  (admin-only, job rate limit) run a copy now;
  `GET /api/admin/forward-scan/status` shows health per org.
- Tenancy: Forward Scan is ONE business. `pickTargetOrganizations` decides
  who receives it (pinned via `FORWARD_SCAN_ORG_IDS`, else the single active
  org, else nobody); timer, admin button and scan-time misses all use it.
- Tracking ids over 128 chars are never looked up (the courier-suffix
  regex is quadratic on junk input); normalizers cap input too.
- Expiry (`EXPIRED_ORDER_SQL`): Forward Scan rows go 72 h after their AWB
  date (mapper's AWB, else invoice, else first-seen date = the copy window's
  date), whatever happens later: a change in Forward Scan or a late copy
  never extends it (the old `GREATEST(awb, updated_at)` rule kept rows ~6
  days). An older AWB copied at scan time goes at the next run and is read
  from Forward Scan again on its next lookup. Hand-entered / corrected rows
  go 72 h after their last edit.
- READ-ONLY, strictly: VMS never writes, deletes or alters anything in
  Forward Scan's database. `assertReadOnlySql` allows only ONE plain SELECT
  (no `;`, comments, INSERT/UPDATE/DELETE/DDL/SET/locking/`INTO`/nextval...),
  every Postgres read runs in `BEGIN TRANSACTION READ ONLY` (`readOnlyQuery`,
  `postgresSource`), the session default is read-only too, and SQLite
  statements must report `Statement.readonly`. `readOnlyQuery` holds an
  `'error'` listener while a client is checked out (pg-pool drops its own:
  a socket closing mid-read would otherwise crash the API). Never add a
  write path. Each copy also probes `has_table_privilege` and stores
  `forward_scan_sync_state.source_can_write`; TRUE shows a card warning to
  use the SELECT-only `vms_reader` role (DEPLOYMENT.md).
- WAL: the mount must stay writable (SQLite readers need `-shm`); the file
  is opened `readonly` + `query_only`. Connections are per run, never held.

## Nightly SKU photos (OMSGuru listings, `server/src/omsguru/skuImage*.ts`)
- Why: Forward Scan's photo job reads only 10 listing pages per channel,
  and pages are ASCENDING by id, so it never reaches new styles (Oct 2026:
  5 of 1,124 order SKUs had a photo). VMS walks every page of every active
  channel (incl. Flipkart/Myntra/FBA: their `sku_name` usually IS the master
  SKU) in turns of 20 pages, with a cursor per channel
  (`omsguru_listing_sync_state`); once a pass completes, nights read only new
  listings; a full re-walk every `SKU_IMAGE_SYNC_FULL_REFRESH_DAYS`.
- Schedule: in-process at `SKU_IMAGE_SYNC_HOUR_IST`:00 IST for
  `SKU_IMAGE_SYNC_MAX_MINUTES`; a restart inside the window catches up.
  One flight shared by the timer, `POST /api/jobs/sku-image-sync`
  (`ORDER_RECONCILE_SECRET`, 202/409) and `POST /api/admin/sku-images/sync`
  (admin, 15 min default). Status: `GET /api/admin/sku-images/sync-status`
  (manager+, Synced Orders card). Ledger: `sku_image_sync_runs`.
- Budget: calls spaced `minCallIntervalMs(reserve)` (~8.6 s at 25, so the
  reserve holds even without rate headers), plus a wait for the window reset
  whenever `X-OMS-Remaining <= SKU_IMAGE_SYNC_RESERVE` (`omsguruRateSnapshot`).
  The client makes 1 attempt per call here; throttling pauses 60 s. The
  first full catalogue can take a few nights.
- Failure isolation: a channel error is stored on its cursor row
  (`last_error`) and only that channel is skipped for the night; auth
  errors stop the run. Rows Postgres rejects are skipped one by one (text is
  cleaned of NUL / lone surrogates first); a page where every row fails
  stops the run. Only an EMPTY page ends a pass (short pages do not).
- Matching: order lines carry the master SKU (invoice `sku_code`); listings
  carry the channel SKU (`sku_name` = invoice `listing_sku`). Raw listings
  live in `omsguru_listings`; `REBUILD_SKU_IMAGES_SQL` writes one
  `sku_images` row (`source='omsguru'`) per key: own name > name without
  channel tags (`_AI`, `_AI1`, `_N`, `_NEW`, `_INF`) > names of listings with
  the same `oms_sku_id` (2XL/XXL, Ajio names; groups of 2-50 listings
  only, placeholder ids are ignored). Linear rebuild, only new/changed rows
  are written, 120 s statement timeout.
- Scan-time lookup (`resolveItemImages`): manual > line image > forward-scan
  > omsguru, then same style + colour in another size
  (`regexp_replace(sku_key, '_[^_]*$', '')`, expression index) flagged
  `imageMatch: 'style'` ("Photo shows another size"). URLs are stored, not
  image bytes (they are marketplace CDN links).

## Re-packed AWBs: nightly clean-up (`server/src/db/duplicateRecordings.ts`)
- Packing the same AWB again replaces the earlier video: every night at
  `DUPLICATE_RECORDING_CLEANUP_HOUR_IST` (02:00 IST) each active org keeps the
  newest recording per tracking id and deletes the older ones. Each delete is
  one guarded statement that re-checks the kept video and every hold at that
  moment, removes the `recording_sessions` row (`video_assets` and share links
  cascade) and returns its Storage paths; the files are deleted afterwards.
  Catch-up after a restart within 3 h of the start hour; a nightly start that
  finds an admin run going retries every 5 min.
- The newest video only replaces the older ones when its upload completed,
  its Storage file exists and it is at least `DUPLICATE_RECORDING_MIN_SECONDS`
  (5 s) long, so an accidental short re-scan never wipes the real video.
  The delete also re-checks that the kept recording still owns that exact
  completed file (`storage_path` = the one checked in Storage).
- `keeper_short`: an older video is also kept when the newest is under half
  its length or under a quarter of its file size (a stray re-scan of an
  already packed label records the next parcel; a crash-recovered fragment).
  Recovered videos report chunks x 2 s, not "now - start" (that inflated them).
- Older recordings are held back (kept) while they are evidence or in use:
  legal hold, any review status but `none` (`disputed` or `resolved`), an
  active share link, or an Ajio WFR request. Also
  kept when "re-pack" is not certain: different order ids (`other_order`),
  more than `DUPLICATE_RECORDING_MAX_GAP_DAYS` apart (`far_apart`), or the
  server received the older one after the newer one (`order_unclear`:
  station clock wrong or offline upload).
- A Storage delete failure goes to `pending_storage_deletions` (drained by the
  retention purge). `UNKNOWN` tracking ids are never grouped. Each run writes
  an audit log (`DUPLICATE_RECORDING_CLEANUP`, resource `nightly` / `admin`)
  listing every deleted recording with its Storage paths (restore from the
  bucket's soft delete if one was wrong).
- Admin: `GET /api/admin/duplicate-recordings/preview` (dry run) and
  `POST /api/admin/duplicate-recordings/cleanup` (run now), own org only.

- Incomplete scans (`server/src/trackingMatch.ts`, `resolveScanTracking`):
  exact match first, then carrier-aware prefix/suffix fragments inside the
  operator's organization. A fragment links only when it identifies exactly
  one verified shipment (`4729054594FPL` -> `SF4729054594FPL` suffix,
  `068905FPL` leading-zero suffix, `SF4717812001F` -> `SF4717812001FPL`
  prefix); zero/multiple matches never auto-link — the packing page shows
  `ScanMatchAlert` (pick / rescan / record-anyway) and waits before linking.
  Resolve/order-context/mappings responses carry `scannedTrackingId`,
  `canonicalTrackingId`, `matchKind`, `candidates`; recordings keep the
  original scan in `scannedTrackingId` (IndexedDB session + queue record).
- Piece-count duration limit (`client/src/utils/recordingDuration.ts`):
  capture starts after the scan resolves; the admin-configured default is
  30 seconds per physical item (5–600 seconds allowed), summed across all
  SKU lines and quantities under the tracking ID. Missing/invalid quantity
  counts as one item; an unknown total uses one item until verified order
  lines arrive. The timer starts at `MediaRecorder.start()`, is shown at the
  station, and auto-stops/finalizes at the deadline. The limit is independent
  of upload status; the 150 MB file cap also applies. Admin value is stored
  in the per-organization `packing_settings` table.

## Order details on the packing page
- Order context (marketplace, SKUs, photos) is looked up by tracking id only.
  When the parcel has no SKU
  lines yet (label just generated, 5-minute copy), the page re-resolves every
  `ORDER_REFRESH_MS` (20 s) up to `ORDER_REFRESH_MAX_TRIES` (15) and fills
  the lines + photos in when they exist (`shouldAutoRefreshOrder`), without
  resetting the packer's ticks; the multi-item pop-up then fires.

## Multi-item pop-up (packing page)
- When the scanned parcel has more than one unit (several SKUs, or one SKU
  x2 on one or more lines), `MultiItemAlert` shows every SKU with photo and
  count for `MULTI_ITEM_ALERT_MS` (3 s) plus a two-note chime, once per
  parcel. It never takes focus (scanner keeps typing into the scan input);
  tap / Esc / next scan close it. Grouping: `summarizeParcel`. Grid ticks
  are per line index (one SKU can sit on two lines).

## Meesho flyer scan: REMOVED (Oct 2026)
- Flyer scan, the Meesho Flyer page, the auto-flyer and link-up switches,
  the stored Meesho seller login, companion pairing tokens, every
  `/api/meesho/*` endpoint and the Meesho link-up companion app
  (`meesho-linkup-app`, its release workflow and download route) are gone.
  Do not bring any of it back without the owner asking.
- Data is KEPT, only hidden: `recording_sessions.flyer_*` and
  `meesho_settings` columns stay (ensureRuntimeTables still creates them);
  the upload upsert never writes `flyer_id`, so saved ids stay as they were.
  The re-pack clean-up still holds older recordings with an unlinked
  (PENDING) flyer id (`flyer_pending`), so saved flyer data is never deleted.
- `/api/me` still answers `packing.autoFlyerScan: false`: older builds (open
  tabs, the desktop app's bundled UI) read a missing value as ON.
- Old `vms_comp_…` tokens get 401 in the auth middleware. Published
  companion installers (GitHub releases `meesho-v*`) were left in place.
- The VMS packing desktop app (Electron, `client/electron`) is unchanged.

## Public video links
- "Copy public link" (Video Library) -> `POST /api/videos/:id/share`
  (manager+, one live token per video, 256-bit base64url) ->
  `https://<app>/share/<token>`. The SPA route `/share/:token` is outside the
  login layout and calls `GET /api/public/videos/:token` (no auth, 60/min,
  no-store): returns only a 10-min signed URL + tracking/order/marketplace/
  recorded time. `DELETE /api/videos/:id/share` revokes (a signed URL
  already handed out still works for its <=10 min); deleting a video
  cascades its links. nginx serves `/share/` with `X-Robots-Tag: noindex`.
  Nothing else in VMS is public.

## Fonts / icons
- Inter + Material Symbols are self-hosted (`client/src/assets/fonts`, via
  `index.css` @font-face, hashed into /assets). Icons are 1em boxes hidden
  until `document.fonts` loads them (`html.icons-ready`, main.tsx) — raw
  ligature names must never show. Only JetBrains Mono uses Google Fonts.

## OMSGuru (server-side only)
- Token + client ID stay on the backend (`OMSGuru_TOKEN`/`OMSGuru_CID`);
  never put them in `VITE_*` (bundles are public, payloads carry buyer
  PII, rate budget is shared). VMS only uses them for the admin
  "Test connection" probe now; the `omsguru/` client + sync modules are
  kept (tested) but no longer scheduled or called per scan.
  Creds resolve per-org from `omsguru_settings` (admin UI, rotatable)
  with env fallback; token is masked (`••••1234`) everywhere outside DB.
- Lookup chain: AWB matched in invoices → `sub_order_id` → order details
  → `sku_code` → listing `img_url`. No AWB-direct endpoint exists.
- **List pagination is ASCENDING by internal id (proven live Sep 2026):
  `last_id=0` starts at the OLDEST row in the window, never the newest.**
  Never assume page 1 is recent — use short trailing windows (scan) or
  persisted `omsguru_poll_state` cursors (poll) to reach new rows.
- Invoices accept NO `warehouse_id` (= all warehouses, one stream);
  orders accept NO `status_id` (= all statuses, one stream per warehouse).
  Both proven live despite stricter Swagger markings.
- `order_details?sub_order_id=` does NOT filter reliably (returns
  unrelated/empty sets) — never build on it; `order_details?id=` (numeric
  OMSGuru id) is exact.
- Invoice/order rows carry NO status fields; item rows carry `status`.
  Trackers arrive bare in the API (UI adds `( courier )` suffixes for
  display); matching stays suffix-tolerant anyway.
- Throttling arrives as HTTP 429 AND as HTTP 200 + `{error:-4,message:
  "API Throttled"}` — the client backs off on both (GAS lesson).
- `GET /order_api/warehouses` lists all warehouses (50+; e.g. 6688 =
  "DEFAULT 33299"). Status polling covers the configured CSV only;
  invoices cover everything post-invoice.
- Ajio renders from OMSGuru like every marketplace but is NEVER renamed
  by it (`usesSubOrderIdentity` is Meesho-only); Meesho identity prefers
  the first item `subOrderId`.
- Channel company IDs: Amazon Flex 16778, Flipkart 17040, Meesho 17970,
  Myntra PPMP 18116/51680, Amazon FBA 22475, Ajio Api 59585. Invoices and
  orders use `channel_id`; `list_channel_listings` uses the documented
  `channel_company_id`.
- Resolve (`GET /api/order-context/resolve`) no longer calls OMSGuru: it
  reads Order Imports mappings, then `marketplace_orders` (Forward Scan
  copy), then one direct Forward Scan DB read for a miss. Pre-invoice
  orders carry no tracker — those AWBs can never match. Admin can probe
  OMSGuru with `POST /api/admin/omsguru-test` (also reports warehouse count).

## Common Gotchas
- **Every `pg` pool needs error listeners** (`guardPool` in
  `server/src/db/poolConfig.ts`): a dropped connection is an `'error'` event,
  and unhandled it killed the whole API (found by a load test, Dec 2026).
- **Integration API rate headers**: the server-wide limiter writes its own
  `X-RateLimit-*` after route hooks, so the key's budget is set in `onSend`.
- **Storage rules** are tested against the emulators by
  `.github/workflows/storage-rules.yml` (`scripts/test-storage-rules.mjs`);
  that does not publish them. An upload onto an existing
  path is evaluated as `create` (emulator; the docs call `update` metadata
  only), so `create` must check ownership of `resource` too.
- **`VITE_API_URL` is build-time**: an empty value or `localhost` in a production
  build breaks all `/api/*` calls (including video-metadata POST) only after
  deploy. Client falls back to page origin via `client/src/utils/apiBase.ts`;
  compose/workflow default it to `https://$APP_DOMAIN`.
- **`ALLOWED_ORIGINS` must include the public frontend origin** in prod
  (e.g. `https://vms.youthnic.shop`), else browser metadata POSTs fail CORS.
  Server trims entries and logs effective origins on startup.
- **Server `ensureRuntimeTables()`** runs on startup - adds columns/tables if missing (idempotent)
- **Firebase Admin init** supports both service account JSON and ADC; bucket name falls back to `${project_id}.firebasestorage.app`
- **Order mapping reconcile** endpoint (`/api/jobs/order-mappings/reconcile`) requires `ORDER_RECONCILE_SECRET` via header `x-cron-secret` or `Authorization: Bearer`
- **Video upload** uses 500MB multipart limit (`@fastify/multipart`)
- **Client build** injects env vars at build time via Vite `define` - must rebuild for changes
- **Docker**: Traefik labels for routing; backend healthcheck on `/health/live`
  (logged at warn only). Measured idle (Oct 2026): backend ~0% CPU / ~50 MB,
  frontend ~3 MB; the VPS's big consumer is the separate Forward-Scan app.
  Guard rails, not squeeze: backend 1 GB / 1.5 CPU, heap
  `--max-old-space-size=640` (ExcelJS loads whole Order Imports workbooks),
  frontend 64 MB / 0.5 CPU, `init: true`,
  30 s stop grace. Do NOT add scale-to-zero / sleep: in-process schedules
  and packers' first scans need the API awake, and idle Node costs nothing.
  `server/src/monitoring.ts` samples event-loop p99 + RSS every minute
  (`[monitor]` warnings, System Health "Server resources"); `vps-check`
  workflow prints docker stats, OOM kills and log sizes.

## Database Schema (key tables)
- `organizations`, `users`, `organization_members` (role: ADMIN/MANAGER/PACKER)
- `stations` (warehouse + code), `recording_sessions`, `video_assets`
- `marketplace_order_mappings` (tracking_id → order_id + marketplace)
- `marketplace_retention_policies` (video/data retention days per marketplace)
- `packing_settings` (per-organization capture seconds per physical item)
- `marketplace_orders` (Forward Scan copy + manual orders, 3 days, one row per AWB, `is_meesho`, `manual_override`)
- `sku_images` (SKU photo links; `source` = forward-scan | manual | omsguru), `forward_scan_sync_state` (per-org health + photo cursor)
- `omsguru_listings` (nightly listing copy), `omsguru_listing_sync_state` (cursor per channel), `sku_image_sync_runs` (run ledger)
- `omsguru_order_cache`, `omsguru_sku_photos`, `omsguru_poll_state` (legacy, no longer written), `omsguru_settings`
- `audit_logs`, `order_import_batches`

## Deployment
- Hostinger VPS with Traefik + Let's Encrypt
- `docker-compose.hostinger.yml` defines backend (port 8080) + frontend (nginx port 80)
- Domain: `vms.youthnic.shop`
- Backend exposed at `/api/*` and `/health/*`, frontend at `/`
