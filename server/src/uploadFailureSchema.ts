// Metadata-only ledger, independent of the transient queue and recording rows.
export const UPLOAD_FAILURE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS video_upload_failures (
    recording_id UUID NOT NULL,
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    operator_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id UUID NOT NULL,
    attempt_generation BIGINT NOT NULL,
    failure_count INTEGER NOT NULL,
    failed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    details JSONB NOT NULL,
    PRIMARY KEY (recording_id, device_id, attempt_generation, failure_count)
  );
  CREATE INDEX IF NOT EXISTS idx_video_upload_failures_owner
    ON video_upload_failures (organization_id, operator_user_id, failed_at DESC);
  INSERT INTO video_upload_failures (
    recording_id, organization_id, operator_user_id, device_id,
    attempt_generation, failure_count, failed_at, details
  )
  SELECT recording_id, organization_id, operator_user_id, device_id,
         upload_attempt_generation, retry_count, updated_at,
         jsonb_build_object('trackingId', tracking_id, 'orderId', order_id,
           'marketplace', marketplace, 'sizeBytes', size_bytes,
           'recordedAt', recorded_at, 'progress', progress_percent,
           'error', last_error, 'terminal', retry_count >= 3)
  FROM video_upload_queue_status WHERE status = 'failed'
  ON CONFLICT DO NOTHING;
`;
