import { FastifyRequest, FastifyReply } from 'fastify';
import { getAuth } from 'firebase-admin/auth';
import { Pool } from 'pg';
import { randomBytes } from 'crypto';

// Roles are stored inconsistently across write paths ('ADMIN' vs 'admin',
// 'PACKER' vs 'packer'), so every authorization check must be
// case-insensitive and every write must normalize to uppercase.
export function isAdminRole(role: unknown): boolean {
  return typeof role === 'string' && role.toLowerCase() === 'admin';
}

export function isManagerRole(role: unknown): boolean {
  return typeof role === 'string' && role.toLowerCase() === 'manager';
}

export function isPackerRole(role: unknown): boolean {
  return typeof role === 'string' && role.toLowerCase() === 'packer';
}

export function isAdmin(user: { role?: unknown } | null | undefined): boolean {
  return !!user && isAdminRole((user as any).role);
}

// Packing Manager: everything except user control and system settings.
export function isManagerOrAdmin(user: { role?: unknown } | null | undefined): boolean {
  if (!user) return false;
  const role = (user as any).role;
  return isAdminRole(role) || isManagerRole(role);
}

// Manager delegation boundaries (server-enforced, never trust the UI):
// a manager may only ever create PACKER accounts, and may only reset
// passwords of PACKER accounts. Admins are unrestricted.
export function effectiveCreateRole(
  caller: { role?: unknown } | null | undefined,
  requested: unknown
): 'ADMIN' | 'MANAGER' | 'PACKER' {
  if (isAdmin(caller)) return normalizeRole(requested);
  return 'PACKER';
}

export function canResetPassword(
  caller: { role?: unknown } | null | undefined,
  targetRole: unknown
): boolean {
  if (isAdmin(caller)) return true;
  if (!isManagerRole((caller as any)?.role)) return false;
  // Strict packer check (NOT the normalizeRole default): unknown or missing
  // target roles fail closed.
  return isPackerRole(targetRole);
}

export function canLinkStation(
  caller: { role?: unknown } | null | undefined,
  targetRole: unknown
): boolean {
  if (isAdmin(caller)) return true;
  if (!isManagerRole((caller as any)?.role)) return false;
  return isPackerRole(targetRole);
}

// Storage rules bind packing-videos/{orgId}/** to request.auth.token.orgId.
// Write only when the ID token is missing/stale so /api/me stays cheap.
export async function ensureOrgCustomClaims(
  uid: string,
  organizationId: string,
  role: string,
  tokenOrgId: unknown,
  tokenOrgRole: unknown
): Promise<boolean> {
  const nextRole = normalizeRole(role);
  let updatedInAuth = false;
  try {
    const record = await getAuth().getUser(uid);
    const existing = record.customClaims || {};
    if (existing.orgId !== organizationId || existing.orgRole !== nextRole) {
      await getAuth().setCustomUserClaims(uid, { ...existing, orgId: organizationId, orgRole: nextRole });
      updatedInAuth = true;
    }
  } catch (err) {
    console.warn('Custom claim sync skipped:', err instanceof Error ? err.message : err);
  }
  return updatedInAuth || tokenOrgId !== organizationId || tokenOrgRole !== nextRole;
}

export function normalizeRole(role: unknown): 'ADMIN' | 'MANAGER' | 'PACKER' {
  if (isAdminRole(role)) return 'ADMIN';
  if (isManagerRole(role)) return 'MANAGER';
  return 'PACKER';
}

// Admin-set passwords: explicit value wins (Firebase floor: 6 chars),
// otherwise a random 12-char temp password. Never hardcode one — every
// packing account sharing 'Welcome@123' was a standing breach.
export function resolveUserPassword(provided: unknown): { password: string } | { error: string } {
  if (provided === undefined || provided === null || provided === '') {
    return { password: randomBytes(9).toString('base64url') };
  }
  if (typeof provided !== 'string' || provided.length < 6) {
    return { error: 'Password must be at least 6 characters.' };
  }
  if (provided.length > 256) {
    return { error: 'Password must not exceed 256 characters.' };
  }
  return { password: provided };
}

// A password reset revokes refresh tokens, but an already-issued ID token
// stays valid for up to an hour unless it is checked against the account's
// revocation time. One account lookup per uid per minute keeps that cheap;
// if the lookup itself fails the request proceeds (Firebase outage must not
// lock every station out).
export const REVOCATION_CACHE_MS = 60_000;
const revocationCache = new Map<string, { validAfterMs: number; disabled: boolean; checkedAt: number }>();

export function resetRevocationCache(): void {
  revocationCache.clear();
}

export async function isIdTokenRevoked(
  decoded: { uid: string; auth_time?: number },
  lookup: (uid: string) => Promise<{ tokensValidAfterTime?: string; disabled?: boolean }>,
  now = Date.now(),
): Promise<boolean> {
  let entry = revocationCache.get(decoded.uid);
  if (!entry || now - entry.checkedAt > REVOCATION_CACHE_MS) {
    try {
      const record = await lookup(decoded.uid);
      const validAfterMs = record.tokensValidAfterTime ? Date.parse(record.tokensValidAfterTime) : 0;
      entry = { validAfterMs: Number.isFinite(validAfterMs) ? validAfterMs : 0, disabled: Boolean(record.disabled), checkedAt: now };
      revocationCache.set(decoded.uid, entry);
      if (revocationCache.size > 5000) revocationCache.delete(revocationCache.keys().next().value as string);
    } catch (err: any) {
      // A deleted account is a definite answer, not an outage.
      if (err?.code === 'auth/user-not-found' || err?.errorInfo?.code === 'auth/user-not-found') return true;
      console.warn('Token revocation check skipped:', err instanceof Error ? err.message : err);
      return false;
    }
  }
  if (entry.disabled) return true;
  const authTimeMs = Number(decoded.auth_time) * 1000;
  // tokensValidAfterTime has 1-second precision, like auth_time.
  return Number.isFinite(authTimeMs) && entry.validAfterMs > 0 && authTimeMs < entry.validAfterMs;
}

