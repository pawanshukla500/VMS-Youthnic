// Recording size guard for packing stations.
//
// Why 150 MB: normal parcel packing videos are 15-60 seconds (~7-30 MB at
// 1080p / 4 Mbps). When an operator scans a label and walks away without
// pressing Stop, the camera could otherwise record indefinitely (250 MB+).
// Auto-stopping at 150 MB finalizes the MP4 cleanly and hands it straight to
// the upload queue while preserving tracking/order metadata.

export const MAX_RECORDING_SIZE_MB = 150;
export const MAX_RECORDING_SIZE_BYTES = MAX_RECORDING_SIZE_MB * 1024 * 1024;

export const OVERSIZED_STORAGE_VIDEO_MB = 250;
export const OVERSIZED_STORAGE_VIDEO_BYTES = OVERSIZED_STORAGE_VIDEO_MB * 1024 * 1024;

export interface RecordingChunkEvaluation {
  totalBytes: number;
  exceededLimit: boolean;
  shouldAutoStop: boolean;
}

export class RecordingSizeMonitor {
  private totalBytes = 0;
  private autoStopTriggered = false;
  private readonly maxBytes: number;

  constructor(maxBytes: number = MAX_RECORDING_SIZE_BYTES) {
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.floor(maxBytes)
      : MAX_RECORDING_SIZE_BYTES;
  }

  recordChunk(chunkBytes: number): RecordingChunkEvaluation {
    const safeBytes = Number.isFinite(chunkBytes) && chunkBytes > 0
      ? Math.floor(chunkBytes)
      : 0;
    this.totalBytes += safeBytes;
    const exceededLimit = this.totalBytes >= this.maxBytes;
    const shouldAutoStop = exceededLimit && !this.autoStopTriggered;
    if (shouldAutoStop) {
      this.autoStopTriggered = true;
    }
    return {
      totalBytes: this.totalBytes,
      exceededLimit,
      shouldAutoStop,
    };
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  getMaxBytes(): number {
    return this.maxBytes;
  }

  wasAutoStopped(): boolean {
    return this.autoStopTriggered;
  }
}
