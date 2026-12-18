import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('shared upload worker lifetime', () => {
  let worker: { onmessage: ((event: MessageEvent) => void) | null; postMessage: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> };
  let WorkerMock: ReturnType<typeof vi.fn>;
  let host: typeof import('../utils/uploadWorkerHost');

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    worker = { onmessage: null, postMessage: vi.fn(), terminate: vi.fn() };
    WorkerMock = vi.fn(function MockWorkerConstructor() { return worker as unknown as Worker; });
    vi.stubGlobal('Worker', WorkerMock as unknown as typeof Worker);
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    host = await import('../utils/uploadWorkerHost');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reuses the same worker when navigation reacquires within the release grace period', async () => {
    const firstListener = () => undefined;
    const secondListener = () => undefined;
    const first = host.acquireUploadWorker(firstListener);
    host.releaseUploadWorker(firstListener);
    await vi.advanceTimersByTimeAsync(15_000);

    const second = host.acquireUploadWorker(secondListener);
    expect(second).toBe(first);
    expect(WorkerMock).toHaveBeenCalledTimes(1);
    expect(worker.terminate).not.toHaveBeenCalled();

    host.releaseUploadWorker(secondListener);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(worker.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('does not terminate while another page owns the worker, even if a listener releases twice', async () => {
    const ownerA = () => undefined;
    const ownerB = () => undefined;
    host.acquireUploadWorker(ownerA);
    host.acquireUploadWorker(ownerB);
    host.releaseUploadWorker(ownerA);
    host.releaseUploadWorker(ownerA);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(worker.terminate).not.toHaveBeenCalled();

    host.releaseUploadWorker(ownerB);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
});
