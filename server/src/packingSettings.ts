import { FastifyInstance } from 'fastify';
import { isAdmin } from './middleware/auth';

// Recording allowance per physical item in a parcel (seconds). The packing
// page multiplies it by the parcel's total item count; a parcel whose count
// is unknown is treated as one item.
export const DEFAULT_RECORDING_SECONDS_PER_ITEM = 30;
export const MIN_RECORDING_SECONDS_PER_ITEM = 5;
export const MAX_RECORDING_SECONDS_PER_ITEM = 600;

type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export function parseSecondsPerItem(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < MIN_RECORDING_SECONDS_PER_ITEM || value > MAX_RECORDING_SECONDS_PER_ITEM) return null;
  return value;
}

export async function ensurePackingSettingsTable(db: Queryable): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS packing_settings (
      organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
      recording_seconds_per_item INTEGER NOT NULL DEFAULT ${DEFAULT_RECORDING_SECONDS_PER_ITEM}
        CHECK (recording_seconds_per_item BETWEEN ${MIN_RECORDING_SECONDS_PER_ITEM} AND ${MAX_RECORDING_SECONDS_PER_ITEM}),
      updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

export async function loadPackingSettings(db: Queryable, organizationId: string): Promise<{ recordingSecondsPerItem: number; updatedAt: string | null }> {
  const res = await db.query(
    `SELECT recording_seconds_per_item, updated_at FROM packing_settings WHERE organization_id = $1`,
    [organizationId],
  );
  const row = res.rows[0];
  return {
    recordingSecondsPerItem: parseSecondsPerItem(Number(row?.recording_seconds_per_item)) ?? DEFAULT_RECORDING_SECONDS_PER_ITEM,
    updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

export function registerPackingSettingsRoutes(scope: FastifyInstance, db: () => Queryable): void {
  // Any signed-in member may read the limit (the packing page applies it).
  scope.get('/api/packing-settings', async (req, reply) => {
    const user = (req as any).user;
    try {
      return await loadPackingSettings(db(), user.organization_id);
    } catch (err) {
      req.log.error({ err }, 'Failed to load packing settings');
      return reply.status(500).send({ error: 'Failed to load packing settings' });
    }
  });

  scope.put('/api/admin/packing-settings', async (req, reply) => {
    const user = (req as any).user;
    if (!isAdmin(user)) return reply.status(403).send({ error: 'Admin access required' });
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.status(400).send({ error: 'Expected a JSON object with recordingSecondsPerItem' });
    }
    const fields = Object.keys(body as Record<string, unknown>);
    if (fields.length !== 1 || fields[0] !== 'recordingSecondsPerItem') {
      return reply.status(400).send({ error: 'Unexpected packing setting field' });
    }
    const seconds = parseSecondsPerItem((body as any).recordingSecondsPerItem);
    if (seconds === null) {
      return reply.status(400).send({ error: `recordingSecondsPerItem must be a whole number from ${MIN_RECORDING_SECONDS_PER_ITEM} to ${MAX_RECORDING_SECONDS_PER_ITEM}` });
    }
    try {
      const conn = db();
      await conn.query(
        `INSERT INTO packing_settings (organization_id, recording_seconds_per_item, updated_by, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (organization_id) DO UPDATE SET
           recording_seconds_per_item = EXCLUDED.recording_seconds_per_item,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()`,
        [user.organization_id, seconds, user.user_id],
      );
      await conn.query(
        `INSERT INTO audit_logs (id, organization_id, user_id, action, resource, metadata, created_at)
         VALUES (gen_random_uuid(), $1, $2, 'PACKING_SETTINGS_UPDATE', 'packing_settings', $3::jsonb, NOW())`,
        [user.organization_id, user.user_id, JSON.stringify({ recordingSecondsPerItem: seconds })],
      ).catch((err) => req.log.warn({ err }, 'Packing settings audit log skipped'));
      return await loadPackingSettings(conn, user.organization_id);
    } catch (err) {
      req.log.error({ err }, 'Failed to save packing settings');
      return reply.status(500).send({ error: 'Failed to save packing settings' });
    }
  });
}
