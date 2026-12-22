import { isRefusedUpload } from './scanBlock';

export type UploadQueueStatus = 'pending' | 'uploading' | 'failed' | 'completed';

const INITIAL_RETRY_DELAY_MS = 10_000;
const MAX_RETRY_BASE_DELAY_MS = 5 * 60_000;
const RETRY_JITTER_RATIO = 0.2;
// The 20% upper jitter on the five-minute base is the longest scheduled wait.
export const MAX_RETRY_DELAY_MS = 6 * 60_000;
export const UPLOAD_LEASE_MS = 10 * 60_000;
export const MAX_UPLOAD_ATTEMPTS = 3;

export interface UploadClaimState {
  status: UploadQueueStatus | 'completed';
  retryCount: number;
  uploadProgress: number;
  nextRetryAt?: number;
  uploadLeaseUntil?: number;
  uploadLeaseGeneration?: number;
  error?: string;
  failedAt?: number;
  failureHistory?: { at: number; attempt: number; error: string }[];
}

export interface UploadLeaseState {
  status: UploadQueueStatus | 'completed';
  uploadLeaseUntil?: number;
  uploadLeaseGeneration?: number;
}

export function ownsUploadLease(record: UploadLeaseState, generation: number, now = Date.now()): boolean {
  return Number.isSafeInteger(generation)
    && Number.isSafeInteger(record.uploadLeaseGeneration)
    && record.uploadLeaseGeneration === generation
    && record.status === 'uploading'
    && Number.isFinite(record.uploadLeaseUntil)
    && Number(record.uploadLeaseUntil) > now;
}

function nextUploadLeaseGeneration(current?: number): number {
  const generation = Number.isSafeInteger(current) && Number(current) >= 0 ? Number(current) : 0;
  if (generation >= Number.MAX_SAFE_INTEGER) throw new Error('Upload lease generation exhausted');
  return generation + 1;
}

export function isUsableVideoBlob(value: unknown): value is Blob {
  return typeof Blob !== 'undefined' && value instanceof Blob && value.size > 0;
}

export type UploadClaimPlan = {
  kind: 'claim' | 'blocked' | 'retry-scheduled';
  changes: Partial<UploadClaimState>;
};

/** Pure state transition used inside an IndexedDB readwrite claim transaction. */
export function planUploadClaim(record: UploadClaimState, now = Date.now(), random = Math.random): UploadClaimPlan {
  if (record.status === 'completed') return { kind: 'blocked', changes: {} };

  if (record.status === 'uploading') {
    if (Number.isFinite(record.uploadLeaseUntil) && Number(record.uploadLeaseUntil) > now) {
      return { kind: 'blocked', changes: {} };
    }
    return {
      kind: 'retry-scheduled',
      changes: planUploadFailure(record, 'Previous upload was interrupted', now, random),
    };
  }

  if (!shouldAutoRetry(record.status, record.retryCount, record.nextRetryAt, now, record.uploadLeaseUntil)) {
    return { kind: 'blocked', changes: {} };
  }

  return {
    kind: 'claim',
    changes: {
      status: 'uploading',
      uploadProgress: 0,
      uploadLeaseUntil: now + UPLOAD_LEASE_MS,
      uploadLeaseGeneration: nextUploadLeaseGeneration(record.uploadLeaseGeneration),
      nextRetryAt: undefined,
    },
  };
}

// Failures that say nothing about the recording: the server or the line was
// down. A rejection (4xx, bad file, missing bytes) never matches.
const CONNECTIVITY_ERROR = /failed to fetch|network|timed? ?out|stalled|offline|disconnected|interrupted|ECONN|retry-limit-exceeded|HTTP (502|503|504)|status (502|503|504)/i;

export function isConnectivityFailure(error: unknown): boolean {
  return typeof error === 'string' && CONNECTIVITY_ERROR.test(error);
}

// Without a seen outage, a connectivity failure is tried again this much later
// (the storage host can be unreachable while the API still answers).
export const CONNECTIVITY_REVIVE_AFTER_MS = 10 * 60_000;

/** Exponential delay with bounded jitter between the permitted attempts. */
export function getRetryDelayMs(retryCount: number, random = Math.random): number {
  const attemptIndex = Math.max(0, Math.floor(Number(retryCount) || 0) - 1);
  const base = Math.min(INITIAL_RETRY_DELAY_MS * (2 ** Math.min(attemptIndex, 10)), MAX_RETRY_BASE_DELAY_MS);
  const sample = Number(random());
  const unit = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  const jitter = 1 - RETRY_JITTER_RATIO + (2 * RETRY_JITTER_RATIO * unit);
  return Math.min(MAX_RETRY_DELAY_MS, Math.round(base * jitter));
}

export function getNextRetryState(retryCount: number, now = Date.now(), random = Math.random): { retryCount: number; nextRetryAt: number } {
  const nextCount = Math.max(0, Math.floor(Number(retryCount) || 0)) + 1;
  return { retryCount: nextCount, nextRetryAt: now + getRetryDelayMs(nextCount, random) };
}

export function planUploadFailure(record: UploadClaimState, error: string, now = Date.now(), random = Math.random): Partial<UploadClaimState> {
  const retry = getNextRetryState(record.retryCount || 0, now, random);
  // A refusal is final: the video stays on this computer for review.
  if (isRefusedUpload(error)) retry.retryCount = Math.max(retry.retryCount, MAX_UPLOAD_ATTEMPTS);
  return {
    status: 'failed',
    retryCount: retry.retryCount,
    nextRetryAt: retry.retryCount < MAX_UPLOAD_ATTEMPTS ? retry.nextRetryAt : undefined,
    uploadLeaseUntil: undefined,
    error,
    failedAt: now,
    failureHistory: [...(record.failureHistory || []), { at: now, attempt: retry.retryCount, error }].slice(-30),
  };
}

