import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canInstallUpdateNow, createFileLogger, redact } from '../../electron/support';

describe('desktop log', () => {
  it('never writes tokens, keys or signed URL secrets', () => {
    const out = redact(
      'Authorization: Bearer abc.def-ghi eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl https://x.test/o?X-Goog-Signature=deadbeef&token=123 AIza' + 'x'.repeat(35),
    );
    for (const secret of ['abc.def-ghi', 'eyJhbGciOi', 'deadbeef', 'token=123', 'AIzaxxx']) expect(out).not.toContain(secret);
  });

  it('writes one line per entry and rotates, keeping three files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvms-log-'));
    const logger = createFileLogger(dir, 200);
    for (let i = 0; i < 40; i += 1) logger.write('error', 'test', `line ${i}\nsecond`);
    const files = fs.readdirSync(dir).sort();
    expect(files).toEqual(['pvms.log', 'pvms.log.1', 'pvms.log.2']);
    expect(fs.readFileSync(logger.file, 'utf8')).toContain('line 39 | second');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('automatic update install', () => {
  const idle = { updateReady: true, lastBusyAt: 0, now: 10 * 60_000, windowVisible: false, systemIdleSeconds: 0 };

  it('installs when hidden in the tray and nothing is pending', () => {
    expect(canInstallUpdateNow(idle)).toBe(true);
  });
  it('waits while recording or uploading', () => {
    expect(canInstallUpdateNow({ ...idle, lastBusyAt: idle.now - 30_000 })).toBe(false);
  });
  it('does not restart a window someone is using', () => {
    expect(canInstallUpdateNow({ ...idle, windowVisible: true, systemIdleSeconds: 30 })).toBe(false);
    expect(canInstallUpdateNow({ ...idle, windowVisible: true, systemIdleSeconds: 900 })).toBe(true);
  });
  it('does nothing without a downloaded update', () => {
    expect(canInstallUpdateNow({ ...idle, updateReady: false })).toBe(false);
  });
});
