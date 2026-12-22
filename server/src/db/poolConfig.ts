import fs from 'fs';
import type { Pool, PoolConfig } from 'pg';

const DEFAULT_DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/vms';

export interface PostgresPoolBuildOptions {
  /** Override TLS mode to `{ rejectUnauthorized: false }` when pg_hba.conf rejects unencrypted connections. */
  forceNoVerifySsl?: boolean;
}

function sslConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  options?: PostgresPoolBuildOptions
): PoolConfig['ssl'] | undefined {
  if (options?.forceNoVerifySsl) {
    return { rejectUnauthorized: false };
  }

  const sslMode = (env.PGSSL_MODE || env.PGSSLMODE || '').toLowerCase().trim();
  const caPath = env.PGSSL_CA_CERT_PATH;
  const caCert = env.PGSSL_CA_CERT;

  if (sslMode === 'disable' || sslMode === 'false') {
    return false;
  }

  if (caCert || caPath) {
    return {
      rejectUnauthorized: true,
      ca: caCert || fs.readFileSync(caPath as string, 'utf8'),
    };
  }

  if (sslMode === 'require' || sslMode === 'true') {
    return { rejectUnauthorized: false };
  }

  if (sslMode === 'verify-full') {
    return { rejectUnauthorized: true };
  }

  return undefined;
}

/**
 * Strip `?sslmode=...` from a Postgres connection string when an explicit `ssl`
 * option is supplied so `pg-connection-string` cannot silently override `PGSSL_MODE`.
 */
export function stripSslModeFromConnectionString(connectionString: string): string {
  try {
    const parsed = new URL(connectionString);
    if (!parsed.searchParams.has('sslmode')) return connectionString;
    parsed.searchParams.delete('sslmode');
    return parsed.toString();
  } catch {
    return connectionString;
  }
}

export function buildPostgresPoolConfig(
  env: Record<string, string | undefined> = process.env,
  options?: PostgresPoolBuildOptions
): PoolConfig {
  const ssl = sslConfigFromEnv(env, options);
  const rawConnectionString = env.DATABASE_URL || DEFAULT_DATABASE_URL;
  const connectionString =
    ssl !== undefined ? stripSslModeFromConnectionString(rawConnectionString) : rawConnectionString;

  return {
    connectionString,
    max: Number(env.PG_POOL_MAX || 10),
    idleTimeoutMillis: Number(env.PG_IDLE_TIMEOUT_MS || 30000),
    connectionTimeoutMillis: Number(env.PG_CONNECTION_TIMEOUT_MS || 10000),
    ...(ssl !== undefined ? { ssl } : {}),
  };
}

/**
 * A dropped PostgreSQL connection (database restart, upgrade, network cut) is
 * reported as an 'error' event: on the pool while the client is idle, on the
 * client while it is checked out. With no listener either one kills the API.
 * The failed query still rejects, so requests answer with an error and the
 * pool opens a fresh connection for the next one.
 */
export function guardPool<T extends Pick<Pool, 'on'>>(pool: T, logger: Pick<Console, 'warn'> = console): T {
  const report = (err: Error) => logger.warn(`[db] connection lost: ${err.message}`);
  pool.on('error', report);
  pool.on('connect', (client) => { client.on('error', report); });
  return pool;
}

/**
 * True when PostgreSQL rejected a plaintext startup packet via `pg_hba.conf`
 * (`28000: no pg_hba.conf entry for host ..., no encryption`).
 */
export function isUnencryptedRejectedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: unknown; message?: unknown };
  if (record.code !== '28000') return false;
  const message = typeof record.message === 'string' ? record.message : '';
  return /no pg_hba\.conf entry/i.test(message) && /no encryption/i.test(message);
}

/**
 * Only upgrade to unverified TLS when the env did NOT already request TLS or CA verification
 * (i.e. `PGSSL_MODE` is `disable`, `false`, unset, or unrecognized).
 */
export function canUpgradeUnencryptedToTls(env: Record<string, string | undefined> = process.env): boolean {
  if (env.PGSSL_CA_CERT || env.PGSSL_CA_CERT_PATH) return false;
  const sslMode = (env.PGSSL_MODE || env.PGSSLMODE || '').toLowerCase().trim();
  return sslMode !== 'require' && sslMode !== 'true' && sslMode !== 'verify-full';
}

/**
 * Probe the initial pool at startup; if `pg_hba.conf` rejects unencrypted connections
 * and the current configuration disabled/omitted TLS, recreate the pool with TLS
 * (`rejectUnauthorized: false`) and verify the connection.
 */
export async function connectPoolWithSslFallback<T extends Pick<Pool, 'query' | 'end'>>(
  initialPool: T,
  createPool: (config: PoolConfig) => T,
  env: Record<string, string | undefined> = process.env,
  logger: Pick<Console, 'warn'> = console
): Promise<T> {
  try {
    await initialPool.query('SELECT 1');
    return initialPool;
  } catch (err) {
    if (!isUnencryptedRejectedError(err) || !canUpgradeUnencryptedToTls(env)) {
      throw err;
    }
    logger.warn(
      '[db] PostgreSQL rejected unencrypted connection (pg_hba.conf); retrying with TLS (rejectUnauthorized: false). Update PGSSL_MODE=require.'
    );
    await initialPool.end().catch(() => {});
    const tlsPool = createPool(buildPostgresPoolConfig(env, { forceNoVerifySsl: true }));
    try {
      await tlsPool.query('SELECT 1');
      return tlsPool;
    } catch (tlsErr) {
      await tlsPool.end().catch(() => {});
      throw tlsErr;
    }
  }
}
