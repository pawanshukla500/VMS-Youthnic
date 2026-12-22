-- Station evidence details and live monitoring (mirrors ensureRuntimeTables).
ALTER TABLE recording_sessions ADD COLUMN IF NOT EXISTS station_code VARCHAR(64);
ALTER TABLE recording_sessions ADD COLUMN IF NOT EXISTS station_name VARCHAR(200);
ALTER TABLE recording_sessions ADD COLUMN IF NOT EXISTS time_source VARCHAR(8);
ALTER TABLE recording_sessions ADD COLUMN IF NOT EXISTS order_items JSONB;

CREATE TABLE IF NOT EXISTS station_devices (
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  device_id UUID NOT NULL,
  operator_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  operator_email TEXT,
  status JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  PRIMARY KEY (organization_id, device_id)
);
CREATE TABLE IF NOT EXISTS station_events (
  id BIGSERIAL PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  device_id UUID NOT NULL,
  level VARCHAR(8) NOT NULL,
  message TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS station_events_device_idx ON station_events (organization_id, device_id, id DESC);