export interface RetryQueueRecordState {
  status: UploadQueueStatus | 'completed';
  retryCount: number;
  uploadProgress: number;
  nextRetryAt?: number;
  uploadLeaseUntil?: number;
  uploadLeaseGeneration?: number;
  error?: string;
}

export interface AdminRetryCommandState extends RetryQueueRecordState {
  blob?: unknown;
  lastAppliedRetryCommandId?: string;
}

export type AdminRetryRecord<T extends RetryQueueRecordState> = Omit<
  T,
  'status' | 'retryCount' | 'uploadProgress' | 'nextRetryAt' | 'uploadLeaseUntil' | 'error'
> & {
  status: 'pending';
  retryCount: 0;
  uploadProgress: 0;
  nextRetryAt?: undefined;
  uploadLeaseUntil?: undefined;
  error?: undefined;
};

/** Reset metadata for an admin-requested retry without touching the local blob. */
export function resetForAdminRetry<T extends RetryQueueRecordState>(record: T): AdminRetryRecord<T> | null {
  if (record.status === 'completed') return null;
  return {
    ...record,
    status: 'pending',
    retryCount: 0,
    uploadProgress: 0,
    nextRetryAt: undefined,
    uploadLeaseUntil: undefined,
    error: undefined,
  };
}

/** Apply a retry command only once even when server delivery is retried after an ack timeout. */
export function planAdminRetryCommand(record: AdminRetryCommandState, commandId: string, now = Date.now()): {
  available: boolean;
  applied: boolean;
  changes: Partial<AdminRetryCommandState>;
} {
  if (record.status === 'completed') return { available: false, applied: false, changes: {} };
  if (!isUsableVideoBlob(record.blob)) return { available: false, applied: false, changes: {} };
  if (record.status === 'uploading' && Number.isFinite(record.uploadLeaseUntil) && Number(record.uploadLeaseUntil) > now) {
    return { available: true, applied: false, changes: {} };
  }
  if (record.lastAppliedRetryCommandId === commandId) return { available: true, applied: false, changes: {} };
  return {
    available: true,
    applied: true,
    changes: {
      status: 'pending',
      retryCount: 0,
      uploadProgress: 0,
      nextRetryAt: undefined,
      uploadLeaseUntil: undefined,
      error: undefined,
      lastAppliedRetryCommandId: commandId,
    },
  };
}

/** Whether a local row is eligible for another automatic attempt right now. */
export function shouldAutoRetry(
  status: UploadQueueStatus,
  retryCount: number,
  nextRetryAt?: number,
  now = Date.now(),
  uploadLeaseUntil?: number,
): boolean {
  if (status === 'completed') return false;
  if (status === 'uploading') {
    // Legacy uploading rows have no lease and are recovered transactionally.
    return !Number.isFinite(uploadLeaseUntil) || Number(uploadLeaseUntil) <= now;
  }
  if (retryCount >= MAX_UPLOAD_ATTEMPTS) return false;
  if (status === 'pending') return true;
  // Legacy failed rows have no persisted deadline and are eligible immediately.
  return !Number.isFinite(nextRetryAt) || Number(nextRetryAt) <= now;
}

export interface FifoCandidateRecord {
  id?: string;
  status: UploadQueueStatus | 'completed';
  timestamp: number;
  retryCount?: number;
  nextRetryAt?: number;
  uploadLeaseUntil?: number;
  blob?: unknown;
}

export type FifoSelection<T extends FifoCandidateRecord> =
  | { kind: 'ready'; record: T }
  | { kind: 'wait'; waitMs: number; head: T }
  | { kind: 'empty' };

/**
 * Oldest eligible recording first. Failed/missing rows remain saved for review,
 * but cannot hold healthy recordings behind a backoff or a terminal failure.
 */
export function selectNextFifoRecord<T extends FifoCandidateRecord>(
  oldestFirst: T[],
  now = Date.now(),
): FifoSelection<T> {
  const incomplete = oldestFirst.filter((record) => record.status !== 'completed'
    && (record.status === 'uploading' || (record.retryCount || 0) < MAX_UPLOAD_ATTEMPTS)
    && (!('blob' in record) || isUsableVideoBlob(record.blob)));
  if (incomplete.length === 0) return { kind: 'empty' };

  let waiting: Extract<FifoSelection<T>, { kind: 'wait' }> | undefined;
  for (const head of incomplete) {
    if (head.status === 'uploading' && Number(head.uploadLeaseUntil) > now) {
      // Another tab owns this device's upload slot. Do not duplicate its work.
      return {
        kind: 'wait',
        waitMs: Math.min(30_000, Math.max(50, Number(head.uploadLeaseUntil) - now)),
        head,
      };
    }

    if (shouldAutoRetry(head.status, head.retryCount || 0, head.nextRetryAt, now, head.uploadLeaseUntil)) {
      return { kind: 'ready', record: head };
    }

    const waitMs = Number.isFinite(head.nextRetryAt)
      ? Math.max(50, Number(head.nextRetryAt) - now)
      : 15_000;
    if (!waiting || waitMs < waiting.waitMs) waiting = { kind: 'wait', waitMs, head };
  }
  return waiting || { kind: 'empty' };
}
