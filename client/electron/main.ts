// PVMS Packing Station — Electron main process.
//
// Thin native shell around the SAME Vite React build as the web app.
// Recording, queueing, and uploading all run unchanged in the renderer
// (Chromium), so packing behaviour stays identical. The shell adds:
//   - local disk mirror IPC (videos survive browser-storage eviction)
//   - close-to-tray so uploads keep running in the background
//   - OS sleep hold while recording/uploading
//   - auto-launch at login, single instance, auto-update
import { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, powerSaveBlocker, powerMonitor, dialog, shell, protocol } from 'electron';
import { autoUpdater } from 'electron-updater';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { isSafeExternalUrl, isPathInsideDir, isTrustedRendererUrl } from './safeUrl';
import { canInstallUpdateNow, createFileLogger } from './support';

const APP_SCHEME = 'app';
const APP_HOST = 'localhost';
const APP_USER_MODEL_ID = 'shop.youthnic.pvms.packing';
// Renderer dev server (must match `npm run electron:dev` in package.json).
const DEV_URL = process.env.ELECTRON_DEV_URL || 'http://127.0.0.1:5173/';

// Custom protocol must be privileged BEFORE app.ready() so BrowserRouter
// routes, module workers, and fetch() all work from app:// URLs.
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, allowServiceWorkers: false },
  },
]);

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let updateReady = false;
let startHidden = false;
// Last time the page reported a recording or pending uploads.
let lastBusyAt = Date.now();

let logger: ReturnType<typeof createFileLogger> | null = null;
function log(level: 'info' | 'warn' | 'error', source: string, message: string) {
  logger ??= createFileLogger(path.join(app.getPath('userData'), 'logs'));
  logger.write(level, source, message);
  (level === 'info' ? console.log : console.warn)(`[${source}] ${message}`);
}
const errorText = (err: unknown) => (err instanceof Error ? err.stack || err.message : String(err));

// ---------------------------------------------------------------------------
// Disk mirror store
// ---------------------------------------------------------------------------

// Videos mirrored to disk live under the OS user-data dir (NOT the browser
// profile), so a browser storage eviction can never lose a packing video.
function recordingsDir(ownerUid: string): string {
  // Firebase UIDs are data, never path segments. Separate accounts in the
  // same OS profile get independent disk-mirror folders.
  const accountFolder = createHash('sha256').update(ownerUid).digest('hex');
  const dir = path.join(app.getPath('userData'), 'pvms-recordings', accountFolder);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sanitizeOwnerUid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const uid = value.trim();
  return uid.length > 0 && uid.length <= 256 ? uid : null;
}

function sanitizeOwnerEmail(value: unknown): string | null {
  return typeof value === 'string' && value.includes('@') && value.length <= 320 ? value.trim().toLowerCase() : null;
}

// Builds before per-account folders saved every recording in the shared
// pvms-recordings root. Move only the files whose saved packer matches the
// signed-in account; anything else stays where it is, never deleted.
async function adoptLegacyRecordings(dir: string, ownerUid: string, ownerEmail: string | null): Promise<void> {
  if (!ownerEmail) return;
  const root = path.join(app.getPath('userData'), 'pvms-recordings');
  let files: string[];
  try {
    files = await fs.promises.readdir(root);
  } catch {
    return;
  }
  for (const file of files) {
    const match = /^([a-zA-Z0-9_-]{1,128})\.(mp4|webm)$/.exec(file);
    if (!match) continue;
    const id = match[1];
    try {
      const meta = JSON.parse(await fs.promises.readFile(path.join(root, `${id}.json`), 'utf8'));
      const packer = typeof meta?.packerId === 'string' ? meta.packerId.trim().toLowerCase() : '';
      if (packer !== ownerEmail) continue;
      if (fs.existsSync(path.join(dir, file))) continue;
      await fs.promises.writeFile(path.join(dir, `${id}.json`), JSON.stringify({ ...meta, ownerUid }));
      await fs.promises.rename(path.join(root, file), path.join(dir, file));
      await fs.promises.unlink(path.join(root, `${id}.json`)).catch(() => undefined);
    } catch {
      // Unreadable metadata: leave the legacy file untouched.
    }
  }
}

// Recording ids are uuids, but never trust the renderer for path building.
function sanitizeRecordingId(id: unknown): string | null {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : null;
}

