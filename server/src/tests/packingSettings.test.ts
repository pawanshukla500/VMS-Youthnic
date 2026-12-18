import Fastify, { FastifyInstance } from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_RECORDING_SECONDS_PER_ITEM,
  ensurePackingSettingsTable,
  loadPackingSettings,
  parseSecondsPerItem,
  registerPackingSettingsRoutes,
} from '../packingSettings';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ADMIN_ID = '33333333-3333-4333-8333-333333333333';
const PACKER_ID = '44444444-4444-4444-8444-444444444444';

describe('packing settings against isolated PostgreSQL', () => {
  let db: PGlite;
  let app: FastifyInstance;
  const pool = {
    query: async (text: string, values: unknown[] = []) => {
      const res = await db.query(text, values as any[]);
      return { rows: res.rows as any[], rowCount: res.affectedRows ?? res.rows.length };
    },
  };

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE TABLE organizations (id UUID PRIMARY KEY);
      CREATE TABLE users (id UUID PRIMARY KEY);
      CREATE TABLE audit_logs (id UUID PRIMARY KEY, organization_id UUID, user_id UUID, action TEXT, resource TEXT, metadata JSONB, created_at TIMESTAMPTZ);
      INSERT INTO organizations VALUES ('${ORG}'), ('${OTHER}');
      INSERT INTO users VALUES ('${ADMIN_ID}'), ('${PACKER_ID}');
    `);
    await ensurePackingSettingsTable(pool);
    await ensurePackingSettingsTable(pool);
    app = Fastify();
    app.addHook('preHandler', async (req) => {
      const who = req.headers['x-test-user'];
      (req as any).user = who === 'admin'
        ? { user_id: ADMIN_ID, organization_id: ORG, role: 'admin' }
        : who === 'other-admin'
          ? { user_id: ADMIN_ID, organization_id: OTHER, role: 'ADMIN' }
          : { user_id: PACKER_ID, organization_id: ORG, role: who === 'manager' ? 'MANAGER' : 'PACKER' };
    });
    registerPackingSettingsRoutes(app, () => pool);
    await app.ready();
  }, 60000);

  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('defaults to 30 seconds per item when nothing is saved', async () => {
    expect(await loadPackingSettings(pool, ORG)).toEqual({ recordingSecondsPerItem: DEFAULT_RECORDING_SECONDS_PER_ITEM, updatedAt: null });
    const res = await app.inject({ method: 'GET', url: '/api/packing-settings', headers: { 'x-test-user': 'packer' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().recordingSecondsPerItem).toBe(30);
  });

  it('lets only admins change the limit', async () => {
    for (const who of ['packer', 'manager']) {
      const res = await app.inject({ method: 'PUT', url: '/api/admin/packing-settings', headers: { 'x-test-user': who }, payload: { recordingSecondsPerItem: 45 } });
      expect(res.statusCode).toBe(403);
    }
    const ok = await app.inject({ method: 'PUT', url: '/api/admin/packing-settings', headers: { 'x-test-user': 'admin' }, payload: { recordingSecondsPerItem: 45 } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().recordingSecondsPerItem).toBe(45);
    const audit = await db.query(`SELECT action, metadata FROM audit_logs WHERE organization_id = $1`, [ORG]);
    expect(audit.rows).toEqual([{ action: 'PACKING_SETTINGS_UPDATE', metadata: { recordingSecondsPerItem: 45 } }]);
  });

  it('keeps organizations separate', async () => {
    const other = await app.inject({ method: 'PUT', url: '/api/admin/packing-settings', headers: { 'x-test-user': 'other-admin' }, payload: { recordingSecondsPerItem: 20 } });
    expect(other.statusCode).toBe(200);
    expect((await loadPackingSettings(pool, ORG)).recordingSecondsPerItem).toBe(45);
    expect((await loadPackingSettings(pool, OTHER)).recordingSecondsPerItem).toBe(20);
  });

  it('rejects out-of-range, fractional and extra fields', async () => {
    for (const payload of [{ recordingSecondsPerItem: 4 }, { recordingSecondsPerItem: 601 }, { recordingSecondsPerItem: 30.5 }, { recordingSecondsPerItem: '30' }, { recordingSecondsPerItem: 30, organizationId: OTHER }]) {
      const res = await app.inject({ method: 'PUT', url: '/api/admin/packing-settings', headers: { 'x-test-user': 'admin' }, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await loadPackingSettings(pool, ORG)).recordingSecondsPerItem).toBe(45);
  });

  it('enforces the range in the database too', async () => {
    await expect(db.query(`UPDATE packing_settings SET recording_seconds_per_item = 1 WHERE organization_id = $1`, [ORG])).rejects.toThrow();
  });

  it('parses only whole seconds in range', () => {
    expect(parseSecondsPerItem(30)).toBe(30);
    expect(parseSecondsPerItem(5)).toBe(5);
    expect(parseSecondsPerItem(600)).toBe(600);
    expect(parseSecondsPerItem(4)).toBeNull();
    expect(parseSecondsPerItem(30.5)).toBeNull();
    expect(parseSecondsPerItem('30')).toBeNull();
  });
});
