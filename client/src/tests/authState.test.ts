import { describe, expect, it } from 'vitest';
import {
  AUTH_PROFILE_CACHE_KEY,
  AUTH_PROFILE_MAX_AGE_MS,
  decideLoginRoute,
  decideProtectedRoute,
  readVerifiedProfile,
  resolvePermissionOutcome,
  resolveUploadOrganization,
  writeVerifiedProfile,
  type VerifiedProfile,
} from '../utils/authState';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

const profile: VerifiedProfile = {
  uid: 'user-admin',
  role: 'ADMIN',
  organizationId: 'org-1',
  station: null,
  verifiedAt: 10_000,
};

describe('permission resolution and route isolation', () => {
  it('keeps only already-verified upload scope through transient errors, never through denial', () => {
    const unavailable = { kind: 'unavailable' as const, reason: 'HTTP 429' };
    expect(resolveUploadOrganization(null, unavailable)).toBeNull();
    expect(resolveUploadOrganization('org-1', unavailable)).toBe('org-1');
    expect(resolveUploadOrganization('org-1', { kind: 'denied', status: 403 })).toBeNull();
    expect(resolveUploadOrganization('org-1', { kind: 'ok', role: null, organizationId: 'org-2', station: null })).toBeNull();
    // Upload continuity must not unlock an expired UI permission profile.
    expect(decideProtectedRoute({ hasUser: true, status: 'error', role: null, pathname: '/packing' }).kind).toBe('access-error');
  });
  it('never renders a role route while the server role is still being checked', () => {
    expect(decideProtectedRoute({ hasUser: true, status: 'checking', role: 'PACKER', pathname: '/packing' }))
      .toEqual({ kind: 'loading' });
    expect(decideLoginRoute({ hasUser: true, status: 'checking', role: 'ADMIN' }))
      .toEqual({ kind: 'loading' });
  });

  it('lands admins on the dashboard and routes packers only to packing', () => {
    expect(decideLoginRoute({ hasUser: true, status: 'ready', role: 'ADMIN' }))
      .toEqual({ kind: 'redirect', to: '/' });
    expect(decideProtectedRoute({ hasUser: true, status: 'ready', role: 'PACKER', pathname: '/' }))
      .toEqual({ kind: 'redirect', to: '/packing' });
    expect(decideProtectedRoute({ hasUser: true, status: 'ready', role: 'PACKER', pathname: '/upload-queue' }))
      .toEqual({ kind: 'render' });
  });

  it('uses only a fresh same-user verified profile when the server is unavailable', () => {
    const outcome = resolvePermissionOutcome({
      uid: profile.uid,
      result: { kind: 'unavailable', reason: 'offline' },
      previous: null,
      cached: profile,
      now: profile.verifiedAt + 1000,
    });
    expect(outcome).toMatchObject({ status: 'stale', role: 'ADMIN', profile });
    expect(resolvePermissionOutcome({
      uid: 'different-user',
      result: { kind: 'unavailable', reason: 'offline' },
      previous: null,
      cached: profile,
      now: profile.verifiedAt + 1000,
    })).toMatchObject({ status: 'error', role: null, profile: null });
  });

  it('server denial overrides a previously cached admin role', () => {
    expect(resolvePermissionOutcome({
      uid: profile.uid,
      result: { kind: 'denied', status: 403 },
      previous: profile,
      cached: profile,
      now: profile.verifiedAt + 1000,
    })).toMatchObject({ status: 'error', role: null, profile: null });
  });

  it('expires cached profiles and persists cache per Firebase UID', () => {
    const storage = memoryStorage();
    writeVerifiedProfile(profile, storage);
    expect(storage.getItem(AUTH_PROFILE_CACHE_KEY)).not.toBeNull();
    expect(readVerifiedProfile(profile.uid, profile.verifiedAt + 1, storage)).toMatchObject({ uid: profile.uid, role: 'ADMIN' });
    expect(readVerifiedProfile('other-user', profile.verifiedAt + 1, storage)).toBeNull();
    expect(readVerifiedProfile(profile.uid, profile.verifiedAt + AUTH_PROFILE_MAX_AGE_MS + 1, storage)).toBeNull();
  });
});
