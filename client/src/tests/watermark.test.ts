import { describe, it, expect } from 'vitest';
import { buildWatermarkLines } from '../utils/canvasWatermarker';
import { formatWatermarkTime } from '../utils/watermarkOverlay';
import { getServerClockOffsetMs, resetServerClock, syncServerClock, toServerTime } from '../utils/serverClock';

describe('buildWatermarkLines', () => {
  it('prints the station name on line 2, never the operator email', () => {
    const [line1, line2] = buildWatermarkLines({
      stationId: 'PACK-01',
      stationName: 'Packing Station 1',
      trackingId: '9999',
      time: '03 Sept, 14:00:00',
    });
    expect(line1).toContain('PACK-01');
    expect(line1).toContain('9999');
    expect(line2).toContain('Packing Station 1');
    expect(line2).not.toContain('@');
  });

  it('falls back to the station code when unnamed', () => {
    const [, line2] = buildWatermarkLines({
      stationId: 'UNKNOWN',
      stationName: null,
      trackingId: 'IDLE',
      time: 't',
    });
    expect(line2).toContain('UNKNOWN');
  });

  it('shows IDLE without a tracking id', () => {
    const [line1] = buildWatermarkLines({ stationId: 'S', trackingId: '', time: 't' });
    expect(line1).toContain('IDLE');
  });
});

describe('recording clock', () => {
  it('prints DD-MM-YYYY HH:mm:ss in IST, 24-hour', () => {
    expect(formatWatermarkTime(new Date('2026-12-21T20:00:05Z'))).toBe('22-12-2026 01:30:05 IST');
    expect(formatWatermarkTime(new Date('2026-12-22T18:30:00Z'))).toBe('23-12-2026 00:00:00 IST');
  });

  it('follows the server clock and ignores slow answers', () => {
    resetServerClock();
    syncServerClock(1_000_500, 400_000, 401_000);
    expect(getServerClockOffsetMs()).toBe(600_000);
    syncServerClock(9_000_000, 400_000, 460_000);
    syncServerClock(undefined, 1, 2);
    expect(toServerTime(10)).toBe(600_010);
    resetServerClock();
  });
});
