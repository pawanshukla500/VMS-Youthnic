// Packing evidence attached to one recording: still photos and item-wise
// verification events (which line was ticked, when, and at what point of the
// video). The station queues both locally and sends them after the video's
// metadata exists, so every route here requires a saved recording.
//
// Photos go through this API (Firebase Admin), so Storage rules stay closed
// to browsers. A database trigger queues every deleted photo's file into
// pending_storage_deletions, which covers all delete paths (manual delete,
// retention, re-pack and oversized clean-up, wipe) without touching them.

import type { FastifyInstance } from 'fastify';
import { isManagerOrAdmin } from './middleware/auth';

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGES_PER_RECORDING = 12;
export const MAX_ITEM_EVENTS_PER_REQUEST = 100;
const IMAGE_URL_TTL_MS = 10 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PACKING_EVIDENCE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS packing_images (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    recording_session_id UUID NOT NULL REFERENCES recording_sessions(id) ON DELETE CASCADE,
    storage_path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    captured_at TIMESTAMPTZ NOT NULL,
    offset_ms INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_packing_images_session ON packing_images (recording_session_id);

  CREATE TABLE IF NOT EXISTS packing_item_events (
    id UUID PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    recording_session_id UUID NOT NULL REFERENCES recording_sessions(id) ON DELETE CASCADE,
    line_index SMALLINT NOT NULL,
    sku TEXT NOT NULL,
    title TEXT,
    quantity INTEGER NOT NULL,
    verified BOOLEAN NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL,
    offset_ms INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_packing_item_events_session ON packing_item_events (recording_session_id, occurred_at);

  CREATE OR REPLACE FUNCTION queue_packing_image_delete() RETURNS trigger LANGUAGE plpgsql AS $fn$
  BEGIN
    INSERT INTO pending_storage_deletions (storage_path, last_error)
    VALUES (OLD.storage_path, 'packing photo deleted with its recording');
    RETURN OLD;
  END $fn$;
  DROP TRIGGER IF EXISTS trg_packing_images_delete ON packing_images;
  CREATE TRIGGER trg_packing_images_delete AFTER DELETE ON packing_images
    FOR EACH ROW EXECUTE FUNCTION queue_packing_image_delete();

  -- Photos live exactly as long as the video they belong to.
  CREATE OR REPLACE FUNCTION drop_packing_images_with_video() RETURNS trigger LANGUAGE plpgsql AS $fn$
  BEGIN
    DELETE FROM packing_images WHERE recording_session_id = OLD.recording_session_id;
    RETURN OLD;
  END $fn$;
  DROP TRIGGER IF EXISTS trg_video_assets_drop_images ON video_assets;
  CREATE TRIGGER trg_video_assets_drop_images AFTER DELETE ON video_assets
    FOR EACH ROW EXECUTE FUNCTION drop_packing_images_with_video();
`;

export interface ItemEvent {
  id: string;
  lineIndex: number;
  sku: string;
  title: string | null;
  quantity: number;
  verified: boolean;
  atMs: number;
  offsetMs: number | null;
}

function validTime(value: unknown): number | null {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 && ms < 4102444800000 ? Math.round(ms) : null;
}

function validOffset(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const ms = Number(value);
  return Number.isFinite(ms) && ms >= 0 && ms <= 86_400_000 ? Math.round(ms) : null;
}

const cleanText = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.replace(/\u0000/g, '').trim().slice(0, max) : '';

/** Untrusted input: invalid events are rejected as a whole request (null). */
export function parseItemEvents(body: unknown): ItemEvent[] | null {
  const events = (body as { events?: unknown } | null)?.events;
  if (!Array.isArray(events) || events.length === 0 || events.length > MAX_ITEM_EVENTS_PER_REQUEST) return null;
  const parsed: ItemEvent[] = [];
  for (const raw of events) {
    const e = (raw || {}) as Record<string, unknown>;
    const lineIndex = Number(e.lineIndex);
    const quantity = Number(e.quantity);
    const sku = cleanText(e.sku, 128);
    const atMs = validTime(e.at);
    if (typeof e.id !== 'string' || !UUID.test(e.id) || !sku || atMs === null || typeof e.verified !== 'boolean') return null;
    if (!Number.isInteger(lineIndex) || lineIndex < 0 || lineIndex > 999) return null;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10_000) return null;
    parsed.push({
      id: e.id, lineIndex, sku, title: cleanText(e.title, 300) || null, quantity,
      verified: e.verified, atMs, offsetMs: validOffset(e.offsetMs),
    });
  }
  return parsed;
}

export function isJpeg(data: Buffer): boolean {
  return data.length > 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
}

export interface EvidencePool {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export interface EvidenceBucket {
  file(path: string): {
    save(data: Buffer, options: { resumable: boolean; contentType: string }): Promise<unknown>;
    getSignedUrl(options: { action: 'read'; expires: number }): Promise<[string] | string[]>;
  };
}

interface EvidenceUser { organization_id: string; user_id: string; role?: string }

export function registerPackingEvidenceRoutes(
  app: FastifyInstance,
  getPool: () => EvidencePool,
  getBucket: () => EvidenceBucket,
): void {
  // The recording must be saved, in the caller's organization, and packed by
  // the caller (managers may read and add for any packer).
  async function ownedRecording(user: EvidenceUser, id: string) {
    const res = await getPool().query(
      `SELECT r.id, r.operator_user_id, r.started_at, r.ended_at, r.duration_ms
       FROM recording_sessions r
       WHERE r.id = $1 AND r.organization_id = $2
         AND EXISTS (SELECT 1 FROM video_assets v WHERE v.recording_session_id = r.id)`,
      [id, user.organization_id],
    );
    const row = res.rows[0];
    if (!row || (row.operator_user_id !== user.user_id && !isManagerOrAdmin(user as any))) return null;
    return row;
  }

  // `code` lets the station tell "not uploaded yet / deleted" apart from a
  // server that does not have this route at all.
  const notFound = { error: 'Recording not found', code: 'recording_not_found' };

  app.post<{ Params: { id: string } }>('/api/recordings/:id/item-events', async (req, reply) => {
    const user = (req as any).user as EvidenceUser;
    const { id } = req.params;
    if (!UUID.test(id)) return reply.status(400).send({ error: 'Invalid recording id' });
    const events = parseItemEvents(req.body);
    if (!events) return reply.status(400).send({ error: 'Invalid item events' });
    if (!(await ownedRecording(user, id))) return reply.status(404).send(notFound);
    for (const event of events) {
      await getPool().query(
        `INSERT INTO packing_item_events
           (id, organization_id, recording_session_id, line_index, sku, title, quantity, verified, occurred_at, offset_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, to_timestamp($9::double precision / 1000.0), $10)
         ON CONFLICT (id) DO NOTHING`,
        [event.id, user.organization_id, id, event.lineIndex, event.sku, event.title, event.quantity, event.verified, event.atMs, event.offsetMs],
      );
    }
    req.log.info({ recordingId: id, events: events.length }, 'packing item events saved');
    return { success: true, saved: events.length };
  });

  app.post<{ Params: { id: string }; Querystring: { imageId?: string; capturedAt?: string; offsetMs?: string } }>(
    '/api/recordings/:id/images',
    async (req, reply) => {
      const user = (req as any).user as EvidenceUser;
      const { id } = req.params;
      const imageId = req.query.imageId || '';
      const capturedAt = validTime(req.query.capturedAt);
      if (!UUID.test(id) || !UUID.test(imageId) || capturedAt === null) {
        return reply.status(400).send({ error: 'Invalid recording id, image id or capture time' });
      }
      if (!(await ownedRecording(user, id))) return reply.status(404).send(notFound);

      const existing = await getPool().query(
        `SELECT recording_session_id, organization_id FROM packing_images WHERE id = $1`,
        [imageId],
      );
      if (existing.rows[0]) {
        const same = existing.rows[0].recording_session_id === id && existing.rows[0].organization_id === user.organization_id;
        return same ? { success: true, duplicate: true } : reply.status(409).send({ error: 'Image id already used' });
      }
      const count = await getPool().query(
        `SELECT COUNT(*)::int AS total FROM packing_images WHERE recording_session_id = $1`,
        [id],
      );
      if (Number(count.rows[0]?.total) >= MAX_IMAGES_PER_RECORDING) {
        return reply.status(409).send({ error: `A recording can hold ${MAX_IMAGES_PER_RECORDING} photos` });
      }

      const upload = await (req as any).file({ limits: { fileSize: MAX_IMAGE_BYTES, files: 1 } });
      if (!upload) return reply.status(400).send({ error: 'Missing image file' });
      const data: Buffer = await upload.toBuffer(); // rejects with 413 past the limit
      if (!isJpeg(data)) return reply.status(415).send({ error: 'Only JPEG photos are accepted' });

      const storagePath = `packing-images/${user.organization_id}/${id}/${imageId}.jpg`;
      await getBucket().file(storagePath).save(data, { resumable: false, contentType: 'image/jpeg' });
      try {
        await getPool().query(
          `INSERT INTO packing_images (id, organization_id, recording_session_id, storage_path, size_bytes, captured_at, offset_ms)
           VALUES ($1, $2, $3, $4, $5, to_timestamp($6::double precision / 1000.0), $7)
           ON CONFLICT (id) DO NOTHING`,
          [imageId, user.organization_id, id, storagePath, data.length, capturedAt, validOffset(req.query.offsetMs)],
        );
      } catch (err) {
        // The recording vanished between the check and the insert: never leave
        // an untracked file behind.
        await getPool().query(
          `INSERT INTO pending_storage_deletions (storage_path, last_error) VALUES ($1, $2)`,
          [storagePath, 'packing photo insert failed'],
        );
        throw err;
      }
      req.log.info({ recordingId: id, imageId, bytes: data.length }, 'packing photo saved');
      return { success: true };
    },
  );

  app.get<{ Params: { id: string } }>('/api/recordings/:id/evidence', async (req, reply) => {
    const user = (req as any).user as EvidenceUser;
    const { id } = req.params;
    if (!isManagerOrAdmin(user as any)) return reply.status(403).send({ error: 'Manager access required' });
    if (!UUID.test(id)) return reply.status(400).send({ error: 'Invalid recording id' });
    const recording = await ownedRecording(user, id);
    if (!recording) return reply.status(404).send(notFound);
    const [events, images] = await Promise.all([
      getPool().query(
        `SELECT line_index, sku, title, quantity, verified, occurred_at, offset_ms
         FROM packing_item_events WHERE recording_session_id = $1 AND organization_id = $2
         ORDER BY occurred_at ASC LIMIT 500`,
        [id, user.organization_id],
      ),
      getPool().query(
        `SELECT id, storage_path, captured_at, offset_ms
         FROM packing_images WHERE recording_session_id = $1 AND organization_id = $2
         ORDER BY captured_at ASC`,
        [id, user.organization_id],
      ),
    ]);
    const expires = Date.now() + IMAGE_URL_TTL_MS;
    return {
      startedAt: recording.started_at,
      endedAt: recording.ended_at,
      durationMs: recording.duration_ms === null ? null : Number(recording.duration_ms),
      itemEvents: events.rows.map((row) => ({
        lineIndex: row.line_index, sku: row.sku, title: row.title, quantity: row.quantity,
        verified: row.verified, at: row.occurred_at, offsetMs: row.offset_ms,
      })),
      images: await Promise.all(images.rows.map(async (row) => ({
        id: row.id,
        capturedAt: row.captured_at,
        offsetMs: row.offset_ms,
        url: (await getBucket().file(row.storage_path).getSignedUrl({ action: 'read', expires }))[0],
      }))),
    };
  });
}
