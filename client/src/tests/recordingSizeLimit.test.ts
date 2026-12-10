import { describe, expect, it } from 'vitest';
import {
  MAX_RECORDING_SIZE_BYTES,
  MAX_RECORDING_SIZE_MB,
  OVERSIZED_STORAGE_VIDEO_BYTES,
  OVERSIZED_STORAGE_VIDEO_MB,
  RecordingSizeMonitor,
} from '../utils/recordingSizeLimit';

describe('RecordingSizeMonitor (150 MB auto-stop)', () => {
  it('defines 150 MB recording cap and 250 MB oversized storage threshold', () => {
    expect(MAX_RECORDING_SIZE_MB).toBe(150);
    expect(MAX_RECORDING_SIZE_BYTES).toBe(150 * 1024 * 1024);
    expect(OVERSIZED_STORAGE_VIDEO_MB).toBe(250);
    expect(OVERSIZED_STORAGE_VIDEO_BYTES).toBe(250 * 1024 * 1024);
  });

  it('triggers auto-stop exactly once when cumulative chunk bytes reach 150 MB', () => {
    const monitor = new RecordingSizeMonitor();
    const fiftyMb = 50 * 1024 * 1024;

    const first = monitor.recordChunk(fiftyMb);
    expect(first).toEqual({
      totalBytes: fiftyMb,
      exceededLimit: false,
      shouldAutoStop: false,
    });

    const second = monitor.recordChunk(fiftyMb);
    expect(second).toEqual({
      totalBytes: fiftyMb * 2,
      exceededLimit: false,
      shouldAutoStop: false,
    });

    const third = monitor.recordChunk(fiftyMb);
    expect(third).toEqual({
      totalBytes: MAX_RECORDING_SIZE_BYTES,
      exceededLimit: true,
      shouldAutoStop: true,
    });
    expect(monitor.wasAutoStopped()).toBe(true);

    // Final flush chunk emitted during MediaRecorder.stop() must NOT trigger a second auto-stop.
    const fourth = monitor.recordChunk(1024 * 1024);
    expect(fourth).toEqual({
      totalBytes: MAX_RECORDING_SIZE_BYTES + 1024 * 1024,
      exceededLimit: true,
      shouldAutoStop: false,
    });
  });

  it('ignores zero, negative, or non-finite chunk sizes', () => {
    const monitor = new RecordingSizeMonitor(1000);
    expect(monitor.recordChunk(0).totalBytes).toBe(0);
    expect(monitor.recordChunk(-500).totalBytes).toBe(0);
    expect(monitor.recordChunk(Number.NaN).totalBytes).toBe(0);
    expect(monitor.wasAutoStopped()).toBe(false);
  });
});
