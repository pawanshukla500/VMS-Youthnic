import { beforeEach, describe, expect, it, vi } from 'vitest';

const { openDBMock, state } = vi.hoisted(() => ({
  openDBMock: vi.fn(),
  state: {
    records: [] as any[],
    updates: [] as any[],
  },
}));

vi.mock('idb', () => ({ openDB: openDBMock }));

import { autoResumeFailedRecordings } from '../utils/videoQueue';

function createMockCursor(records: any[]) {
  let index = 0;
  const cursor: any = {
    get value() {
      return { blob: new Blob(['video']), ...records[index] };
    },
    update: vi.fn(async (newVal: any) => {
      records[index] = { ...newVal };
      state.updates.push({ ...newVal });
    }),
    continue: vi.fn(async () => {
      index++;
      return index < records.length ? cursor : null;
    }),
  };
  return cursor;
}

const store = {
  openCursor: vi.fn(async () => {
    if (state.records.length === 0) return null;
    return createMockCursor(state.records);
  }),
};

const db = {
  transaction: vi.fn(() => ({ objectStore: () => store, done: Promise.resolve() })),
};

openDBMock.mockResolvedValue(db);

describe('autoResumeFailedRecordings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.records = [];
    state.updates = [];
  });

  it('does not let automatic force wake-ups reset exhausted attempts', async () => {
    state.records = [
      {
        id: 'rec-1',
        trackingId: 'TRK001',
        packerId: 'packer@test.com',
        organizationId: 'org-1',
        status: 'failed',
        retryCount: 8,
        nextRetryAt: Date.now() + 3_600_000,
        uploadProgress: 45,
        error: 'Network connection failed',
      },
    ];

    const resumedCount = await autoResumeFailedRecordings('packer@test.com', 'org-1', { force: true });

    expect(resumedCount).toBe(0);
    expect(state.records[0].status).toBe('failed');
    expect(state.records[0].retryCount).toBe(8);
    expect(state.records[0].error).toBe('Network connection failed');
  });

  it('respects backoff and skips failed recordings whose nextRetryAt is in the future unless forced', async () => {
    state.records = [
      {
        id: 'rec-future',
        trackingId: 'TRK-FUT',
        packerId: 'packer@test.com',
        organizationId: 'org-1',
        status: 'failed',
        retryCount: 3,
        nextRetryAt: Date.now() + 300_000,
      },
    ];

    const count = await autoResumeFailedRecordings('packer@test.com', 'org-1');
    expect(count).toBe(0);
    expect(state.records[0].status).toBe('failed');
    expect(state.records[0].retryCount).toBe(3);
  });

  it('resumes failed recordings whose backoff has elapsed while preserving retryCount', async () => {
    state.records = [
      {
        id: 'rec-elapsed',
        trackingId: 'TRK-ELAPSED',
        packerId: 'packer@test.com',
        organizationId: 'org-1',
        status: 'failed',
        retryCount: 2,
        nextRetryAt: Date.now() - 5_000,
      },
    ];

    const count = await autoResumeFailedRecordings('packer@test.com', 'org-1');
    expect(count).toBe(1);
    expect(state.records[0].status).toBe('pending');
    expect(state.records[0].retryCount).toBe(2);
    expect(state.records[0].nextRetryAt).toBeUndefined();
  });

  it('counts an interrupted upload and schedules backoff when its lease expired', async () => {
    state.records = [
      {
        id: 'rec-stuck',
        trackingId: 'TRK002',
        packerId: 'packer@test.com',
        organizationId: 'org-1',
        status: 'uploading',
        uploadLeaseUntil: Date.now() - 50_000, // expired 50 seconds ago
        uploadProgress: 60,
      },
    ];

    const resumedCount = await autoResumeFailedRecordings('packer@test.com', 'org-1');

    expect(resumedCount).toBe(1);
    expect(state.records[0].status).toBe('failed');
    expect(state.records[0].retryCount).toBe(1);
    expect(state.records[0].nextRetryAt).toBeGreaterThan(Date.now());
    expect(state.records[0].uploadLeaseUntil).toBeUndefined();
  });

  it('preserves multi-tenant boundaries by skipping records from other organizations', async () => {
    state.records = [
      {
        id: 'rec-other-org',
        trackingId: 'TRK003',
        packerId: 'packer@test.com',
        organizationId: 'org-other',
        status: 'failed',
        retryCount: 3,
      },
    ];

    const resumedCount = await autoResumeFailedRecordings('packer@test.com', 'org-1');

    expect(resumedCount).toBe(0);
    expect(state.records[0].status).toBe('failed');
    expect(state.updates).toHaveLength(0);
  });

  it('preserves operator scoping by skipping records from other packers', async () => {
    state.records = [
      {
        id: 'rec-other-user',
        trackingId: 'TRK004',
        packerId: 'other-packer@test.com',
        organizationId: 'org-1',
        status: 'failed',
        retryCount: 2,
      },
    ];

    const resumedCount = await autoResumeFailedRecordings('packer@test.com', 'org-1');

    expect(resumedCount).toBe(0);
    expect(state.records[0].status).toBe('failed');
  });

  it('does not silently assign a legacy recording to the current organization', async () => {
    state.records = [
      {
        id: 'rec-unscoped',
        trackingId: 'TRK005',
        packerId: 'packer@test.com',
        organizationId: undefined,
        status: 'failed',
        retryCount: 1,
      },
    ];

    const resumedCount = await autoResumeFailedRecordings('packer@test.com', 'org-1');

    expect(resumedCount).toBe(0);
    expect(state.records[0].status).toBe('failed');
    expect(state.records[0].organizationId).toBeUndefined();
  });

  it('does not touch active uploading recordings within a valid lease', async () => {
    state.records = [
      {
        id: 'rec-active',
        trackingId: 'TRK006',
        packerId: 'packer@test.com',
        organizationId: 'org-1',
        status: 'uploading',
        uploadLeaseUntil: Date.now() + 300_000, // active lease
        uploadProgress: 50,
      },
    ];

    const resumedCount = await autoResumeFailedRecordings('packer@test.com', 'org-1');

    expect(resumedCount).toBe(0);
    expect(state.records[0].status).toBe('uploading');
  });

  it('recovers orphaned active uploading leases when recoverOrphanedActiveLeases is true', async () => {
    state.records = [
      {
        id: 'rec-orphaned',
        trackingId: 'TRK006B',
        packerId: 'packer@test.com',
        organizationId: 'org-1',
        status: 'uploading',
        uploadLeaseUntil: Date.now() + 300_000,
        uploadProgress: 42,
      },
    ];

    const resumedCount = await autoResumeFailedRecordings('packer@test.com', 'org-1', {
      recoverOrphanedActiveLeases: true,
    });

    expect(resumedCount).toBe(1);
    expect(state.records[0].status).toBe('failed');
    expect(state.records[0].retryCount).toBe(1);
    expect(state.records[0].uploadLeaseUntil).toBeUndefined();
  });

  it('skips unscoped records when anyUser is true to avoid cross-tenant reassignment', async () => {
    state.records = [
      {
        id: 'rec-unscoped-anyuser',
        trackingId: 'TRK007',
        packerId: undefined,
        organizationId: undefined,
        status: 'failed',
        retryCount: 1,
      },
      {
        id: 'rec-scoped-anyuser',
        trackingId: 'TRK008',
        packerId: 'other@test.com',
        organizationId: 'org-1',
        status: 'failed',
        retryCount: 1,
      },
    ];

    const resumedCount = await autoResumeFailedRecordings('packer@test.com', 'org-1', { anyUser: true });

    // Only the scoped record is resumed, unscoped is skipped
    expect(resumedCount).toBe(1);
    expect(state.records[0].status).toBe('failed');
    expect(state.records[1].status).toBe('pending');
  });

  it('does not clear automatic backoff even when a legacy caller requests it', async () => {
    state.records = [
      {
        id: 'rec-waiting',
        trackingId: 'TRK009',
        packerId: 'packer@test.com',
        organizationId: 'org-1',
        status: 'failed',
        retryCount: 2,
        nextRetryAt: Date.now() + 90_000,
        error: 'Temporary outage',
      },
    ];

    const resumedCount = await autoResumeFailedRecordings('packer@test.com', 'org-1', { clearBackoff: true });
    expect(resumedCount).toBe(0);
    expect(state.records[0].status).toBe('failed');
    expect(state.records[0].nextRetryAt).toBeGreaterThan(Date.now());
    expect(state.records[0].retryCount).toBe(2);
  });

  it('never revives missing bytes on repeated wake-ups', async () => {
    state.records = [{
      id: 'missing', status: 'failed', retryCount: 0,
      packerId: 'packer@test.com', organizationId: 'org-1', blob: undefined,
      error: 'Local video file is missing or empty',
    }];
    for (let i = 0; i < 5; i++) expect(await autoResumeFailedRecordings('packer@test.com', 'org-1')).toBe(0);
    expect(state.records[0].error).toContain('missing');
  });
});
