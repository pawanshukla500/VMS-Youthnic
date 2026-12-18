// Item-count recording limit (unit-tested).
//
// Each parcel may record for (seconds per item) x (physical items under its
// tracking id). The allowance per item is set by an admin (Settings ->
// Packing) and defaults to 30 seconds: 1 item = 30 s, 2 = 60 s, 3 = 90 s,
// 5 = 150 s, 10 = 300 s. Units of the same SKU each count, across every SKU.
// A parcel whose item count is missing or unreadable is treated as 1 item.
//
// The limit is measured from the moment capture starts and is independent of
// the upload queue (an outage never extends it). The 150 MB size cap
// (recordingSizeLimit.ts) still applies on top.

export const DEFAULT_SECONDS_PER_ITEM = 30;
export const MIN_SECONDS_PER_ITEM = 5;
export const MAX_SECONDS_PER_ITEM = 600;
// Bounds a corrupt quantity (e.g. 99999) so one parcel cannot record all day.
export const MAX_COUNTED_ITEMS = 200;
export const MAX_RECORDING_LIMIT_SECONDS = 60 * 60;

/** Valid admin setting, or null for anything unusable. */
export function normalizeSecondsPerItem(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const whole = Math.floor(n);
  if (whole < MIN_SECONDS_PER_ITEM || whole > MAX_SECONDS_PER_ITEM) return null;
  return whole;
}

/**
 * Physical items in the shipment: the sum of every line's quantity. A line
 * with a missing or invalid quantity still holds at least one item. Null
 * when there are no lines at all (item count unknown).
 */
export function shipmentPieceCount(items: readonly { quantity?: unknown }[] | null | undefined): number | null {
  if (!items || items.length === 0) return null;
  const total = items.reduce<number>((sum, item) => {
    const q = Number(item?.quantity);
    return sum + (Number.isFinite(q) && q >= 1 ? Math.floor(q) : 1);
  }, 0);
  return Math.min(Math.max(total, 1), MAX_COUNTED_ITEMS);
}

/** Items used for the limit: a missing/invalid count counts as 1 item. */
export function effectiveItemCount(pieces: number | null | undefined): number {
  if (typeof pieces !== 'number' || !Number.isFinite(pieces) || pieces < 1) return 1;
  return Math.min(Math.floor(pieces), MAX_COUNTED_ITEMS);
}

/** Recording limit in seconds for a parcel. Always a positive number. */
export function maxRecordingSecondsForPieces(
  pieces: number | null | undefined,
  secondsPerItem: number = DEFAULT_SECONDS_PER_ITEM,
): number {
  const perItem = normalizeSecondsPerItem(secondsPerItem) ?? DEFAULT_SECONDS_PER_ITEM;
  return Math.min(effectiveItemCount(pieces) * perItem, MAX_RECORDING_LIMIT_SECONDS);
}

export function recordingDurationLimitReached(
  nowMs: number,
  startedAtMs: number,
  pieces: number | null | undefined,
  secondsPerItem: number = DEFAULT_SECONDS_PER_ITEM,
): boolean {
  return nowMs - startedAtMs >= maxRecordingSecondsForPieces(pieces, secondsPerItem) * 1000;
}

/** Seconds left before auto-stop (never negative). */
export function remainingRecordingSeconds(nowMs: number, startedAtMs: number, limitSeconds: number): number {
  return Math.max(0, Math.ceil(limitSeconds - (nowMs - startedAtMs) / 1000));
}
