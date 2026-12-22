// Live packing-station monitoring. Stations push a small status report every
// 15 seconds (at once on a change); admins receive it over server-sent events,
// so nothing is polled. A low-resolution preview is relayed only while an admin
// is watching and is never stored.
//
// The live connections are held in memory: the API runs as ONE instance. The
// last report of every device and its log are in PostgreSQL.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isManagerOrAdmin } from './middleware/auth';

export const STATION_MONITOR_SCHEMA = `
  CREATE TABLE IF NOT EXISTS station_devices (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    device_id UUID NOT NULL,
    operator_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    operator_email TEXT,
    status JSONB NOT NULL DEFAULT '{}'::jsonb,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    closed_at TIMESTAMPTZ,
    PRIMARY KEY (organization_id, device_id)
  );
  CREATE TABLE IF NOT EXISTS station_events (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    device_id UUID NOT NULL,
    level VARCHAR(8) NOT NULL,
    message TEXT NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS station_events_device_idx ON station_events (organization_id, device_id, id DESC);
`;

/** A device is online while its last report is younger than this. */
export const ONLINE_WINDOW_MS = 45_000;
export const MAX_PREVIEW_BYTES = 150 * 1024;
export const EVENT_RETENTION_DAYS = 14;
export const DEVICE_RETENTION_DAYS = 30;
const MAX_VIEWERS_PER_DEVICE = 10;
/** One account may report for this many PCs at once: random ids must not pile up. */
export const MAX_DEVICES_PER_USER = 20;
/** Silent, unconnected devices leave memory after this (their row stays in the database). */
export const STALE_ENTRY_MS = 10 * 60 * 1000;
const RECHECK_MS = 60_000;
const MAX_ADMIN_STREAMS_PER_ORG = 30;
const STREAM_LIFETIME_MS = 50 * 60 * 1000; // under the ID token's hour
const PREVIEW_LIFETIME_MS = 10 * 60 * 1000;
const KEEPALIVE_MS = 20_000;

export interface MonitorPool {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export interface Sink {
  send(message: unknown): void;
  close(): void;
}

interface Live {
  userId: string;
  lastSeen: number;
  closed: boolean;
  announcedOnline: boolean;
  stream: Sink | null;
  viewers: Set<Sink>;
}

/** Who is connected right now. Pure bookkeeping, no HTTP. */
export class StationRegistry {
  private devices = new Map<string, Live>();
  private admins = new Map<string, Set<Sink>>();

  constructor(private now: () => number = Date.now) {}

  private key(organizationId: string, deviceId: string): string {
    return `${organizationId}:${deviceId.toLowerCase()}`;
  }

  private entry(organizationId: string, deviceId: string, userId: string): Live {
    const key = this.key(organizationId, deviceId);
    let live = this.devices.get(key);
    if (!live) {
      live = { userId, lastSeen: 0, closed: false, announcedOnline: false, stream: null, viewers: new Set() };
      this.devices.set(key, live);
    }
    return live;
  }

  /** A status report arrived: the device now belongs to whoever sent it. */
  heartbeat(organizationId: string, deviceId: string, userId: string, closing = false): { preview: boolean } {
    const live = this.entry(organizationId, deviceId, userId);
    if (live.userId !== userId) {
      // Another account signed in on this PC: the old command stream is stale.
      live.stream?.close();
      live.stream = null;
      live.userId = userId;
    }
    live.lastSeen = this.now();
    live.closed = closing;
    live.announcedOnline = !closing;
    return { preview: live.viewers.size > 0 };
  }

  isOnline(organizationId: string, deviceId: string): boolean {
    const live = this.devices.get(this.key(organizationId, deviceId));
    return !!live && !live.closed && this.now() - live.lastSeen < ONLINE_WINDOW_MS;
  }

  /** False when this account would add one device too many. */
  admits(organizationId: string, deviceId: string, userId: string): boolean {
    if (this.devices.has(this.key(organizationId, deviceId))) return true;
    let mine = 0;
    for (const live of this.devices.values()) if (live.userId === userId) mine += 1;
    return mine < MAX_DEVICES_PER_USER;
  }

  canView(organizationId: string, deviceId: string): boolean {
    const live = this.devices.get(this.key(organizationId, deviceId));
    return !!live && live.viewers.size < MAX_VIEWERS_PER_DEVICE;
  }

