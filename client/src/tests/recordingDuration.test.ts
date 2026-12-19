import { describe, it, expect } from 'vitest';
import {
  DEFAULT_SECONDS_PER_ITEM,
  effectiveItemCount,
  MAX_COUNTED_ITEMS,
  MAX_RECORDING_LIMIT_SECONDS,
  maxRecordingSecondsForPieces,
  normalizeSecondsPerItem,
  recordingDurationLimitReached,
  remainingRecordingSeconds,
  shipmentPieceCount,
} from '../utils/recordingDuration';

describe('maxRecordingSecondsForPieces', () => {
  it('defaults to 30 seconds per physical item', () => {
    expect(DEFAULT_SECONDS_PER_ITEM).toBe(30);
    expect(maxRecordingSecondsForPieces(1)).toBe(30);
    expect(maxRecordingSecondsForPieces(2)).toBe(60);
    expect(maxRecordingSecondsForPieces(3)).toBe(90);
    expect(maxRecordingSecondsForPieces(5)).toBe(150);
    expect(maxRecordingSecondsForPieces(10)).toBe(300);
  });

  it('uses the admin-configured allowance per item', () => {
    expect(maxRecordingSecondsForPieces(4, 45)).toBe(180);
    expect(maxRecordingSecondsForPieces(1, 20)).toBe(20);
  });

  it('falls back to the default for an unusable setting', () => {
    expect(maxRecordingSecondsForPieces(2, 0)).toBe(60);
    expect(maxRecordingSecondsForPieces(2, Number.NaN)).toBe(60);
    expect(maxRecordingSecondsForPieces(2, 100000)).toBe(60);
  });

  it('treats a missing or invalid item count as 1 item', () => {
    expect(maxRecordingSecondsForPieces(null)).toBe(30);
    expect(maxRecordingSecondsForPieces(undefined)).toBe(30);
    expect(maxRecordingSecondsForPieces(0)).toBe(30);
    expect(maxRecordingSecondsForPieces(-2)).toBe(30);
    expect(maxRecordingSecondsForPieces(Number.NaN)).toBe(30);
  });

  it('bounds runaway quantities', () => {
    expect(effectiveItemCount(1e9)).toBe(MAX_COUNTED_ITEMS);
    expect(maxRecordingSecondsForPieces(1e9, 600)).toBe(MAX_RECORDING_LIMIT_SECONDS);
  });
});

describe('normalizeSecondsPerItem', () => {
  it('accepts whole seconds in range', () => {
    expect(normalizeSecondsPerItem(30)).toBe(30);
    expect(normalizeSecondsPerItem('45')).toBe(45);
    expect(normalizeSecondsPerItem(12.9)).toBe(12);
  });
  it('rejects out-of-range and non-numbers', () => {
    expect(normalizeSecondsPerItem(4)).toBeNull();
    expect(normalizeSecondsPerItem(601)).toBeNull();
    expect(normalizeSecondsPerItem('abc')).toBeNull();
    expect(normalizeSecondsPerItem(null)).toBeNull();
  });
});

describe('shipmentPieceCount', () => {
  it('counts every unit across SKUs, including repeats of one SKU', () => {
    expect(shipmentPieceCount([{ quantity: 2 }, { quantity: 1 }, { quantity: 3 }])).toBe(6);
    expect(shipmentPieceCount([{ quantity: 1 }])).toBe(1);
    expect(shipmentPieceCount([{ quantity: 4 }])).toBe(4);
  });

  it('counts a line with a missing or invalid quantity as one item', () => {
    expect(shipmentPieceCount([{ quantity: 0 }, { quantity: 2 }])).toBe(3);
    expect(shipmentPieceCount([{ quantity: Number.NaN }])).toBe(1);
    expect(shipmentPieceCount([{}])).toBe(1);
  });

  it('returns null without lines (item count unknown)', () => {
    expect(shipmentPieceCount([])).toBeNull();
    expect(shipmentPieceCount(null)).toBeNull();
    expect(shipmentPieceCount(undefined)).toBeNull();
  });
});

describe('recordingDurationLimitReached', () => {
  const start = 1_000_000;

  it('triggers at the limit measured from capture start', () => {
    expect(recordingDurationLimitReached(start + 29_999, start, 1)).toBe(false);
    expect(recordingDurationLimitReached(start + 30_000, start, 1)).toBe(true);
    expect(recordingDurationLimitReached(start + 299_999, start, 10)).toBe(false);
    expect(recordingDurationLimitReached(start + 300_000, start, 10)).toBe(true);
  });

  it('applies the 1-item limit when the count is unknown', () => {
    expect(recordingDurationLimitReached(start + 30_000, start, null)).toBe(true);
  });
});

describe('remainingRecordingSeconds', () => {
  it('counts down and never goes negative', () => {
    expect(remainingRecordingSeconds(1_000, 1_000, 30)).toBe(30);
    expect(remainingRecordingSeconds(11_500, 1_000, 30)).toBe(20);
    expect(remainingRecordingSeconds(99_000, 1_000, 30)).toBe(0);
  });
});

describe('quantity rule: 30 s per physical item', () => {
  const start = 5_000_000;
  const cases: Array<[string, { quantity?: unknown }[], number]> = [
    ['1 item', [{ quantity: 1 }], 30],
    ['2 units of one SKU', [{ quantity: 2 }], 60],
    ['2 SKUs x1', [{ quantity: 1 }, { quantity: 1 }], 60],
    ['3 units of one SKU', [{ quantity: 3 }], 90],
    ['SKU x1 + SKU x2', [{ quantity: 1 }, { quantity: 2 }], 90],
  ];
  it.each(cases)('%s stops exactly at its limit', (_label, lines, limit) => {
    const pieces = shipmentPieceCount(lines);
    expect(maxRecordingSecondsForPieces(pieces)).toBe(limit);
    expect(recordingDurationLimitReached(start + limit * 1000 - 1, start, pieces)).toBe(false);
    expect(recordingDurationLimitReached(start + limit * 1000, start, pieces)).toBe(true);
  });
});
