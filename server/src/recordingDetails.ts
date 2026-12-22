// Evidence details the Windows station app sends with an upload: which station,
// which clock stamped the video, what was in the parcel and the file's MD5.
// Untrusted input; anything malformed is dropped, never rejected, because
// refusing an upload would strand the video on the packing PC.

export interface OrderItemDetail {
  sku: string;
  marketplaceSku: string | null;
  quantity: number;
}

export interface RecordingDetails {
  stationName: string | null;
  timeSource: 'server' | 'device' | null;
  items: OrderItemDetail[] | null;
  endedAt: number | null;
  md5: string | null;
  /** True when there is something to store on the recording row. */
  hasColumns: boolean;
}

/** Added to recording_sessions by ensureRuntimeTables and migration 008. */
export const RECORDING_DETAIL_COLUMNS = `
  ALTER TABLE recording_sessions ADD COLUMN IF NOT EXISTS station_code VARCHAR(64);
  ALTER TABLE recording_sessions ADD COLUMN IF NOT EXISTS station_name VARCHAR(200);
  ALTER TABLE recording_sessions ADD COLUMN IF NOT EXISTS time_source VARCHAR(8);
  ALTER TABLE recording_sessions ADD COLUMN IF NOT EXISTS order_items JSONB;
`;

const MAX_ITEMS = 50;

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  return text || null;
}

function cleanItems(value: unknown): OrderItemDetail[] | null {
  if (!Array.isArray(value)) return null;
  const items: OrderItemDetail[] = [];
  for (const raw of value.slice(0, MAX_ITEMS)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const sku = cleanText(item.sku, 128);
    if (!sku) continue;
    const quantity = Math.floor(Number(item.quantity));
    items.push({
      sku,
      marketplaceSku: cleanText(item.marketplaceSku, 300),
      quantity: Number.isFinite(quantity) && quantity > 0 ? Math.min(quantity, 10_000) : 1,
    });
  }
  return items.length > 0 ? items : null;
}

export function sanitizeRecordingDetails(body: Record<string, unknown> | null | undefined): RecordingDetails {
  const input = body || {};
  const stationName = cleanText(input.stationName, 200);
  const timeSource = input.timeSource === 'server' || input.timeSource === 'device' ? input.timeSource : null;
  const items = cleanItems(input.items);
  const ended = Number(input.endedAt);
  const endedAt = Number.isFinite(ended) && ended > 0 ? ended : null;
  const md5 = typeof input.md5 === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(input.md5) ? input.md5 : null;
  return {
    stationName,
    timeSource,
    items,
    endedAt,
    md5,
    hasColumns: Boolean(stationName || timeSource || items || endedAt),
  };
}

/** A recording lasts minutes: an end before its start or a day later is wrong. */
export function endedAtWithin(endedAt: number | null, startedAt: number): number | null {
  if (!endedAt || !Number.isFinite(startedAt)) return null;
  return endedAt >= startedAt && endedAt - startedAt <= 24 * 60 * 60 * 1000 ? endedAt : null;
}
