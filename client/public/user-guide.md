# PVMS Packing Video System

PVMS links each packing recording to the parcel tracking ID scanned at the station. The same account, role checks, recording rules, and upload queue are used in the web app and the Windows desktop app.

## Roles and access

| Role | What you can do |
| --- | --- |
| Admin | Manage users, stations, recording settings, retention, API access, and operational pages. |
| Manager | Review videos, orders, reports, stations, and team workflows. Some system controls remain admin-only. |
| Packer | Use the packing station and view the local upload queue. |

Sign in with the account provided by your administrator. PVMS checks your organization membership and role before opening role-specific pages. If the server cannot confirm access, the app shows an access check instead of guessing a role. Retry the check when the connection returns, or sign out and sign in again if the account changed. The server remains the final authority for every protected action.

The app may show the last role it verified for the same account while temporarily offline. In that state, server actions still require valid access; do not switch accounts on a shared station without signing out first.

## Web and desktop apps

The desktop app is the same PVMS application in a Windows shell. Both versions use the same login, roles, packing flow, camera rules, local queue, Firebase upload, and server metadata. The desktop app additionally keeps a local disk mirror of unfinished recordings and can continue background uploads while hidden in the system tray. Use the desktop app on a packing PC when you need that extra local recovery copy.

Keep the app open and the computer powered while queued work is uploading. On the desktop app, closing the window hides it to the tray; use the tray menu to quit completely. Avoid clearing browser/app storage while uploads are pending.

## Pack a parcel

1. Open **Packing Station** and wait for the camera-ready indicator.
2. Scan the parcel's shipping label. The tracking ID is normalized before matching.
3. Check the order context when it appears. It may include marketplace, order ID, SKU lines, quantities, and product photos.
4. Pack and seal the parcel in view of the camera.
5. Scan the next label or use **Stop**. PVMS finalizes the current recording and queues it locally before moving to the next parcel.

The current recording keeps the tracking and order association captured when it started. A new scan ends the prior recording before the next parcel starts, so a video is not reassigned to the next label. If a partial tracking scan could match more than one shipment, choose the correct match or rescan before recording against it. Invalid labels and flyer/bag codes are rejected without changing the active parcel.

## Orders, SKUs, and quantities

PVMS looks up parcel context by tracking ID. Synced order data can show each SKU, its quantity, and an available product photo. If the order copy is still catching up, the station may refresh the order context for a short period; continue packing only after checking the parcel details. Ask an administrator to correct missing or inaccurate order information rather than changing the tracking ID on a recording.

Every physical unit counts toward recording time, including repeated units of one SKU and units across different SKU lines. For example, two shirts plus one accessory count as three items. A missing or invalid quantity counts as one item for that line. If there are no usable order lines yet, the parcel is treated as one item until verified quantities arrive.

## Recording time and auto-stop

The default maximum is **30 seconds per physical item**. The organization administrator can change the seconds-per-item value in **Settings → Packing recording limit** (allowed range: 5–600 seconds). The limit is the configured value multiplied by the total item count:

| Items | At the default 30 seconds per item |
| ---: | ---: |
| 1 | 30 seconds |
| 2 | 60 seconds |
| 3 | 90 seconds |
| 5 | 150 seconds |
| 10 | 300 seconds |

The clock starts when camera capture actually starts, not when the video uploads. The station shows elapsed and remaining time. At the limit, PVMS automatically stops, saves, and queues the recording. Scanning another parcel also stops and saves the current video first. You can stop manually at any time. A separate file-size safety cap may stop unusually large recordings sooner.

## Upload queue and recovery

Open **Upload Queue** to check each local recording:

| State | Meaning |
| --- | --- |
| Pending | Saved locally and waiting for its turn. |
| Uploading | Sending the video to Firebase Storage; progress is shown. |
| Retrying | A temporary problem occurred; the next attempt is scheduled automatically. |
| Failed | Three attempts failed, or the local file is missing. Automatic attempts stop for this recording; its saved details and available video bytes are kept. Use **Reset & retry** after fixing the cause. |
| Uploaded | Firebase upload and server metadata save both completed. The local video bytes can then be removed; a small status record remains in the recent queue history. |

Uploads run oldest-ready first, one at a time per device. A recording gets **at most three automatic attempts per cycle**, including interrupted uploads recovered after a restart. A waiting or failed recording never blocks newer ready recordings. Each PC runs independently. The queue and recording chunks survive navigation and normal restarts; reopening the app or restoring internet does not reset the attempt count or retry timer.

Use **Uploaded** to see completed recordings and **Failed uploads** to review stopped uploads, error reasons, failed-attempt history, and the recorded PC. Manual retry starts a new three-attempt cycle without deleting the video or earlier failure history. Keep the original device available until the row says **Uploaded**.

