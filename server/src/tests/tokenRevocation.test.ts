import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isIdTokenRevoked, resetRevocationCache, REVOCATION_CACHE_MS } from '../middleware/auth';

describe('ID token revocation check', () => {
  beforeEach(() => resetRevocationCache());
  const now = Date.parse('2026-10-10T10:00:00Z');
  const authTime = Math.floor(Date.parse('2026-10-10T09:30:00Z') / 1000);

  it('accepts a token issued after the last revocation', async () => {
    const lookup = vi.fn(async () => ({ tokensValidAfterTime: new Date('2026-10-10T09:00:00Z').toUTCString() }));
    await expect(isIdTokenRevoked({ uid: 'u1', auth_time: authTime }, lookup, now)).resolves.toBe(false);
  });

  it('rejects a token issued before a password reset revoked sessions', async () => {
    const lookup = vi.fn(async () => ({ tokensValidAfterTime: new Date('2026-10-10T09:45:00Z').toUTCString() }));
    await expect(isIdTokenRevoked({ uid: 'u1', auth_time: authTime }, lookup, now)).resolves.toBe(true);
  });

  it('rejects disabled accounts', async () => {
    await expect(isIdTokenRevoked({ uid: 'u2', auth_time: authTime }, async () => ({ disabled: true }), now)).resolves.toBe(true);
  });

  it('caches the account lookup per uid for a minute', async () => {
    const lookup = vi.fn(async () => ({}));
    await isIdTokenRevoked({ uid: 'u3', auth_time: authTime }, lookup, now);
    await isIdTokenRevoked({ uid: 'u3', auth_time: authTime }, lookup, now + 1000);
    expect(lookup).toHaveBeenCalledTimes(1);
    await isIdTokenRevoked({ uid: 'u3', auth_time: authTime }, lookup, now + REVOCATION_CACHE_MS + 1);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('rejects tokens of deleted accounts', async () => {
    const lookup = async () => { throw Object.assign(new Error('no user'), { code: 'auth/user-not-found' }); };
    await expect(isIdTokenRevoked({ uid: 'u5', auth_time: authTime }, lookup, now)).resolves.toBe(true);
  });

  it('lets the request through when the lookup itself fails', async () => {
    await expect(isIdTokenRevoked({ uid: 'u4', auth_time: authTime }, async () => { throw new Error('down'); }, now)).resolves.toBe(false);
  });
});
