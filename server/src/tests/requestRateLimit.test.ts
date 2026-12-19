import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { describe, expect, it } from 'vitest';
import { verifiedRequestRateKey } from '../requestRateLimit';

describe('warehouse member rate-limit isolation', () => {
  it('uses verified identity only, with IP fallback for anonymous requests', () => {
    expect(verifiedRequestRateKey({ ip: '192.0.2.1', headers: { authorization: 'Bearer unverified' } } as never)).toBe('ip:192.0.2.1');
    expect(verifiedRequestRateKey({ ip: '192.0.2.1', user: { user_id: 'a', organization_id: 'org' } } as never)).toBe('member:org:a');
  });

  it('lets ten members behind one NAT continue when one member hits its limit', async () => {
    const app = Fastify();
    await app.register(rateLimit, { max: 3, timeWindow: '1 minute', keyGenerator: verifiedRequestRateKey });
    await app.register(async (protectedRoutes) => {
      // Match production hook ordering, with a synthetic verified identity.
      protectedRoutes.addHook('onRequest', async (request, reply) => {
        const member = request.headers['x-test-member'];
        if (typeof member !== 'string') return reply.code(401).send();
        (request as any).user = { user_id: member, organization_id: 'org' };
      });
      protectedRoutes.post('/queue', async () => ({ ok: true }));
    });
    app.get('/public', async () => ({ ok: true }));
    try {
      for (let call = 0; call < 3; call++) {
        expect((await app.inject({ method: 'POST', url: '/queue', headers: { 'x-test-member': 'busy' } })).statusCode).toBe(200);
      }
      expect((await app.inject({ method: 'POST', url: '/queue', headers: { 'x-test-member': 'busy' } })).statusCode).toBe(429);
      const others = await Promise.all(Array.from({ length: 10 }, (_, index) =>
        app.inject({ method: 'POST', url: '/queue', headers: { 'x-test-member': `packer-${index}` } })));
      expect(others.map((response) => response.statusCode)).toEqual(Array(10).fill(200));
      for (let call = 0; call < 3; call++) expect((await app.inject({ url: '/public' })).statusCode).toBe(200);
      expect((await app.inject({ url: '/public' })).statusCode).toBe(429);
    } finally {
      await app.close();
    }
  });
});