  owns(organizationId: string, deviceId: string, userId: string): boolean {
    const live = this.devices.get(this.key(organizationId, deviceId));
    return !live || live.userId === userId;
  }

  attachStream(organizationId: string, deviceId: string, userId: string, sink: Sink): () => void {
    const live = this.entry(organizationId, deviceId, userId);
    live.stream?.close();
    live.stream = sink;
    if (live.viewers.size > 0) sink.send({ type: 'preview', on: true });
    return () => {
      if (live.stream === sink) live.stream = null;
    };
  }

  /** Returns null when too many admins already watch this device. */
  addViewer(organizationId: string, deviceId: string, sink: Sink): (() => void) | null {
    const live = this.devices.get(this.key(organizationId, deviceId));
    if (!live || live.viewers.size >= MAX_VIEWERS_PER_DEVICE) return null;
    live.viewers.add(sink);
    if (live.viewers.size === 1) live.stream?.send({ type: 'preview', on: true });
    return () => {
      if (live.viewers.delete(sink) && live.viewers.size === 0) live.stream?.send({ type: 'preview', on: false });
    };
  }

  /** Relays a frame; false tells the station to stop sending. */
  frame(organizationId: string, deviceId: string, jpeg: Buffer): boolean {
    const live = this.devices.get(this.key(organizationId, deviceId));
    if (!live || live.viewers.size === 0) return false;
    const message = { type: 'frame', at: this.now(), jpeg: jpeg.toString('base64') };
    for (const viewer of live.viewers) viewer.send(message);
    return true;
  }

  addAdmin(organizationId: string, sink: Sink): (() => void) | null {
    let set = this.admins.get(organizationId);
    if (!set) this.admins.set(organizationId, (set = new Set()));
    if (set.size >= MAX_ADMIN_STREAMS_PER_ORG) return null;
    set.add(sink);
    return () => {
      set!.delete(sink);
    };
  }

  publish(organizationId: string, message: unknown): void {
    for (const admin of this.admins.get(organizationId) ?? []) admin.send(message);
  }

  /** Devices that just stopped reporting. */
  expired(): Array<{ organizationId: string; deviceId: string }> {
    const gone: Array<{ organizationId: string; deviceId: string }> = [];
    for (const [key, live] of this.devices) {
      if (!live.stream && live.viewers.size === 0 && !live.announcedOnline && this.now() - live.lastSeen >= STALE_ENTRY_MS) {
        this.devices.delete(key);
        continue;
      }
      if (!live.announcedOnline || this.now() - live.lastSeen < ONLINE_WINDOW_MS) continue;
      live.announcedOnline = false;
      const [organizationId, deviceId] = key.split(':');
      gone.push({ organizationId, deviceId });
    }
    return gone;
  }

  closeAll(): void {
    for (const live of this.devices.values()) {
      live.stream?.close();
      for (const viewer of live.viewers) viewer.close();
    }
    for (const set of this.admins.values()) for (const admin of set) admin.close();
    this.devices.clear();
    this.admins.clear();
  }
}

const UUID = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const text = (maxLength: number) => ({ type: ['string', 'null'], maxLength });
const count = { type: 'integer', minimum: 0, maximum: 1_000_000 };
const percent = { type: 'number', minimum: 0, maximum: 100 };
const object = (properties: Record<string, unknown>) => ({ type: ['object', 'null'], additionalProperties: false, properties });

export const heartbeatSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['deviceId'],
  properties: {
    deviceId: { type: 'string', pattern: UUID },
    closing: { type: 'boolean' },
    deviceName: text(128),
    version: text(32),
    stationCode: text(64),
    stationName: text(200),
    timeVerified: { type: 'boolean' },
    recording: object({ trackingId: text(128), orderId: text(128), marketplace: text(100), startedAt: { type: 'number' }, limitSeconds: count }),
    parcel: object({
      trackingId: text(128), orderId: text(128), marketplace: text(100),
      items: { type: ['array', 'null'], maxItems: 20, items: object({ sku: text(128), marketplaceSku: text(300), quantity: count }) },
    }),
    uploads: object({ pending: count, failed: count, uploadingTrackingId: text(128), progress: percent }),
    system: object({ cpuPercent: percent, appCpuPercent: percent, ramTotalMb: count, ramUsedMb: count, appRamMb: count,
      diskFreeMb: { type: 'integer', minimum: -1, maximum: 1_000_000_000 }, processors: count }),
    camera: object({ connected: { type: 'boolean' }, name: text(200), width: count, height: count, fps: count, error: text(500) }),
    quality: object({ choice: text(16), profile: text(16), hardwareEncoder: { type: 'boolean' } }),
    events: {
      type: 'array', maxItems: 50,
      items: { type: 'object', additionalProperties: false, required: ['at', 'level', 'message'], properties: {
        at: { type: 'number' }, level: { type: 'string', enum: ['INFO', 'WARN', 'ERROR'] }, message: { type: 'string', maxLength: 500 },
      } },
    },
  },
} as const;

