// Piece-count recording limit (unit-tested).
//
// Recording starts only after the scan resolves to a verified shipment and
// its piece count is known. The limit is measured from when capture starts
// and is independent of the upload queue (an outage never extends it).
//
// Approved values: 1 piece -> 20s, 4 pieces -> 80s (1m20s), 10 pieces ->
// 213s (3m33s). No other approved timing rule exists in the repo, so every
// unlisted quantity uses the documented fallback of 20 seconds per piece.

export const RECORDING_DURATION_TABLE_SECONDS: Readonly<Record<number, number>> = {
  1: 20,
  4: 80,
  10: 213,
};

export const RECORDING_SECONDS_PER_PIECE_FALLBACK = 20;

/** Total units in the shipment (multiple units of one SKU count fully). */
export function shipmentPieceCount(items: readonly { quantity: number }[] | null | undefined): number | null {
  if (!items || items.length === 0) return null;
  const total = items.reduce((sum, item) => sum + (Number.isFinite(item?.quantity) && item.quantity > 0 ? Math.floor(item.quantity) : 0), 0);
  return total > 0 ? total : null;
}

/**
 * Maximum recording duration in seconds for a verified piece count, or
 * null when the piece count is not verified (caller then applies no
 * duration limit; the 150 MB size limit still applies).
 */
export function maxRecordingSecondsForPieces(pieces: number | null | undefined): number | null {
  if (typeof pieces !== 'number' || !Number.isFinite(pieces) || pieces < 1) return null;
  const count = Math.floor(pieces);
  return RECORDING_DURATION_TABLE_SECONDS[count] ?? count * RECORDING_SECONDS_PER_PIECE_FALLBACK;
}

export function recordingDurationLimitReached(
  nowMs: number,
  startedAtMs: number,
  pieces: number | null | undefined,
): boolean {
  const limit = maxRecordingSecondsForPieces(pieces);
  if (limit === null) return false;
  return nowMs - startedAtMs >= limit * 1000;
}
