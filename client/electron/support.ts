// Small desktop-shell helpers with no Electron import, so they are unit-tested:
// the rotating log file and the "is it safe to restart for an update" rule.
import fs from 'node:fs';
import path from 'node:path';

export const MAX_LOG_BYTES = 5 * 1024 * 1024;
const KEPT_LOGS = 3;

// Logs get copied to support chats: never keep tokens, keys or signed URLs.
export function redact(text: string): string {
  return text
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[token]')
    .replace(/(Bearer\s+)[\w.\-~+/=]+/gi, '$1[token]')
    .replace(/([?&](?:token|key|alt|X-Goog-Signature|Signature|GoogleAccessId|upload_id|t)=)[^&\s"']+/gi, '$1[redacted]')
    .replace(/AIza[\w-]{30,}/g, '[api-key]');
}

export function createFileLogger(dir: string, maxBytes = MAX_LOG_BYTES) {
  const file = path.join(dir, 'pvms.log');
  return {
    file,
    write(level: 'info' | 'warn' | 'error', source: string, message: string) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        if (fs.existsSync(file) && fs.statSync(file).size >= maxBytes) {
          for (let i = KEPT_LOGS - 1; i >= 1; i -= 1) {
            const from = i === 1 ? file : `${file}.${i - 1}`;
            if (fs.existsSync(from)) fs.renameSync(from, `${file}.${i}`);
          }
        }
        const line = redact(message).replace(/\r?\n/g, ' | ').slice(0, 4000);
        fs.appendFileSync(file, `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${source}] ${line}\n`);
      } catch {
        // Logging must never take the app down (full disk, locked file).
      }
    },
  };
}

export const IDLE_SECONDS_BEFORE_UPDATE = 10 * 60;

// A downloaded update installs by itself only when nothing is recording or
// waiting to upload AND nobody is using the window (hidden in the tray, or
// the PC untouched). The app rarely quits, so "install on quit" alone would
// leave packing PCs on old builds for weeks.
export function canInstallUpdateNow(state: {
  updateReady: boolean;
  lastBusyAt: number;
  now: number;
  windowVisible: boolean;
  systemIdleSeconds: number;
}): boolean {
  if (!state.updateReady) return false;
  if (state.now - state.lastBusyAt < 2 * 60_000) return false;
  return !state.windowVisible || state.systemIdleSeconds >= IDLE_SECONDS_BEFORE_UPDATE;
}
