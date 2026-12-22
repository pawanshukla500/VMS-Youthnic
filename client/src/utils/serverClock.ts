// The difference between the server's clock and this PC's. Recordings are
// stamped with server time, so a wrong PC clock cannot misdate the evidence.
// The last value is kept for a start without a network.

const KEY = 'vms.serverClockOffsetMs';
const SAVED_AT_KEY = 'vms.serverClockSavedAt';
// A PC clock that moved this much since the last answer needs a new one.
const JUMP_MS = 30_000;
// An answer slower than this says nothing precise about the time.
const MAX_ROUND_TRIP_MS = 15_000;

let offsetMs: number | null = null;
let anchor: { wall: number; mono: number } | null = null;

function stored(): number {
  try {
    // Saved "in the future": the PC clock has been set back since, so the
    // difference no longer applies.
    if (Number(globalThis.localStorage?.getItem(SAVED_AT_KEY)) > Date.now() + 60_000) return 0;
    const value = Number(globalThis.localStorage?.getItem(KEY));
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

export function getServerClockOffsetMs(): number {
  if (offsetMs === null) offsetMs = stored();
  return offsetMs;
}

export function toServerTime(localMs: number): number {
  return localMs + getServerClockOffsetMs();
}

export function syncServerClock(serverTimeMs: unknown, sentAtMs: number, receivedAtMs: number): void {
  const server = Number(serverTimeMs);
  const roundTrip = receivedAtMs - sentAtMs;
  if (!Number.isFinite(server) || server <= 0 || roundTrip < 0 || roundTrip > MAX_ROUND_TRIP_MS) return;
  offsetMs = Math.round(server - (sentAtMs + roundTrip / 2));
  anchor = { wall: Date.now(), mono: performance.now() };
  try {
    globalThis.localStorage?.setItem(KEY, String(offsetMs));
    globalThis.localStorage?.setItem(SAVED_AT_KEY, String(Date.now()));
  } catch {
    // Private mode: the value still holds for this session.
  }
}

/** True after the PC clock was changed (or the PC slept): ask the server again. */
export function serverClockNeedsSync(): boolean {
  if (!anchor) return false;
  return Math.abs((Date.now() - anchor.wall) - (performance.now() - anchor.mono)) > JUMP_MS;
}

export function resetServerClock(): void {
  anchor = null;
  offsetMs = null;
}
