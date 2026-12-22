import multipart from '@fastify/multipart';
import Fastify, { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { endedAtWithin, sanitizeRecordingDetails } from '../recordingDetails';
import {
  MAX_DEVICES_PER_USER, ONLINE_WINDOW_MS, registerStationMonitorRoutes, Sink, STALE_ENTRY_MS, StationRegistry,
} from '../stationMonitor';

const ORG = '11111111-1111-4111-8111-111111111111';
const DEVICE = '22222222-2222-4222-8222-222222222222';

function sink() {
  const messages: any[] = [];
  let closed = false;
  const value: Sink = { send: (m) => messages.push(m), close: () => { closed = true; } };
  return { sink: value, messages, isClosed: () => closed };
}

describe('station registry', () => {
  it('is online while reports keep coming and reports expiry once', () => {
    let now = 1000;
    const registry = new StationRegistry(() => now);
    registry.heartbeat(ORG, DEVICE, 'u1');
    expect(registry.isOnline(ORG, DEVICE)).toBe(true);
    expect(registry.expired()).toEqual([]);
    now += ONLINE_WINDOW_MS + 1;
    expect(registry.isOnline(ORG, DEVICE)).toBe(false);
    expect(registry.expired()).toEqual([{ organizationId: ORG, deviceId: DEVICE }]);
    expect(registry.expired()).toEqual([]);
  });

  it('asks the station for preview only while someone watches, and relays frames to them', () => {
    const registry = new StationRegistry();
    registry.heartbeat(ORG, DEVICE, 'u1');
    const station = sink();
    registry.attachStream(ORG, DEVICE, 'u1', station.sink);
    expect(registry.frame(ORG, DEVICE, Buffer.from([0xff, 0xd8]))).toBe(false);
    const first = sink();
    const second = sink();
    const leaveFirst = registry.addViewer(ORG, DEVICE, first.sink)!;
    const leaveSecond = registry.addViewer(ORG, DEVICE, second.sink)!;
    expect(station.messages).toEqual([{ type: 'preview', on: true }]);
    expect(registry.heartbeat(ORG, DEVICE, 'u1')).toEqual({ preview: true });
    expect(registry.frame(ORG, DEVICE, Buffer.from([0xff, 0xd8]))).toBe(true);
    expect(first.messages[0]).toMatchObject({ type: 'frame', jpeg: '/9g=' });
    expect(second.messages).toHaveLength(1);
    leaveFirst();
    expect(station.messages).toHaveLength(1);
    leaveSecond();
    expect(station.messages[1]).toEqual({ type: 'preview', on: false });
    expect(registry.frame(ORG, DEVICE, Buffer.from([0xff, 0xd8]))).toBe(false);
  });

  it('keeps organizations apart', () => {
    const registry = new StationRegistry();
    registry.heartbeat(ORG, DEVICE, 'u1');
    const other = sink();
    registry.addAdmin('other-org', other.sink);
    registry.publish(ORG, { type: 'device' });
    expect(other.messages).toEqual([]);
    expect(registry.addViewer('other-org', DEVICE, other.sink)).toBeNull();
    expect(registry.isOnline('other-org', DEVICE)).toBe(false);
  });

  it('drops the command stream of the previous account on a shared PC', () => {
    const registry = new StationRegistry();
    registry.heartbeat(ORG, DEVICE, 'u1');
    const old = sink();
    registry.attachStream(ORG, DEVICE, 'u1', old.sink);
    registry.heartbeat(ORG, DEVICE, 'u2');
    expect(old.isClosed()).toBe(true);
    expect(registry.owns(ORG, DEVICE, 'u1')).toBe(false);
  });
});

describe('station registry limits', () => {
  const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;

  it('refuses one account piling up devices, and forgets silent ones', () => {
    let now = 1000;
    const registry = new StationRegistry(() => now);
    for (let n = 0; n < MAX_DEVICES_PER_USER; n += 1) {
      expect(registry.admits(ORG, id(n), 'u1')).toBe(true);
      registry.heartbeat(ORG, id(n), 'u1');
    }
    expect(registry.admits(ORG, id(999), 'u1')).toBe(false);
    expect(registry.admits(ORG, id(0), 'u1')).toBe(true);
    expect(registry.admits(ORG, id(999), 'u2')).toBe(true);
    now += STALE_ENTRY_MS;
    registry.expired(); // announces them offline
    registry.expired(); // then drops them
    expect(registry.admits(ORG, id(999), 'u1')).toBe(true);
  });
});

describe('station monitor routes', () => {
  let app: FastifyInstance | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  async function build(role: string) {
    const queries: Array<{ text: string; values: any[] }> = [];
    const pool = {
      query: async (text: string, values: any[] = []) => {
        queries.push({ text, values });
        if (text.includes('INSERT INTO station_devices')) {
          return { rows: [{ device_id: values[1], operator_email: 'packer@example.test', status: JSON.parse(values[3]), last_heartbeat_at: new Date() }] };
        }
        if (text.includes('FROM station_events WHERE')) {
          return { rows: [3, 2, 1].map((id) => ({ id: String(id), level: 'WARN', message: `m${id}`, occurred_at: new Date() })) };
        }
        return { rows: [] };
      },
    };
    app = Fastify();
    await app.register(multipart);
    app.addHook('onRequest', async (req) => {
      (req as any).user = { organization_id: ORG, user_id: 'user-1', role, uid: 'uid-1' };
    });
    const registry = registerStationMonitorRoutes(app, () => pool);
    await app.ready();
    return { app, queries, registry };
  }

  const heartbeat = {
    deviceId: DEVICE,
    stationCode: 'PACK-01',
    version: '1.0.0',
    recording: null,
    uploads: { pending: 2, failed: 0, progress: 40 },
    system: { cpuPercent: 12, ramTotalMb: 4096, diskFreeMb: -1 },
    events: [{ at: Date.now(), level: 'WARN', message: 'camera unplugged' }],
  };

  it('saves a report and its log lines under the caller', async () => {
    const { app, queries } = await build('PACKER');
    const res = await app.inject({ method: 'POST', url: '/api/station/heartbeat', payload: heartbeat });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ preview: false });
    expect(res.json().serverTimeMs).toBeGreaterThan(0);
    const device = queries.find((q) => q.text.includes('INSERT INTO station_devices'))!;
    expect(device.values.slice(0, 3)).toEqual([ORG, DEVICE, 'user-1']);
    expect(JSON.parse(device.values[3])).not.toHaveProperty('events');
    expect(queries.some((q) => q.text.includes('INSERT INTO station_events'))).toBe(true);
  });

  it('strips characters the database cannot store', async () => {
    const { app, queries } = await build('PACKER');
    const res = await app.inject({ method: 'POST', url: '/api/station/heartbeat', payload: {
      deviceId: DEVICE, deviceName: 'PC\u00001', events: [{ at: 1, level: 'WARN', message: 'bad \ud800 text \ud83d\ude00' }],
    } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(queries.find((q) => q.text.includes('INSERT INTO station_devices'))!.values[3]).deviceName).toBe('PC1');
    expect(JSON.parse(queries.find((q) => q.text.includes('INSERT INTO station_events'))!.values[2])[0].message)
      .toBe('bad  text \ud83d\ude00');
  });

  it('refuses a malformed report', async () => {
    const { app } = await build('PACKER');
    for (const payload of [{}, { deviceId: 'abc' }, { deviceId: DEVICE, system: { cpuPercent: 500 } },
      { deviceId: DEVICE, events: [{ at: 1, level: 'DEBUG', message: 'x' }] }]) {
      const res = await app.inject({ method: 'POST', url: '/api/station/heartbeat', payload });
      expect(res.statusCode).toBe(400);
    }
  });

  it('keeps the admin views from packers', async () => {
    const { app } = await build('PACKER');
    for (const url of ['/api/admin/station-monitor', '/api/admin/station-monitor/stream',
      `/api/admin/station-monitor/${DEVICE}/preview`, `/api/admin/station-monitor/${DEVICE}/events`]) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(403);
    }
  });

  it('pages a device log newest first', async () => {
    const { app, queries } = await build('manager');
    const res = await app.inject({ method: 'GET', url: `/api/admin/station-monitor/${DEVICE}/events?limit=2&level=WARN` });
    expect(res.json()).toMatchObject({ events: [{ id: 3 }, { id: 2 }], nextCursor: 2 });
    const query = queries.find((q) => q.text.includes('FROM station_events WHERE'))!;
    expect(query.values).toEqual([ORG, DEVICE, 'WARN', 3]);
    expect((await app.inject({ method: 'GET', url: `/api/admin/station-monitor/${DEVICE}/events?limit=1000` })).statusCode).toBe(400);
  });

  it('refuses preview frames that are not JPEG, and says when nobody watches', async () => {
    const { app, registry } = await build('PACKER');
    registry.heartbeat(ORG, DEVICE, 'user-1');
    const post = (bytes: Buffer) => {
      const boundary = 'x';
      return app.inject({
        method: 'POST',
        url: `/api/station/preview?deviceId=${DEVICE}`,
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="p.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
          bytes,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
      });
    };
    expect((await post(Buffer.from('<svg></svg>'))).statusCode).toBe(415);
    const ok = await post(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    expect(ok.json()).toEqual({ watching: false });
    expect((await post(Buffer.alloc(200 * 1024, 0xff))).statusCode).toBe(413);
  });

  it('streams a snapshot and live changes to an admin, and lets the server shut down', async () => {
    const { app } = await build('ADMIN');
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`${address}/api/admin/station-monitor/stream`);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    let text = '';
    const until = async (needle: string) => {
      while (!text.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString();
      }
    };
    await until('"snapshot"');
    await fetch(`${address}/api/station/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(heartbeat),
    });
    await until('"device"');
    expect(text).toContain(`"deviceId":"${DEVICE}"`);
    expect(text).toContain('"online":true');
    await app.close(); // must not wait for the open stream
  }, 10_000);
});

describe('recording evidence details', () => {
  it('keeps clean values and drops the rest without refusing the upload', () => {
    const details = sanitizeRecordingDetails({
      stationName: '  Table\u0000 1 ',
      timeSource: 'server',
      items: [{ sku: 'A', quantity: 2.7, marketplaceSku: 'm' }, { quantity: 1 }, 'x'],
      endedAt: 1_790_000_005_000,
      md5: 'rL0Y20zC+Fzt72VPzMSk2A==',
    });
    expect(details).toMatchObject({
      stationName: 'Table  1',
      timeSource: 'server',
      items: [{ sku: 'A', quantity: 2, marketplaceSku: 'm' }],
      md5: 'rL0Y20zC+Fzt72VPzMSk2A==',
      hasColumns: true,
    });
    expect(sanitizeRecordingDetails({ md5: 'nope', timeSource: 'me', items: [] })).toMatchObject({
      md5: null, timeSource: null, items: null, hasColumns: false,
    });
    expect(endedAtWithin(1_790_000_005_000, 1_790_000_000_000)).toBe(1_790_000_005_000);
    expect(endedAtWithin(1_780_000_000_000, 1_790_000_000_000)).toBeNull();
  });
});