const deviceQuery = { type: 'object', additionalProperties: false, required: ['deviceId'],
  properties: { deviceId: { type: 'string', pattern: UUID } } } as const;
const deviceParams = deviceQuery;

interface User {
  organization_id: string;
  user_id: string;
  role: string;
  uid: string;
}

export interface DeviceView {
  deviceId: string;
  online: boolean;
  operatorEmail: string | null;
  lastHeartbeatAt: string;
  status: Record<string, unknown>;
}

function view(registry: StationRegistry, organizationId: string, row: any): DeviceView {
  return {
    deviceId: row.device_id,
    online: registry.isOnline(organizationId, row.device_id),
    operatorEmail: row.operator_email ?? null,
    lastHeartbeatAt: new Date(row.last_heartbeat_at).toISOString(),
    status: row.status ?? {},
  };
}

const DEVICE_COLUMNS = 'device_id, operator_email, status, last_heartbeat_at';

/** NUL and half surrogate pairs are refused by PostgreSQL's jsonb. */
function cleanJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === 'string'
    ? item.replace(/\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    : item));
}

interface StreamOptions {
  lifetimeMs: number;
  /** Sent when the lifetime ends, so the reader does not simply reconnect. */
  farewell?: unknown;
  /** Asked every minute: a removed or demoted account must stop receiving. */
  stillAllowed?: () => Promise<boolean>;
}

/** Server-sent events on a hijacked reply, keeping the CORS headers. */
function openStream(req: FastifyRequest, reply: FastifyReply, options: StreamOptions): Sink & { onClose(run: () => void): void } {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    ...(reply.getHeaders() as Record<string, string>),
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  });
  raw.write(': open\n\n');
  const closers: Array<() => void> = [];
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearInterval(keepalive);
    clearTimeout(expiry);
    if (recheck) clearInterval(recheck);
    for (const run of closers) run();
    raw.end();
  };
  const keepalive = setInterval(() => raw.write(': ping\n\n'), KEEPALIVE_MS);
  const expiry = setTimeout(() => {
    if (options.farewell) raw.write(`data: ${JSON.stringify(options.farewell)}\n\n`);
    finish();
  }, options.lifetimeMs);
  const recheck = options.stillAllowed
    ? setInterval(() => {
      options.stillAllowed!().then((allowed) => { if (!allowed) finish(); }).catch(() => undefined);
    }, RECHECK_MS)
    : null;
  keepalive.unref();
  expiry.unref();
  recheck?.unref();
  raw.on('close', finish);
  raw.on('error', finish);
  // The browser may have left while the request was still being checked.
  if (raw.destroyed || req.raw.socket?.destroyed) finish();
  return {
    send(message) {
      // A reader that stopped reading must not grow the server's memory.
      if (done || raw.writableLength > 2 * 1024 * 1024) return;
      raw.write(`data: ${JSON.stringify(message)}\n\n`);
    },
    close: finish,
    onClose(run) {
      if (done) run();
      else closers.push(run);
    },
  };
}

