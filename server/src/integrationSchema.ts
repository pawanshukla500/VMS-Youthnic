import { Pool } from 'pg';

export async function ensureIntegrationTables(pool: Pick<Pool, 'query'>): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS integration_api_keys (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      name VARCHAR(100) NOT NULL,
      key_hash CHAR(64) NOT NULL UNIQUE,
      key_prefix VARCHAR(20) NOT NULL,
      permissions TEXT[] NOT NULL,
      expires_at TIMESTAMPTZ,
      disabled BOOLEAN NOT NULL DEFAULT FALSE,
      revoked_at TIMESTAMPTZ,
      created_by UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used_at TIMESTAMPTZ,
      request_count BIGINT NOT NULL DEFAULT 0,
      rate_limit INTEGER NOT NULL DEFAULT 60 CHECK (rate_limit BETWEEN 1 AND 300),
      window_start TIMESTAMPTZ,
      window_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS integration_keys_org ON integration_api_keys(organization_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS integration_api_usage (
      id BIGSERIAL PRIMARY KEY,
      organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      api_key_id UUID NOT NULL REFERENCES integration_api_keys(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL,
      method VARCHAR(10) NOT NULL,
      status_code INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      request_id VARCHAR(100) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS integration_usage_org ON integration_api_usage(organization_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS integration_usage_key ON integration_api_usage(api_key_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS integration_usage_created ON integration_api_usage(created_at);
  `);
}
