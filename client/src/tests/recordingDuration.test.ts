import { describe, it, expect } from 'vitest';
import {
  maxRecordingSecondsForPieces,
  recordingDurationLimitReached,
  shipmentPieceCount,
} from '../utils/recordingDuration';

describe('maxRecordingSecondsForPieces', () => {
  it('uses the approved values for 1, 4 and 10 pieces', () => {
    expect(maxRecordingSecondsForPieces(1)).toBe(20);
    expect(maxRecordingSecondsForPieces(4)).toBe(80);
    expect(maxRecordingSecondsForPieces(10)).toBe(213);
  });

  it('falls back to 20 seconds per piece for unlisted quantities', () => {
    expect(maxRecordingSecondsForPieces(2)).toBe(40);
    expect(maxRecordingSecondsForPieces(3)).toBe(60);
    expect(maxRecordingSecondsForPieces(5)).toBe(100);
    expect(maxRecordingSecondsForPieces(9)).toBe(180);
    expect(maxRecordingSecondsForPieces(11)).toBe(220);
  });

  it('returns null when the piece count is not verified', () => {
    expect(maxRecordingSecondsForPieces(null)).toBeNull();
    expect(maxRecordingSecondsForPieces(undefined)).toBeNull();
    expect(maxRecordingSecondsForPieces(0)).toBeNull();
    expect(maxRecordingSecondsForPieces(-2)).toBeNull();
    expect(maxRecordingSecondsForPieces(Number.NaN)).toBeNull();
  });
});

describe('shipmentPieceCount', () => {
  it('counts every unit, including multiple units of the same SKU', () => {
    expect(shipmentPieceCount([{ quantity: 2 }, { quantity: 1 }, { quantity: 3 }])).toBe(6);
    expect(shipmentPieceCount([{ quantity: 1 }])).toBe(1);
    expect(shipmentPieceCount([{ quantity: 4 }])).toBe(4);
  });

  it('returns null without lines (piece count not yet verified)', () => {
    expect(shipmentPieceCount([])).toBeNull();
    expect(shipmentPieceCount(null)).toBeNull();
    expect(shipmentPieceCount(undefined)).toBeNull();
  });
});

describe('recordingDurationLimitReached', () => {
  const start = 1_000_000;

  it('triggers at the limit measured from capture start', () => {
    expect(recordingDurationLimitReached(start + 19_999, start, 1)).toBe(false);
    expect(recordingDurationLimitReached(start + 20_000, start, 1)).toBe(true);
    expect(recordingDurationLimitReached(start + 79_999, start, 4)).toBe(false);
    expect(recordingDurationLimitReached(start + 80_000, start, 4)).toBe(true);
    expect(recordingDurationLimitReached(start + 212_999, start, 10)).toBe(false);
    expect(recordingDurationLimitReached(start + 213_000, start, 10)).toBe(true);
  });

  it('never triggers without a verified piece count', () => {
    expect(recordingDurationLimitReached(start + 999_000, start, null)).toBe(false);
  });
});