If a recording reports missing local video bytes, other uploads continue. Do not clear or reinstall the app. Keep the device available and ask an administrator to help recover the recording. On desktop, the disk mirror may restore a video missing from browser storage. On web, keep the browser profile and site data intact.

Administrators can monitor packers and devices in the organization queue, including last-seen time, online/offline state, assigned PC, progress, failed-attempt count, and error details. Offline devices resume local work when they reconnect; the server cannot upload files from a powered-off PC. Pending uploads are preserved by stale cleanup, and a separate server ledger retains reported failures even after a later successful retry. Update older desktop installations to receive this retry policy. An open web tab checks for a new PVMS version every 5 minutes and reloads itself once no recording is running or being saved.

The desktop app keeps a separate disk-mirror folder for each signed-in PVMS account, so its recovery flow does not mix account queues. This is not an operating-system security boundary: anyone using the same Windows login may be able to access that Windows user's app data. Use separate Windows accounts for stronger local isolation, and sign out of PVMS before another person uses the app. Old recordings stay on the original device until both cloud upload and server metadata persistence are confirmed.

## Video library and sharing

Authorized staff can search the Video Library by tracking ID and related order information, review a recording, and use the available retention and review controls for their role. An administrator controls retention settings.

Authorized staff may create a public share link for a video. Anyone with that link can view the shared video while the link is active. Revoke the link when it is no longer needed. A playback URL already issued can remain usable briefly while its short expiry runs out. Share only with the intended recipient.

## API access

The optional integration API provides read-only, permission-scoped access to video, order, tracking, marketplace, and station information. Its base URL is `https://vms.youthnic.shop/api/v1`. Send requests over HTTPS with the `X-API-Key` header. Do not put the key in a URL or query string.

| Method | Endpoint | Permission | What it returns |
| --- | --- | --- | --- |
| GET | `/videos` | `videos:list` | Searchable, paginated video records. |
| GET | `/videos/{id}` | `videos:read` | One video record and its metadata. |
| GET | `/videos/{id}/playback` | `videos:playback` | A short-lived signed playback URL. |
| GET | `/orders` | `orders:list` | Retained order details, including SKU and quantity. |
| GET | `/tracking/{trackingId}` | `tracking:read` | Tracking mappings and permitted related records. |
| GET | `/marketplaces` | `marketplaces:list` | Marketplace summary and video counts. |
| GET | `/stations` | `stations:list` | Station identifiers and status. |

Only an administrator can create or manage API keys. Create a separate key for each integration and grant only the permissions it needs. The full key is shown once; store it in a server-side secret manager. Never put it in browser code, shared documents, screenshots, or this guide. Disable a key to pause it, rotate a compromised key, and revoke keys that are no longer used. The default rate limit is 60 requests per minute; honor `429` responses and the `Retry-After` header.

The playback URL expires after five minutes. Treat it like a password while it is valid. Disabling or revoking the API key does not invalidate a URL that was already issued.

The API excludes buyer/staff personal data and internal storage paths. Order copies normally expire after 72 hours; video retention follows the organization's configured policy. Administrators can view the current API contract, interactive examples, full permission list, and usage details under [Settings → Manage API access](https://vms.youthnic.shop/settings/api/documentation) after signing in. The application does not publish any organization's orders, videos, API keys, or account data in this guide.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| Access check does not finish | Check internet access, choose **Check access again**, or sign out and sign in again. Contact an administrator if access is denied. |
| Camera is unavailable | Close other apps using the camera, reconnect it, then reload PVMS. The desktop app needs camera permission. PVMS records video only, not audio. |
| Order or SKU details are missing | Confirm the scanned label, wait briefly for synced order data, and ask an administrator to review the order copy if it remains incorrect. |
| Upload is retrying | Keep the device online and PVMS open. Check **Upload Queue** for progress and retry timing. Do not clear local storage or delete the app while work is pending. |
| Upload is failed | Use **Retry** after checking internet access. Repeated failures may need an administrator to check the service connection. |
| Desktop video needs recovery | Reopen PVMS while signed into the same account and allow it to reconcile the local disk mirror. Do not manually move or delete files from the app data folder. |
| A scan is ambiguous | Rescan the label or choose the exact verified shipment before continuing. Never guess which parcel a recording belongs to. |

## Keep recordings correctly associated

Do not share sign-ins, change the tracking ID mid-parcel, or clear an unfinished queue. Report incorrect order context, repeated camera failures, or queue entries with missing video bytes to an administrator. The most reliable recovery information is the tracking ID, the station, the visible queue state, and whether the device is online. Do not send passwords, API keys, signed playback URLs, or video links in a support request unless the recipient is authorized to receive them.
