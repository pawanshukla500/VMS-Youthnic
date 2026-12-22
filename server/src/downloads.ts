// Desktop installer publishing: the packing page "Desktop App" button points
// at /api/downloads/latest, which serves the newest Windows installer dropped
// into DESKTOP_DOWNLOAD_DIR (default <server-cwd>/downloads).
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

export const STATION_INSTALLER_PREFIX = 'PVMS-Station-Setup-';

export interface InstallerInfo {
  file: string;
  version: string;
  sizeBytes: number;
  updatedAt: string;
}

export function getDesktopDownloadDir(): string {
  const dir = process.env.DESKTOP_DOWNLOAD_DIR || path.join(process.cwd(), 'downloads');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Newest *.exe by mtime wins so re-publishing is just "drop the new file".
// Version is parsed from PVMS-Packing-Setup-<version>[-arch].exe names.
export function findLatestInstaller(dir: string): InstallerInfo | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  let best: { info: InstallerInfo; mtimeMs: number } | null = null;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.exe')) continue;
    // The native station installer has its own update feed
    // (station-latest.json) and never takes over this button.
    if (entry.name.startsWith(STATION_INSTALLER_PREFIX)) continue;
    const full = path.join(dir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!best || stat.mtimeMs > best.mtimeMs) {
      // Strip the .exe + arch tag (PVMS-Packing-Setup-1.2.3-x64.exe) before
      // parsing so "-x64.exe" can never leak into the version string.
      const base = entry.name
        .replace(/\.exe$/i, '')
        .replace(/-(x64|arm64|ia32)$/i, '');
      const versionMatch = base.match(/(\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?)$/);
      best = {
        mtimeMs: stat.mtimeMs,
        info: {
          file: entry.name,
          version: versionMatch ? versionMatch[1] : 'unknown',
          sizeBytes: stat.size,
          updatedAt: new Date(stat.mtimeMs).toISOString(),
        },
      };
    }
  }
  return best?.info ?? null;
}

// Public CDN hosting: installers are published to Firebase Storage
// (desktop-releases/ prefix, public-read, Google edge cache) because the VPS
// uplink is too slow for 130MB downloads. The login-gated
// /api/downloads/latest 302-redirects here when a release is known (auth is
// still enforced before the redirect); otherwise it streams the local file
// as before. The installer itself carries no secrets.
export interface DesktopReleaseRef {
  version: string;
  file: string;
}

// electron-updater writes latest.yml on every package; its version line is
// the source of truth for which asset name to link.
export function readLatestReleaseRef(dir: string): DesktopReleaseRef | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, 'latest.yml'), 'utf8');
  } catch {
    return null;
  }
  const version = text.match(/^version:\s*['"]?([^'"\s]+)['"]?\s*$/m)?.[1];
  if (!version) return null;
  return { version, file: `PVMS-Packing-Setup-${version}-x64.exe` };
}

// The native station app, published next to the Electron installer with its own
// manifest (the same one installed stations update from). Null unless the
// manifest names a station installer that is really there.
export function readStationRelease(dir: string): DesktopReleaseRef | null {
  try {
    // Written by Windows PowerShell, which starts the file with a BOM.
    const text = fs.readFileSync(path.join(dir, 'station-latest.json'), 'utf8').replace(/^\uFEFF/, '');
    const manifest = JSON.parse(text);
    const version = typeof manifest?.version === 'string' ? manifest.version : '';
    const file = `${STATION_INSTALLER_PREFIX}${version}.exe`;
    if (!/^\d+\.\d+\.\d+$/.test(version) || manifest.file !== file) return null;
    return fs.statSync(path.join(dir, file)).isFile() ? { version, file } : null;
  } catch {
    return null;
  }
}

export function getDesktopPublicDownloadUrl(dir: string): string | null {
  const bucket = (process.env.FIREBASE_STORAGE_BUCKET || '').trim().replace(/\/+$/, '');
  if (!bucket || /[<>\s]/.test(bucket)) return null;
  const ref = readLatestReleaseRef(dir);
  if (!ref) return null;
  return `https://storage.googleapis.com/${bucket}/desktop-releases/${ref.file}`;
}

// Single-use download tickets: a plain browser navigation carries no login
// token, so the button mints a 60s ticket (login-gated) and navigates with
// it. Tickets are random, expiry-bounded, and consumed on first use.
export const DOWNLOAD_TICKET_TTL_MS = 60_000;
const DOWNLOAD_TICKET_MAX = 1000;

export function issueDownloadTicket(
  store: Map<string, number>,
  nowMs = Date.now(),
  ttlMs = DOWNLOAD_TICKET_TTL_MS
): { ticket: string; expiresIn: number } {
  if (store.size >= DOWNLOAD_TICKET_MAX) {
    for (const [key, exp] of store) {
      if (exp <= nowMs) store.delete(key);
    }
  }
  const ticket = randomUUID();
  store.set(ticket, nowMs + ttlMs);
  return { ticket, expiresIn: Math.floor(ttlMs / 1000) };
}

export function consumeDownloadTicket(store: Map<string, number>, ticket: unknown, nowMs = Date.now()): boolean {
  if (typeof ticket !== 'string' || !ticket) return false;
  const expiresAt = store.get(ticket);
  if (expiresAt === undefined) return false;
  store.delete(ticket);
  return expiresAt > nowMs;
}

// Allowlist for the public auto-update feed (/api/downloads/files/:file):
// only installer artifacts, never dotfiles, never paths. The updater's
// generic provider reads latest.yml from the same directory.
export function isPublishableDownloadFile(name: unknown): boolean {
  if (typeof name !== 'string' || !name) return false;
  if (path.basename(name) !== name) return false;
  if (name.startsWith('.')) return false;
  const lower = name.toLowerCase();
  return lower.endsWith('.exe') || lower === 'latest.yml' || lower === 'station-latest.json' || lower.endsWith('.blockmap');
}
