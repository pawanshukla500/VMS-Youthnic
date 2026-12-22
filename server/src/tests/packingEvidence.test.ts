import { describe, expect, it } from 'vitest';
import { isJpeg, parseItemEvents } from '../packingEvidence';

const event = {
  id: '6b1f5f3e-2a10-4c55-9b0e-1d7c0a4f9a11',
  lineIndex: 0,
  sku: ' SKU-1 ',
  quantity: 2,
  verified: true,
  at: 1_790_000_000_000,
  offsetMs: 4200,
};

describe('packing evidence input', () => {
  it('normalizes a valid item event', () => {
    expect(parseItemEvents({ events: [event] })).toEqual([
      { id: event.id, lineIndex: 0, sku: 'SKU-1', title: null, quantity: 2, verified: true, atMs: event.at, offsetMs: 4200 },
    ]);
  });

  it('rejects the whole request on any invalid event', () => {
    for (const bad of [{ id: 'x' }, { quantity: 0 }, { sku: '' }, { verified: 'yes' }, { at: 'soon' }, { lineIndex: -1 }]) {
      expect(parseItemEvents({ events: [event, { ...event, ...bad }] })).toBeNull();
    }
    expect(parseItemEvents({ events: [] })).toBeNull();
    expect(parseItemEvents(null)).toBeNull();
  });

  it('accepts only JPEG bytes', () => {
    expect(isJpeg(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toBe(true);
    expect(isJpeg(Buffer.from('<svg onload=alert(1)>'))).toBe(false);
  });
});