function isInternalRendererUrl(value: string): boolean {
  let devOrigin: string | undefined;
  if (!app.isPackaged) {
    try { devOrigin = new URL(DEV_URL).origin; } catch { return false; }
  }
  return isTrustedRendererUrl(value, { appScheme: APP_SCHEME, appHost: APP_HOST, devOrigin, allowDev: !app.isPackaged });
}

function assertTrustedRenderer(event: any): void {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('Untrusted desktop renderer');
  if (event.senderFrame && event.senderFrame !== event.sender.mainFrame) throw new Error('Subframes cannot access desktop storage');
  const url = event.senderFrame?.url || event.sender.getURL();
  if (!isInternalRendererUrl(url)) throw new Error('Desktop storage is available only to the PVMS app');
}

function registerMirrorIpc() {
  // Write via .tmp + atomic rename so a crash can never leave a half-written
  // video that a later reconcile would mistake for a complete recording.
  ipcMain.handle('desktop:save-recording', async (event, payload) => {
    assertTrustedRenderer(event);
    const ownerUid = sanitizeOwnerUid(payload?.ownerUid);
    const id = sanitizeRecordingId(payload?.id);
    const ext = payload?.ext === 'mp4' ? 'mp4' : 'webm';
    const data = payload?.data;
    if (!ownerUid || !id || !(data instanceof ArrayBuffer) || data.byteLength === 0 || data.byteLength > 200 * 1024 * 1024) {
      throw new Error('Invalid recording payload');
    }
    const dir = recordingsDir(ownerUid);
    const tmpPath = path.join(dir, `${id}.tmp`);
    const finalPath = path.join(dir, `${id}.${ext}`);
    const metaPath = path.join(dir, `${id}.json`);
    await fs.promises.writeFile(tmpPath, Buffer.from(data));
    await fs.promises.writeFile(
      metaPath,
      JSON.stringify({ ...(payload?.meta ?? {}), ownerUid, ext, size: data.byteLength, savedAt: new Date().toISOString() })
    );
    await fs.promises.rename(tmpPath, finalPath);
    log('info', 'mirror', `saved ${id}.${ext} (${data.byteLength} bytes)`);
    return { path: finalPath, size: data.byteLength };
  });

  ipcMain.handle('desktop:read-recording', async (event, payload) => {
    assertTrustedRenderer(event);
    const ownerUid = sanitizeOwnerUid(payload?.ownerUid);
    const id = sanitizeRecordingId(payload?.id);
    if (!ownerUid || !id) throw new Error('Invalid recording request');
    const dir = recordingsDir(ownerUid);
    const match = (await fs.promises.readdir(dir)).find((f) => f === `${id}.mp4` || f === `${id}.webm`);
    if (!match) throw new Error('Recording not found on disk');
    const buf = await fs.promises.readFile(path.join(dir, match));
    let meta: Record<string, unknown> | null = null;
    try {
      meta = JSON.parse(await fs.promises.readFile(path.join(dir, `${id}.json`), 'utf8'));
    } catch {
      meta = null;
    }
    if (meta && meta.ownerUid !== undefined && meta.ownerUid !== ownerUid) throw new Error('Recording is not owned by this account');
    const exact = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    return { id, ext: match.endsWith('.mp4') ? 'mp4' : 'webm', data: exact, meta };
  });

  ipcMain.handle('desktop:list-recordings', async (event, payload) => {
    assertTrustedRenderer(event);
    const ownerUid = sanitizeOwnerUid(payload?.ownerUid);
    if (!ownerUid) throw new Error('Invalid account identity');
    const dir = recordingsDir(ownerUid);
    await adoptLegacyRecordings(dir, ownerUid, sanitizeOwnerEmail(payload?.ownerEmail));
    const files = await fs.promises.readdir(dir);
    const entries = [];
    for (const file of files) {
      if (!file.endsWith('.mp4') && !file.endsWith('.webm')) continue;
      const id = file.replace(/\.(mp4|webm)$/, '');
      try {
        const stat = await fs.promises.stat(path.join(dir, file));
        let meta: Record<string, unknown> | null = null;
        try {
          meta = JSON.parse(await fs.promises.readFile(path.join(dir, `${id}.json`), 'utf8'));
        } catch {
          meta = null;
        }
        entries.push({ id, ext: file.endsWith('.mp4') ? 'mp4' : 'webm', size: stat.size, mtimeMs: stat.mtimeMs, meta });
      } catch {
        // File vanished mid-list; ignore.
      }
    }
    return entries;
  });

  ipcMain.handle('desktop:delete-recording', async (event, payload) => {
    assertTrustedRenderer(event);
    const ownerUid = sanitizeOwnerUid(payload?.ownerUid);
    const id = sanitizeRecordingId(payload?.id);
    if (!ownerUid || !id) throw new Error('Invalid recording request');
    const dir = recordingsDir(ownerUid);
    for (const name of [`${id}.mp4`, `${id}.webm`, `${id}.json`, `${id}.tmp`]) {
      try {
        await fs.promises.unlink(path.join(dir, name));
      } catch {
        // Already gone — fine.
      }
    }
    return { deleted: true };
  });

  ipcMain.handle('desktop:get-version', (event) => {
    assertTrustedRenderer(event);
    return app.getVersion();
  });
}

