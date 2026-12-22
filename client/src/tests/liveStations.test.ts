import { describe, expect, it } from 'vitest';
import { readSseBuffer } from '../utils/sseBuffer';
import { applyMessage, DeviceView, formatClock, formatDisk, isOnline, sortDevices, summarize } from '../utils/liveStations';
import { isPackerAllowedPath } from '../utils/roles';

const at = '2026-12-22T10:00:00.000Z';
const now = Date.parse(at) + 5000;
const device = (id: string, station: string, extra: Partial<DeviceView> = {}): DeviceView => ({
  deviceId: id, online: true, operatorEmail: null, lastHeartbeatAt: at, status: { stationName: station }, ...extra,
});

describe('live stations', () => {
  it('reads complete server-sent messages and keeps the rest', () => {
    const { messages, rest } = readSseBuffer(': ping\n\ndata: {"a":1}\n\ndata: not json\n\ndata: {"b":');
    expect(messages).toEqual([{ a: 1 }]);
    expect(rest).toBe('data: {"b":');
  });

  it('applies snapshot, updates and offline messages', () => {
    let devices = applyMessage(null, { type: 'device', device: device('1', 'A') });
    expect(devices).toBeNull();
    devices = applyMessage(null, { type: 'snapshot', devices: [device('1', 'A')] });
    devices = applyMessage(devices, { type: 'device', device: device('2', 'B') });
    devices = applyMessage(devices, { type: 'offline', deviceId: '1' });
    expect(devices!.map((d) => [d.deviceId, d.online])).toEqual([['1', false], ['2', true]]);
    expect(sortDevices(devices!).map((d) => d.deviceId)).toEqual(['2', '1']);
  });

  it('counts a silent station as offline', () => {
    const d = device('1', 'A', { status: { recording: { trackingId: 'T' }, uploads: { pending: 3 } } });
    expect(summarize([d], now)).toEqual({ online: 1, recording: 1, pending: 3 });
    expect(isOnline(d, now + 60_000)).toBe(false);
    expect(summarize([d], now + 60_000)).toEqual({ online: 0, recording: 0, pending: 3 });
  });

  it('formats time and disk, and stays away from packers', () => {
    expect(formatClock(75)).toBe('1:15');
    expect(formatDisk(-1)).toBe('–');
    expect(formatDisk(5000)).toBe('5 GB');
    expect(isPackerAllowedPath('/live-stations')).toBe(false);
  });
});
