import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authMiddleware, resetRevocationCache } from '../middleware/auth';

const verifyIdToken = vi.fn();
vi.mock('firebase-admin/auth', () => ({ getAuth: () => ({ verifyIdToken }) }));

const member = { rows: [{ user_id: 'u1', organization_id: 'org', role: 'PACKER' }] };

async function call(query: () => Promise<unknown>) {
  const app = Fastify();
  app.addHook('onRequest', (request, reply) => authMiddleware({ query } as never)(request, reply));
  app.get('/me', async () => ({ ok: true }));
  try {
    return await app.inject({ url: '/me', headers: { authorization: 'Bearer token' } });
  } finally {
    await app.close();
  }
}

describe('sign-in check failures', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetRevocationCache();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('asks a caller with a bad token to sign in again', async () => {
    verifyIdToken.mockRejectedValue(Object.assign(new Error('expired'), { code: 'auth/id-token-expired' }));
    expect((await call(async () => member)).statusCode).toBe(401);
  });

  it('asks a caller with a forged token to sign in again', async () => {
    verifyIdToken.mockRejectedValue(Object.assign(new Error('Firebase ID token has invalid signature.'), { code: 'auth/argument-error' }));
    expect((await call(async () => member)).statusCode).toBe(401);
  });

  it('asks the app to retry when the signing keys cannot be fetched', async () => {
    // The shape firebase-admin 14 really throws when Google is unreachable.
    verifyIdToken.mockRejectedValue(Object.assign(
      new Error('Error while making request: getaddrinfo ENOTFOUND www.googleapis.com. Error code: ENOTFOUND'),
      { code: 'auth/argument-error' },
    ));
    expect((await call(async () => member)).statusCode).toBe(503);
  });

  it('asks the app to retry when the database drops during the check', async () => {
    verifyIdToken.mockResolvedValue({ uid: 'firebase-uid' });
    const response = await call(async () => { throw new Error('terminating connection due to administrator command'); });
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.body).not.toContain('administrator');
  });

  it('asks the app to retry when Firebase itself cannot be reached', async () => {
    verifyIdToken.mockRejectedValue(Object.assign(new Error('fetch failed'), { code: 'auth/internal-error' }));
    expect((await call(async () => member)).statusCode).toBe(503);
  });

  it('lets a good token through', async () => {
    verifyIdToken.mockResolvedValue({ uid: 'firebase-uid' });
    expect((await call(async () => member)).statusCode).toBe(200);
  });
});
