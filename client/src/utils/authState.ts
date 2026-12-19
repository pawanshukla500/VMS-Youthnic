import type { AssignedStation } from './station';
import { normalizeClientRole, type AppRole, defaultPathForRole, isAdminOnlyPath, isAdminRole, isManagerOrAdminRole, isPackerAllowedPath } from './roles';

// checking: first role lookup for this sign-in is still running.
// ready: role verified by the server on the last lookup.
// stale: the last lookup could not reach the server; the role shown is the
//   one the server verified earlier for this same account.
// error: no verified role (server rejected the account, or it never answered
//   and nothing verified is on hand). The UI shows no role-specific screen.
export type PermissionStatus = 'signed-out' | 'checking' | 'ready' | 'stale' | 'error';

export interface VerifiedProfile {
  uid: string;
  role: AppRole;
  organizationId: string | null;
  station: AssignedStation | null;
  verifiedAt: number;
}

export type MeLookupResult =
  | { kind: 'ok'; role: unknown; organizationId: unknown; station: AssignedStation | null }
  | { kind: 'denied'; status: number }
  | { kind: 'unavailable'; reason: string };

/** Upload continuity is memory-only and reset by the provider on account change. */
export function resolveUploadOrganization(previous: string | null, result: MeLookupResult): string | null {
  if (result.kind === 'denied') return null;
  if (result.kind === 'unavailable') return previous;
  return normalizeClientRole(result.role) && typeof result.organizationId === 'string'
    ? result.organizationId.trim() || null
    : null;
}

export interface PermissionOutcome {
  status: PermissionStatus;
  role: AppRole | null;
  organizationId: string | null;
  station: AssignedStation | null;
  profile: VerifiedProfile | null;
  reason: string | null;
}

export const AUTH_PROFILE_CACHE_KEY = 'pvms:auth-profile:v1';
// A role verified within this window may stand in while the server is
// unreachable. Every API call is still authorized server-side.
export const AUTH_PROFILE_MAX_AGE_MS = 12 * 60 * 60 * 1000;

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function sanitizeStation(value: unknown): AssignedStation | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.code !== 'string' || !raw.code.trim()) return null;
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    code: raw.code.trim(),
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null,
  };
}

export function parseMeStation(value: unknown): AssignedStation | null {
  return sanitizeStation(value);
}

export function readVerifiedProfile(uid: string, now = Date.now(), storage: StorageLike | null = defaultStorage()): VerifiedProfile | null {
  if (!storage || !uid) return null;
  try {
    const raw = storage.getItem(AUTH_PROFILE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<VerifiedProfile>;
    const role = normalizeClientRole(parsed.role);
    const verifiedAt = Number(parsed.verifiedAt);
    if (parsed.uid !== uid || !role || !Number.isFinite(verifiedAt)) return null;
    if (verifiedAt > now + 60_000 || now - verifiedAt > AUTH_PROFILE_MAX_AGE_MS) return null;
    return {
      uid,
      role,
      organizationId: typeof parsed.organizationId === 'string' && parsed.organizationId ? parsed.organizationId : null,
      station: sanitizeStation(parsed.station),
      verifiedAt,
    };
  } catch {
    return null;
  }
}

export function writeVerifiedProfile(profile: VerifiedProfile, storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(AUTH_PROFILE_CACHE_KEY, JSON.stringify(profile));
  } catch {
    // Quota / privacy mode: the role is simply looked up again next time.
  }
}

export function clearVerifiedProfile(storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(AUTH_PROFILE_CACHE_KEY);
  } catch {
    // ignore
  }
}

/**
 * Decide what the UI may show after one /api/me lookup. A server rejection
 * always wins; an unreachable server may keep (never upgrade) the role the
 * server verified earlier for the same account.
 */
export function resolvePermissionOutcome(input: {
  uid: string;
  result: MeLookupResult;
  previous: VerifiedProfile | null;
  cached: VerifiedProfile | null;
  now?: number;
}): PermissionOutcome {
  const now = input.now ?? Date.now();
  const { result, uid } = input;
  if (result.kind === 'ok') {
    const role = normalizeClientRole(result.role);
    if (!role) {
      return { status: 'error', role: null, organizationId: null, station: null, profile: null, reason: 'Your account has no recognised role in this organization.' };
    }
    const organizationId = typeof result.organizationId === 'string' && result.organizationId ? result.organizationId : null;
    const profile: VerifiedProfile = { uid, role, organizationId, station: result.station, verifiedAt: now };
    return { status: 'ready', role, organizationId, station: result.station, profile, reason: null };
  }
  if (result.kind === 'denied') {
    return {
      status: 'error',
      role: null,
      organizationId: null,
      station: null,
      profile: null,
      reason: result.status === 403
        ? 'Your account is not active in this organization. Ask an administrator to check your access.'
        : 'Your sign-in could not be verified. Sign out and sign in again.',
    };
  }
  const fallback = [input.previous, input.cached]
    .filter((p): p is VerifiedProfile => Boolean(p && p.uid === uid && now - p.verifiedAt <= AUTH_PROFILE_MAX_AGE_MS))
    .sort((a, b) => b.verifiedAt - a.verifiedAt)[0];
  if (fallback) {
    return {
      status: 'stale',
      role: fallback.role,
      organizationId: fallback.organizationId,
      station: fallback.station,
      profile: fallback,
      reason: result.reason,
    };
  }
  return { status: 'error', role: null, organizationId: null, station: null, profile: null, reason: result.reason };
}

export type ProtectedRouteDecision =
  | { kind: 'loading' }
  | { kind: 'login' }
  | { kind: 'access-error' }
  | { kind: 'redirect'; to: string }
  | { kind: 'render' };

/** Route guard: nothing role-specific renders until a role is known. */
export function decideProtectedRoute(input: {
  hasUser: boolean;
  status: PermissionStatus;
  role: string | null;
  pathname: string;
}): ProtectedRouteDecision {
  if (input.status === 'checking') return { kind: 'loading' };
  if (!input.hasUser || input.status === 'signed-out') return { kind: 'login' };
  const role = normalizeClientRole(input.role);
  if (!role || input.status === 'error') return { kind: 'access-error' };
  if (!isManagerOrAdminRole(role) && !isPackerAllowedPath(input.pathname)) {
    return { kind: 'redirect', to: defaultPathForRole(role) };
  }
  if (isAdminOnlyPath(input.pathname) && !isAdminRole(role)) {
    return { kind: 'redirect', to: defaultPathForRole(role) };
  }
  return { kind: 'render' };
}

/** Login page: where a signed-in user goes once the role question is settled. */
export function decideLoginRoute(input: { hasUser: boolean; status: PermissionStatus; role: string | null }):
  | { kind: 'form' }
  | { kind: 'loading' }
  | { kind: 'access-error' }
  | { kind: 'redirect'; to: string } {
  if (!input.hasUser) return input.status === 'checking' ? { kind: 'loading' } : { kind: 'form' };
  if (input.status === 'checking') return { kind: 'loading' };
  const role = normalizeClientRole(input.role);
  if (!role || input.status === 'error') return { kind: 'access-error' };
  return { kind: 'redirect', to: defaultPathForRole(role) };
}