// ---------------------------------------------------------------------------
// Background-upload support: sleep hold + tray
// ---------------------------------------------------------------------------

let sleepBlockerId: number | null = null;
let lastUploadHeartbeat = 0;

function registerUploadHoldIpc() {
  ipcMain.on('desktop:upload-hold', (event, payload) => {
    try {
      assertTrustedRenderer(event);
    } catch {
      return;
    }
    if (payload?.active !== true) {
      // The page says it is done: drop the hold now.
      lastUploadHeartbeat = 0;
      return;
    }
    lastUploadHeartbeat = Date.now();
    lastBusyAt = Date.now();
    if (sleepBlockerId === null) {
      sleepBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    }
  });

  // The renderer heartbeats every ~25s while work is pending; if it goes
  // quiet (page idle, renderer crashed) the hold releases by itself.
  setInterval(() => {
    if (sleepBlockerId !== null && Date.now() - lastUploadHeartbeat > 75_000) {
      try {
        powerSaveBlocker.stop(sleepBlockerId);
      } catch {
        // Already stopped.
      }
      sleepBlockerId = null;
    }
  }, 30_000);
}

// ---------------------------------------------------------------------------
// App protocol (serve the packaged Vite build with SPA fallback)
// ---------------------------------------------------------------------------

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.md': 'text/markdown; charset=utf-8',
};

