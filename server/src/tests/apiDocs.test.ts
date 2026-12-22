import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { API_ROUTES, registerApiDocsRoutes, staffOpenApi } from '../apiDocs';

const src = join(__dirname, '..');

/** Every route declared in the server, read from the source. */
function declared(): Set<string> {
  const found = new Set<string>();
  const route = /\b(?:server|protectedRoutes|app|admin|scope)\.(get|post|put|patch|delete)(?:<(?:[^()]|\n)*?>)?\(\s*(['`])(\/(?:api|health)[^'`]*)\2/g;
  for (const file of readdirSync(src).filter((name) => name.endsWith('.ts'))) {
    for (const [, method, , path] of readFileSync(join(src, file), 'utf8').matchAll(route)) {
      const paths = path.includes('${action}') ? ['revoke', 'rotate'].map((a) => path.replace('${action}', a)) : [path];
      for (const p of paths) found.add(`${method.toUpperCase()} ${p}`);
    }
  }
  return found;
}

describe('API documentation', () => {
  it('lists exactly the routes the server declares', () => {
    const documented = API_ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(new Set(documented).size).toBe(documented.length);
    const real = declared();
    expect([...real].filter((key) => !documented.includes(key))).toEqual([]);
    expect(documented.filter((key) => !real.has(key))).toEqual([]);
  });

  it('gives every operation a unique id, its auth and its error codes', () => {
    const spec = staffOpenApi();
    const operations = Object.values(spec.paths).flatMap((path) => Object.values(path)) as any[];
    expect(operations).toHaveLength(API_ROUTES.length);
    expect(new Set(operations.map((o) => o.operationId)).size).toBe(operations.length);
    const upload = (spec.paths['/api/videos/upload'] as any).post;
    expect(upload.security).toEqual([{ FirebaseIdToken: [] }]);
    expect(Object.keys(upload.responses)).toEqual(expect.arrayContaining(['200', '401', '409', '429', '503']));
    expect(upload.requestBody.content['application/json'].example.md5).toBeTruthy();
    expect((spec.paths['/api/public/videos/{token}'] as any).get.security).toEqual([]);
  });

  it('shows each role only what it may call', async () => {
    const forRole = async (role: string) => {
      const app = Fastify();
      app.addHook('onRequest', async (req) => { (req as any).user = { role }; });
      registerApiDocsRoutes(app);
      const res = await app.inject({ method: 'GET', url: '/api/openapi.json' });
      await app.close();
      return Object.keys(res.json().paths);
    };
    const packer = await forRole('PACKER');
    const manager = await forRole('manager');
    const admin = await forRole('ADMIN');
    expect(packer).toContain('/api/videos/upload');
    expect(packer).not.toContain('/api/videos');
    expect(manager).toContain('/api/videos');
    expect(manager).not.toContain('/api/admin/clear-data');
    expect(admin).toContain('/api/admin/clear-data');
  });
});
