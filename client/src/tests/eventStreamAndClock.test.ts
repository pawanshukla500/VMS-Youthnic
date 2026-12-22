import { afterEach, describe, expect, it, vi } from 'vitest';

const authFetch = vi.fn();
vi.mock('../utils/authFetch', () => ({ authFetch: (...args: unknown[]) => authFetch(...args) }));

import { openEventStream } from '../utils/eventStream';
import { getServerClockOffsetMs, resetServerClock, serverClockNeedsSync, syncServerClock } from '../utils/serverClock';

const reply = (...events: unknown[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { status: 200 });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  authFetch.mockReset();
  resetServerClock();
});

describe('live event stream', () => {
  it('reconnects after a dropped connection', async () => {
    vi.useFakeTimers();
    authFetch.mockImplementation(async () => reply({ type: 'snapshot' }));
    const close = openEventStream('/x', () => undefined);
    await vi.advanceTimersByTimeAsync(1100);
    expect(authFetch.mock.calls.length).toBe(2);
    close();
  });

  it.each(['error', 'ended'])('stops when the server says "%s"', async (type) => {
    vi.useFakeTimers();
    authFetch.mockImplementation(async () => reply({ type, error: 'no' }));
    const seen: unknown[] = [];
    const close = openEventStream('/x', (message) => seen.push(message));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(seen).toEqual([{ type, error: 'no' }]);
    expect(authFetch).toHaveBeenCalledTimes(1);
    close();
  });
});

describe('server clock', () => {
  const storage = () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
  };

  it('asks for a new answer after the PC clock jumps', () => {
    storage();
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    syncServerClock(now + 5000, now, now);
    expect(serverClockNeedsSync()).toBe(false);
    now += 3_600_000;
    expect(serverClockNeedsSync()).toBe(true);
  });

  it('drops a saved difference once the PC clock has been set back', () => {
    storage();
    let now = 10_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    syncServerClock(now - 3_600_000, now, now); // PC one hour fast
    resetServerClock(); // app restarted
    expect(getServerClockOffsetMs()).toBe(-3_600_000);
    resetServerClock();
    now -= 3_600_000; // Windows corrected the clock
    expect(getServerClockOffsetMs()).toBe(0);
  });
});