function registerAppProtocol() {
  const distDir = path.join(__dirname, '..', 'dist');
  protocol.handle(APP_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/' || pathname === '') pathname = '/index.html';
      let filePath = path.normalize(path.join(distDir, pathname));
      if (!isPathInsideDir(distDir, filePath)) return new Response('Forbidden', { status: 403 });
      try {
        const stat = await fs.promises.stat(filePath);
        if (stat.isDirectory()) filePath = path.join(filePath, 'index.html');
      } catch {
        filePath = path.join(distDir, 'index.html'); // SPA fallback for routes
      }
      if (!isPathInsideDir(distDir, filePath)) return new Response('Forbidden', { status: 403 });
      const data = await fs.promises.readFile(filePath);
      const mime = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
      return new Response(data, { headers: { 'Content-Type': mime } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

// ---------------------------------------------------------------------------
// Window / tray
// ---------------------------------------------------------------------------

function trayIconPath(): string {
  // Tray + window icons ship with the app (build/ is generated from the repo
  // logo by `npm run electron:icon`). The white tile keeps the black mark
  // readable on any light/dark theme.
  const candidates = [
    path.join(__dirname, '..', 'build', 'tray.png'),
    path.join(__dirname, '..', 'src', 'assets', 'logo.png'),
    path.join(process.resourcesPath, 'build', 'tray.png'),
    path.join(process.resourcesPath, 'logo.png'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Try next.
    }
  }
  return '';
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    (mainWindow as BrowserWindow | null)?.show();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  const iconPath = trayIconPath();
  const icon = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip(`PVMS Packing Station v${app.getVersion()} — uploads run in the background`);
  refreshTrayMenu();
  tray.on('click', () => showWindow());
}

function refreshTrayMenu() {
  tray?.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Packing Station', click: () => showWindow() },
      {
        label: 'Open logs folder',
        click: () => {
          log('info', 'app', 'logs folder opened');
          void shell.openPath(path.join(app.getPath('userData'), 'logs'));
        },
      },
      ...(updateReady ? [{ label: 'Restart and update', click: () => void quitSafely(true) }] : []),
      { type: 'separator' as const },
      { label: 'Quit', click: () => void quitSafely(false) },
    ])
  );
}

function isBusy(): boolean {
  return Date.now() - lastUploadHeartbeat < 75_000;
}

// Quitting stops background uploads, so ask first while work is pending.
async function quitSafely(installUpdate: boolean) {
  if (isBusy()) {
    const options = {
      type: 'warning' as const,
      buttons: ['Keep running', installUpdate ? 'Restart anyway' : 'Quit anyway'],
      defaultId: 0,
      cancelId: 0,
      message: 'A recording or upload is still in progress.',
      detail: 'Videos stay saved on this PC and upload the next time the app runs.',
    };
    const { response } = mainWindow && mainWindow.isVisible()
      ? await dialog.showMessageBox(mainWindow, options)
      : await dialog.showMessageBox(options);
    if (response !== 1) return;
  }
  log('info', 'app', installUpdate ? 'restarting to install update' : 'quit from tray');
  isQuitting = true;
  if (installUpdate) installAndRestart();
  else app.quit();
}

function installAndRestart() {
  autoUpdater.quitAndInstall(true, true);
  // Still running: the installer did not start. Behave like a running app again.
  setTimeout(() => {
    isQuitting = false;
    updateReady = false;
    refreshTrayMenu();
    log('warn', 'update', 'the update did not install; it is tried again at the next check');
  }, 30_000);
}

function createWindow() {
  const iconPath = trayIconPath();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    title: 'PVMS Packing Station',
    backgroundColor: '#0b0e13',
    autoHideMenuBar: true,
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      // Hidden/minimized windows must keep uploading — never throttle them.
      backgroundThrottling: false,
    },
    // Started at Windows sign-in: stay in the tray and just upload.
    show: !startHidden,
  });
  watchRenderer(mainWindow);

  // Let the shared SPA resolve the correct landing page after verifying role.
  if (!app.isPackaged) {
    mainWindow.loadURL(DEV_URL);
    if (process.env.ELECTRON_DEVTOOLS === '1') mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadURL(`${APP_SCHEME}://${APP_HOST}/`);
    if (process.argv.includes('--kiosk')) mainWindow.setKiosk(true);
  }

  // External links (installer download, support pages) open in the real
  // browser — never navigate the app window away.
  const openExternally = (url: string) => {
    if (isInternalRendererUrl(url)) return false;
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return true;
  };
  mainWindow.webContents.setWindowOpenHandler(({ url }) => ({ action: openExternally(url) ? 'deny' : 'allow' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (openExternally(url)) event.preventDefault();
  });

  // Close hides to tray so background uploads continue; quit from the tray.
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
}

// The page holds the upload queue: if it crashes or hangs, bring it back
// (queued videos are on disk, an interrupted recording is recovered).
function watchRenderer(window: BrowserWindow) {
  let recentCrashes: number[] = [];
  window.webContents.on('console-message', (event: any) => {
    if (event.level === 'warning' || event.level === 'error') {
      log(event.level === 'error' ? 'error' : 'warn', 'page', String(event.message));
    }
  });
  window.webContents.on('render-process-gone', (_event, details) => {
    log('error', 'page', `renderer gone: ${details.reason} (exit ${details.exitCode})`);
    if (isQuitting || details.reason === 'clean-exit') return;
    const now = Date.now();
    recentCrashes = [...recentCrashes.filter((at) => now - at < 10 * 60_000), now];
    if (recentCrashes.length > 3) {
      log('error', 'page', 'renderer crashed repeatedly: not reloading again');
      return;
    }
    setTimeout(() => { if (!window.isDestroyed()) window.webContents.reload(); }, 2000);
  });
  window.webContents.on('unresponsive', () => log('warn', 'page', 'renderer unresponsive'));
  window.webContents.on('did-fail-load', (_event, code, description, url) => {
    log('error', 'page', `load failed ${code} ${description} ${url}`);
  });
}

// An update installed from the tray relaunches without arguments; this marker
// keeps a window that was hidden from popping up on its own.
function hiddenRestartMarker(): string {
  return path.join(app.getPath('userData'), 'restart.hidden');
}

function consumeStartHidden(): boolean {
  let marked = false;
  try {
    marked = Date.now() - fs.statSync(hiddenRestartMarker()).mtimeMs < 15 * 60_000;
    fs.unlinkSync(hiddenRestartMarker());
  } catch {
    // No marker.
  }
  return marked || process.argv.includes('--hidden');
}

