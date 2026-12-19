import { isUsableVideoBlob, MAX_UPLOAD_ATTEMPTS } from './uploadRetryPolicy';

type QueueRow = { status: string; retryCount: number; blob?: Blob };

export function isTerminalUploadFailure(row: QueueRow): boolean {
  return row.status === 'failed' && (row.retryCount >= MAX_UPLOAD_ATTEMPTS || !isUsableVideoBlob(row.blob));
}

export function isUploadRetryWaiting(row: QueueRow): boolean {
  return row.status === 'failed' && !isTerminalUploadFailure(row);
}