export function registerStationMonitorRoutes(
  app: FastifyInstance,
  db: () => MonitorPool,
  registry: StationRegistry = new StationRegistry(),
): StationRegistry {
  let prunedAt = 0;

  async function prune(): Promise<void> {
    if (Date.now() - prunedAt < 6 * 60 * 60 * 1000) return;
    prunedAt = Date.now();
    await db().query(`DELETE FROM station_events WHERE received_at < NOW() - INTERVAL '${EVENT_RETENTION_DAYS} days'`);
    await db().query(`DELETE FROM station_devices WHERE last_heartbeat_at < NOW() - INTERVAL '${DEVICE_RETENTION_DAYS} days'`);
  }

  const sweep = setInterval(() => {
    for (const { organizationId, deviceId } of registry.expired()) {
      registry.publish(organizationId, { type: 'offline', deviceId });
    }
  }, 10_000);
  sweep.unref();
  app.addHook('preClose', async () => {
    clearInterval(sweep);
    registry.closeAll(); // open streams would hold the shutdown for 30 s
  });

  app.post('/api/station/heartbeat', {
    schema: { body: heartbeatSchema },
    bodyLimit: 64 * 1024,
    config: { rateLimit: { max: 90, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const user = (req as any).user as User;
    const body = req.body as any;
    const { deviceId, events = [], closing = false, ...status } = body;
    if (!registry.admits(user.organization_id, deviceId, user.user_id)) {
      return reply.status(429).send({ error: 'This account reports for too many devices' });
    }

    if (closing) {
      await db().query(
        `UPDATE station_devices SET closed_at = NOW()
         WHERE organization_id = $1 AND device_id = $2 AND operator_user_id = $3`,
        [user.organization_id, deviceId, user.user_id],
      );
      registry.heartbeat(user.organization_id, deviceId, user.user_id, true);
      registry.publish(user.organization_id, { type: 'offline', deviceId });
      return { serverTimeMs: Date.now(), preview: false };
    }

    const saved = await db().query(
      `INSERT INTO station_devices (organization_id, device_id, operator_user_id, operator_email, status, last_heartbeat_at, closed_at)
       VALUES ($1, $2, $3, (SELECT email FROM users WHERE id = $3), $4::jsonb, NOW(), NULL)
       ON CONFLICT (organization_id, device_id) DO UPDATE SET
         operator_user_id = EXCLUDED.operator_user_id, operator_email = EXCLUDED.operator_email,
         status = EXCLUDED.status, last_heartbeat_at = NOW(), closed_at = NULL
       RETURNING ${DEVICE_COLUMNS}`,
      [user.organization_id, deviceId, user.user_id, cleanJson(status)],
    );
    if (events.length > 0) {
      await db().query(
        `INSERT INTO station_events (organization_id, device_id, level, message, occurred_at)
         SELECT $1, $2, e->>'level', e->>'message', to_timestamp((e->>'at')::double precision / 1000.0)
         FROM jsonb_array_elements($3::jsonb) AS e
         WHERE (e->>'at')::double precision BETWEEN 0 AND 4102444800000`,
        [user.organization_id, deviceId, cleanJson(events)],
      );
    }
    const answer = registry.heartbeat(user.organization_id, deviceId, user.user_id);
    registry.publish(user.organization_id, { type: 'device', device: view(registry, user.organization_id, saved.rows[0]) });
    prune().catch((err) => req.log.warn({ err }, 'Station monitor clean-up failed'));
    return { serverTimeMs: Date.now(), preview: answer.preview };
  });

  app.get('/api/station/stream', { schema: { querystring: deviceQuery } }, async (req, reply) => {
    const user = (req as any).user as User;
    const { deviceId } = req.query as { deviceId: string };
    if (!registry.owns(user.organization_id, deviceId, user.user_id)) {
      return reply.status(409).send({ error: 'Another account is using this device' });
    }
    if (!registry.admits(user.organization_id, deviceId, user.user_id)) {
      return reply.status(429).send({ error: 'This account reports for too many devices' });
    }
    const sink = openStream(req, reply, { lifetimeMs: STREAM_LIFETIME_MS });
    sink.onClose(registry.attachStream(user.organization_id, deviceId, user.user_id, sink));
  });

  app.post('/api/station/preview', {
    schema: { querystring: deviceQuery },
    config: { rateLimit: { max: 240, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const user = (req as any).user as User;
    const { deviceId } = req.query as { deviceId: string };
    if (!registry.owns(user.organization_id, deviceId, user.user_id)) {
      return reply.status(409).send({ error: 'Another account is using this device' });
    }
    const part = await (req as any).file({ limits: { fileSize: MAX_PREVIEW_BYTES, files: 1 } });
    if (!part) return reply.status(400).send({ error: 'A JPEG file is required' });
    let jpeg: Buffer;
    try {
      jpeg = await part.toBuffer();
    } catch {
      return reply.status(413).send({ error: 'Preview frame is too large' });
    }
    if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
      return reply.status(415).send({ error: 'Preview frames must be JPEG' });
    }
    return { watching: registry.frame(user.organization_id, deviceId, jpeg) };
  });

  const managerOnly = (req: FastifyRequest, reply: FastifyReply): User | null => {
    const user = (req as any).user as User;
    if (isManagerOrAdmin(user)) return user;
    reply.status(403).send({ error: 'Manager access required' });
    return null;
  };

  const listDevices = async (organizationId: string): Promise<DeviceView[]> => {
    const rows = await db().query(
      `SELECT ${DEVICE_COLUMNS} FROM station_devices WHERE organization_id = $1
       ORDER BY last_heartbeat_at DESC LIMIT 200`,
      [organizationId],
    );
    return rows.rows.map((row) => view(registry, organizationId, row));
  };

  const stillManager = (user: User) => async (): Promise<boolean> => {
    const member = await db().query(
      `SELECT role FROM organization_members WHERE organization_id = $1 AND user_id = $2`,
      [user.organization_id, user.user_id],
    );
    return member.rows.some((row) => isManagerOrAdmin({ role: row.role } as User));
  };

  app.get('/api/admin/station-monitor', async (req, reply) => {
    const user = managerOnly(req, reply);
    if (!user) return;
    return { serverTimeMs: Date.now(), devices: await listDevices(user.organization_id) };
  });

  app.get('/api/admin/station-monitor/stream', async (req, reply) => {
    const user = managerOnly(req, reply);
    if (!user) return;
    const devices = await listDevices(user.organization_id);
    const sink = openStream(req, reply, { lifetimeMs: STREAM_LIFETIME_MS, stillAllowed: stillManager(user) });
    const leave = registry.addAdmin(user.organization_id, sink);
    if (!leave) {
      sink.send({ type: 'error', error: 'Too many monitoring windows are open' });
      sink.close();
      return;
    }
    sink.onClose(leave);
    sink.send({ type: 'snapshot', serverTimeMs: Date.now(), devices });
  });

  app.get('/api/admin/station-monitor/:deviceId/preview', { schema: { params: deviceParams } }, async (req, reply) => {
    const user = managerOnly(req, reply);
    if (!user) return;
    const { deviceId } = req.params as { deviceId: string };
    if (!registry.isOnline(user.organization_id, deviceId)) {
      return reply.status(404).send({ error: 'This station is offline' });
    }
    if (!registry.canView(user.organization_id, deviceId)) {
      return reply.status(429).send({ error: 'Too many people are watching this station' });
    }
    // Watching a packer is recorded.
    await db().query(
      `INSERT INTO audit_logs (id, organization_id, user_id, action, resource, metadata, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'STATION_LIVE_VIEW', $3, '{}'::jsonb, NOW())`,
      [user.organization_id, user.user_id, deviceId],
    );
    const sink = openStream(req, reply, {
      lifetimeMs: PREVIEW_LIFETIME_MS,
      farewell: { type: 'ended', error: 'The live view paused after 10 minutes.' },
      stillAllowed: stillManager(user),
    });
    const leave = registry.addViewer(user.organization_id, deviceId, sink);
    if (!leave) {
      sink.send({ type: 'error', error: 'Too many people are watching this station' });
      sink.close();
      return;
    }
    sink.onClose(leave);
  });

  app.get('/api/admin/station-monitor/:deviceId/events', {
    schema: {
      params: deviceParams,
      querystring: { type: 'object', additionalProperties: false, properties: {
        cursor: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        level: { type: 'string', enum: ['INFO', 'WARN', 'ERROR'] },
      } },
    },
  }, async (req, reply) => {
    const user = managerOnly(req, reply);
    if (!user) return;
    const { deviceId } = req.params as { deviceId: string };
    const { cursor, limit = 50, level } = req.query as { cursor?: number; limit?: number; level?: string };
    const values: unknown[] = [user.organization_id, deviceId];
    let where = 'organization_id = $1 AND device_id = $2';
    if (cursor) { values.push(cursor); where += ` AND id < $${values.length}`; }
    if (level) { values.push(level); where += ` AND level = $${values.length}`; }
    values.push(limit + 1);
    const rows = await db().query(
      `SELECT id, level, message, occurred_at FROM station_events WHERE ${where} ORDER BY id DESC LIMIT $${values.length}`,
      values,
    );
    const page = rows.rows.slice(0, limit);
    return {
      events: page.map((row) => ({ id: Number(row.id), level: row.level, message: row.message, at: new Date(row.occurred_at).toISOString() })),
      nextCursor: rows.rows.length > limit ? Number(page[page.length - 1].id) : null,
    };
  });

  return registry;
}