// Camera for recording. The app is video-only by policy and never requests
// microphone access; everything else (notifications, etc.) stays denied.
function registerPermissions() {
  const { session } = require('electron');
  session.defaultSession.setPermissionRequestHandler((_webContents: unknown, permission: string, callback: (allow: boolean) => void) => {
    callback(permission === 'media');
  });
  try {
    session.defaultSession.setPermissionCheckHandler((_webContents: unknown, permission: string) => permission === 'media');
  } catch {
    // Older handler signature — request handler above is enough.
  }
}

function configureAutoLaunch() {
  // Dev runs would register electron.exe itself.
  if (!app.isPackaged) return;
  try {
    const marker = path.join(app.getPath('userData'), 'autostart.configured');
    const hiddenMarker = path.join(app.getPath('userData'), 'autostart.hidden');
    const firstRun = !fs.existsSync(marker);
    // Older builds registered auto-start without --hidden. Re-register once,
    // but never switch it back on for someone who turned it off.
    // The entry was registered under our own name, which openAtLogin does not see.
    const current = app.getLoginItemSettings();
    const upgrade = !firstRun && !fs.existsSync(hiddenMarker)
      && (current.openAtLogin || Boolean(current.launchItems?.some((item) => item.name === 'PVMS Packing Station' && item.enabled)));
    if (firstRun || upgrade) {
      app.setLoginItemSettings({ openAtLogin: true, name: 'PVMS Packing Station', args: ['--hidden'] });
      fs.writeFileSync(marker, new Date().toISOString());
    }
    fs.writeFileSync(hiddenMarker, new Date().toISOString());
  } catch (err) {
    log('warn', 'app', `auto-launch setup skipped: ${errorText(err)}`);
  }
}

function setupAutoUpdater() {
  if (!app.isPackaged) return;
  try {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('update-available', (info) => log('info', 'update', `downloading ${info.version}`));
    autoUpdater.on('error', (err) => log('warn', 'update', errorText(err)));
    autoUpdater.on('update-downloaded', (info) => {
      log('info', 'update', `${info.version} ready`);
      updateReady = true;
      refreshTrayMenu();
    });
    const check = () => {
      autoUpdater.checkForUpdatesAndNotify().catch((err: unknown) => {
        log('warn', 'update', `check skipped: ${errorText(err)}`);
      });
    };
    setTimeout(check, 30_000);
    setInterval(check, 6 * 3600 * 1000);
    setInterval(() => {
      const ready = canInstallUpdateNow({
        updateReady,
        lastBusyAt,
        now: Date.now(),
        windowVisible: Boolean(mainWindow?.isVisible()),
        systemIdleSeconds: powerMonitor.getSystemIdleTime(),
      });
      if (!ready) return;
      log('info', 'update', 'idle: installing now');
      isQuitting = true;
      try {
        if (!mainWindow?.isVisible()) fs.writeFileSync(hiddenRestartMarker(), '');
      } catch {
        // Worst case the window shows after the restart.
      }
      installAndRestart();
    }, 60_000);
  } catch (err) {
    log('warn', 'update', `auto-update disabled: ${errorText(err)}`);
  }
}

// Reserved for a future system-browser SSO handoff (pvms://auth?...).
function registerDeepLink() {
  try {
    if (!app.isDefaultProtocolClient('pvms')) app.setAsDefaultProtocolClient('pvms');
  } catch (err) {
    console.warn('Protocol registration skipped:', err instanceof Error ? err.message : err);
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  process.on('uncaughtException', (err) => log('error', 'main', errorText(err)));
  process.on('unhandledRejection', (err) => log('error', 'main', errorText(err)));
  app.on('second-instance', () => showWindow());
  app.on('activate', () => showWindow());

  void app.whenReady().then(async () => {
    app.setAppUserModelId(APP_USER_MODEL_ID);
    log('info', 'app', `start v${app.getVersion()} electron ${process.versions.electron}`);
    registerAppProtocol();
    registerMirrorIpc();
    registerUploadHoldIpc();
    registerPermissions();
    startHidden = consumeStartHidden();
    createWindow();
    createTray();
    configureAutoLaunch();
    registerDeepLink();
    setupAutoUpdater();
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('window-all-closed', () => {
    // Tray keeps the app alive for background uploads; quit explicitly.
    if (process.platform === 'darwin') app.quit();
  });
}