export const authMiddleware = (pool: Pool) => async (request: FastifyRequest, reply: FastifyReply) => {
  const authHeader = request.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return reply.status(401).send({ error: 'Unauthorized: No token provided' });
  }

  const token = authHeader.split('Bearer ')[1]?.trim();
  if (!token) {
    return reply.status(401).send({ error: 'Unauthorized: Empty token provided' });
  }

  // The Meesho link-up companion app was removed (Oct 2026): its old
  // pairing tokens never sign in.
  if (token.startsWith('vms_comp_')) {
    return reply.status(401).send({ error: 'Unauthorized: the Meesho companion app is no longer supported' });
  }

  // Set once the token itself is accepted: a failure after that is ours, not
  // the caller's.
  let verified = false;
  try {
    const firebaseAuth = getAuth();
    const decodedToken = await firebaseAuth.verifyIdToken(token);
    verified = true;
    const firebaseUid = decodedToken.uid;
    if (typeof (firebaseAuth as any).getUser === 'function'
      && await isIdTokenRevoked(decodedToken, (uid) => firebaseAuth.getUser(uid))) {
      return reply.status(401).send({ error: 'Unauthorized: Session ended, sign in again' });
    }

    // Look up the user in PostgreSQL
    const res = await pool.query(
      `SELECT u.id as user_id, om.organization_id, om.role
       FROM users u
       LEFT JOIN organization_members om ON u.id = om.user_id
       WHERE u.firebase_uid = $1 LIMIT 1`,
      [firebaseUid]
    );

    let user_id;
    let organization_id;
    let role;

    if (res.rows.length === 0 || !res.rows[0].organization_id) {
      // Hostinger / production must never auto-create an ADMIN org just
      // because AUTO_PROVISION_USERS leaked into the compose env.
      if (process.env.AUTO_PROVISION_USERS !== 'true' || process.env.NODE_ENV === 'production') {
        return reply.status(403).send({ error: 'User does not belong to any organization' });
      }

      // Optional development-only first login provisioning.
      try {
        const orgRes = await pool.query(
          `INSERT INTO organizations (id, name, created_at)
           VALUES (gen_random_uuid(), $1, NOW())
           RETURNING id`,
          ['Default Organization']
        );
        const defaultOrgId = orgRes.rows[0]?.id;
        if (!defaultOrgId) {
          throw new Error('Failed to create default organization');
        }

        const userRes = await pool.query(
          `INSERT INTO users (id, firebase_uid, email, name, created_at)
           VALUES (gen_random_uuid(), $1, $2, $3, NOW())
           ON CONFLICT (firebase_uid)
           DO UPDATE SET email = EXCLUDED.email, name = EXCLUDED.name
           RETURNING id`,
          [firebaseUid, decodedToken.email || 'unknown@example.com', decodedToken.name || 'Unknown User']
        );
        const actualUserId = userRes.rows[0]?.id;
        if (!actualUserId) {
          throw new Error('Failed to create user');
        }
        
        await pool.query(
          'INSERT INTO organization_members (organization_id, user_id, role, created_at) VALUES ($1, $2, $3, NOW()) ON CONFLICT (organization_id, user_id) DO NOTHING',
          [defaultOrgId, actualUserId, 'ADMIN']
        );
        
        user_id = actualUserId;
        organization_id = defaultOrgId;
        role = 'ADMIN';
      } catch (provisionErr) {
        console.error('Failed to auto-provision user:', provisionErr);
        return reply.status(403).send({ error: 'User does not belong to any organization' });
      }
    } else {
      user_id = res.rows[0].user_id;
      organization_id = res.rows[0].organization_id;
      role = normalizeRole(res.rows[0].role);
    }

    (request as any).user = {
      uid: firebaseUid,
      user_id,
      organization_id,
      role,
      tokenOrgId: (decodedToken as { orgId?: unknown }).orgId ?? null,
      tokenOrgRole: (decodedToken as { orgRole?: unknown }).orgRole ?? null,
    };

  } catch (error) {
    // 401 means "sign in again" to the apps and pauses their upload queues. A
    // database or Firebase outage must read as "try again" instead.
    const code = String((error as { code?: unknown })?.code ?? '');
    const message = error instanceof Error ? error.message : String(error);
    // The SDK reports unreachable signing keys as a bad argument, told apart
    // only by its message.
    const keysUnreachable = code === 'auth/argument-error' && /^Error (while making request|fetching )/.test(message);
    if (verified || keysUnreachable || code === 'auth/internal-error' || code === 'app/network-error') {
      console.error('Sign-in check could not run:', message);
      reply.header('Retry-After', '5');
      return reply.status(503).send({ error: 'Service temporarily unavailable, please retry' });
    }
    console.error('Auth verification failed:', message);
    return reply.status(401).send({ error: 'Unauthorized: Invalid token' });
  }
};
