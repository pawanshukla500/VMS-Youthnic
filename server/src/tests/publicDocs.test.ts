import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { describe, expect, it } from 'vitest';
import { API_ROUTES } from '../apiDocs';
import { publicOpenApi, registerPublicDocsRoutes } from '../publicDocs';

const spec = publicOpenApi();
const paths = Object.keys(spec.paths);
const text = JSON.stringify(spec);

describe('public API reference', () => {
  it('is served without a login and limited per address', async () => {
    const app = Fastify();
    await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
    await app.register(async (scope) => registerPublicDocsRoutes(scope));
    const first = await app.inject('/api/public/openapi.json');
    expect(first.statusCode).toBe(200);
    expect(first.json().openapi).toBe('3.0.3');
    expect(first.headers['x-ratelimit-limit']).toBe('60');
    for (let i = 0; i < 59; i += 1) await app.inject('/api/public/openapi.json');
    expect((await app.inject('/api/public/openapi.json')).statusCode).toBe(429);
    await app.close();
  });

  it('describes nothing that needs a manager, an admin or a job secret', () => {
    const restricted = API_ROUTES.filter((r) => ['manager', 'admin', 'job'].includes(r.auth));
    for (const route of restricted) {
      const path = route.path.replace(/:(\w+)/g, '{$1}');
      const item = (spec.paths as Record<string, Record<string, unknown>>)[path];
      expect(item?.[route.method.toLowerCase()], `${route.method} ${route.path}`).toBeUndefined();
    }
    expect(paths.filter((p) => p.startsWith('/api/admin') || p.startsWith('/api/jobs'))).toEqual([]);
    expect(paths).toContain('/api/v1/videos');
    expect(paths).toContain('/api/videos/upload');
  });

  it('gives every operation its authentication, rate limit, response and error codes', () => {
    for (const [path, item] of Object.entries(spec.paths as Record<string, Record<string, any>>)) {
      for (const [method, operation] of Object.entries(item)) {
        const name = `${method} ${path}`;
        expect(Array.isArray(operation.security), name).toBe(true);
        expect(operation['x-rate-limit'], name).toBeTruthy();
        const success = Object.values(operation.responses['200'].content)[0] as { example?: unknown };
        const binary = 'application/octet-stream' in operation.responses['200'].content;
        if (!binary) expect(success.example, name).toBeDefined();
        expect(Object.keys(operation.responses).some((status) => status.startsWith('4') || status.startsWith('5')), name).toBe(true);
      }
    }
  });

  it('holds only made-up values: no key, token, password or address', () => {
    expect(text).not.toMatch(/vms_live_[A-Za-z0-9_-]{20}/);
    expect(text).not.toMatch(/AIza[0-9A-Za-z_-]{20}|eyJ[A-Za-z0-9_-]{20}|-----BEGIN|postgres(ql)?:\/\//);
    expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  });
});

describe('root routes', () => {
  // A route declared straight on the root server is added before the rate-limit
  // plugin loads and would have no limit at all.
  it('are all declared inside the plugin that carries the rate limit', () => {
    const source = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8');
    expect(source.match(/^server\.(get|post|put|patch|delete)\b/m)?.index).toBeGreaterThan(source.search(/^server\.register\(async \(server\) => \{/m));
    expect(source).toMatch(/^\}\); \/\/ end of the root routes/m);
    const after = source.slice(source.search(/^\}\); \/\/ end of the root routes/m));
    expect(after).not.toMatch(/^server\.(get|post|put|patch|delete)\b/m);
  });
});
