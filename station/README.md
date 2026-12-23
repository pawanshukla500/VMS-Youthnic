# PVMS Station (Windows)

The packing-station app: its own Windows interface, camera recording and upload
queue. The server is used only through the [station API](../STATION_API.md);
no web page is loaded.

## Requirements

Windows 10 or 11, 64-bit (.NET Framework 4.8 is built in), a webcam of at least
720p, a keyboard-style barcode scanner.

## At the station

1. On the web packing page, **Desktop App** → **PVMS Station**, then run the
   downloaded `PVMS-Station-Setup-x.y.z.exe` (no administrator rights needed).
2. Sign in with the usual VMS account. The station comes from the account.
3. Scan the shipping label: the order shows and recording starts.
4. Tick each item, `F8` for a photo, then **Stop** or scan the next label.

A Flipkart or Myntra (EJ & VB) label is refused with a beep and a red notice and
is not recorded: those parcels are packed in the Flipkart VMS application.

## Video

- Up to 2560×1440 at 30 fps, H.264 (High profile) in MP4, written by the PC's
  hardware encoder when it has one.
- **Auto** quality (the list beside the camera) picks by the PC: 2K needs a
  hardware encoder, 4 processors, 6 GB RAM and a camera that delivers 2K at
  30 fps; otherwise 1080p, or 720p on a weak PC. Two recordings in a row that
  drop frames step it down one level; a new app version tries again. A camera
  that is slow at 2K is tried at 1080p, and goes back to 2K if it is no faster.
  Another camera is judged afresh.
- A black camera picture (privacy switch off, lens covered) is announced with a
  beep and a red notice. Recording is not blocked.
- Every frame carries `DD-MM-YYYY HH:mm:ss IST`, the station name and code and
  the tracking id, burned into the picture. The time follows the server, not the
  PC's clock; a video recorded before the PC ever reached the server says
  `(PC time)`. Operators cannot edit either.
- Admins see each station under **Live Stations** in the web app, with a live
  low-resolution view on request. The station shows **Admin is viewing live**
  while someone watches.

The limit is the admin's seconds-per-item setting (default 30) times the number
of items. Recording stops by itself at the limit or at 150 MB.

Closing the window leaves the app in the tray with the camera off, still
uploading. It also starts in the tray with Windows. Videos stay on the PC until
the server confirms them.

| Problem | What to do |
| --- | --- |
| "Camera not ready" | Close other programs using the camera, press **Restart camera**. |
| "Camera picture is black" | Switch the camera on or uncover it, or pick the other camera in the list beside **Restart camera**. |
| "Offline — uploads wait" | Keep packing. Uploads resume by themselves. |
| Uploads "failed" | **Retry** in Recent recordings, then **Report issue**. |

Logs: tray icon → **Open logs folder**
(`%LOCALAPPDATA%\PVMS Station\logs\station.log`). Uninstalling keeps
`%LOCALAPPDATA%\PVMS Station`, so videos not yet uploaded survive.

Do not run it at the same time as the web packing page or the Electron app: only
one program can use the camera. Before removing the Electron app from a PC, let
its upload queue empty (its queue is separate).

## Build

```powershell
.\build.ps1 -Test
.\build.ps1 -Installer -Config C:\path\config.json
```

The installer needs NSIS 3 (`makensis.exe`). Without `-Config`, settings come
from `VITE_API_URL`, `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_STORAGE_BUCKET`,
`VITE_FIREBASE_PROJECT_ID`:

```json
{ "apiUrl": "https://vms.example.com", "firebaseApiKey": "…",
  "storageBucket": "….appspot.com", "projectId": "…" }
```

`apiUrl` must be `https` (plain `http` only for this computer). The Firebase web
API key is public by design; no other secret goes in the file.

## Release and update

1. Raise `VERSION`.
2. Run the GitHub workflow **Release station app**. It copies the installer to
   the server and attaches it to the GitHub Release `station-v<version>`.

Installed stations check at start and every 4 hours, verify the SHA-256, and
install when nobody is packing (in the tray, or 10 minutes idle). A failed
install is retried once a day.

## Before the first roll-out

- **Antivirus.** The files are not code-signed. Quick Heal quarantined the
  installer, and the app that ran an update, during testing. Sign the release
  with a code-signing certificate, or have the station PCs' antivirus allow it,
  and report the false positive to the vendor.
- **Server.** Deploy the server changes first (marketplace SKU, `native`
  recording mode, update feed).
- **Firebase.** If App Check is enforced, or the web API key is restricted to
  website referrers, sign-in or uploads from this app will be refused.
- Try one station for a full shift before the rest.

## Layout

| Path | Content |
| --- | --- |
| `src/Core` | Packing rules, API and Storage clients, persistent queue, sync |
| `src/Media` | Camera, watermark, H.264 recorder (Media Foundation) |
| `src/App` | Window, packing workflow, tray, updates |
| `tests/Tests.cs` | Rule, queue and recording tests (synthetic camera) |
