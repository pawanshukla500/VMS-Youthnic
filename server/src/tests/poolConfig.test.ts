import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { PoolConfig } from 'pg';
import {
  buildPostgresPoolConfig,
  canUpgradeUnencryptedToTls,
  connectPoolWithSslFallback,
  guardPool,
  isUnencryptedRejectedError,
  stripSslModeFromConnectionString,
} from '../db/poolConfig';

describe('buildPostgresPoolConfig', () => {
  it('disables SSL when PGSSL_MODE is disable or false and strips sslmode query param', () => {
    const cfg = buildPostgresPoolConfig({
      DATABASE_URL: 'postgresql://u:p@postgres:5432/db?sslmode=require',
      PGSSL_MODE: 'disable',
    });
    expect(cfg.ssl).toBe(false);
    expect(cfg.connectionString).toBe('postgresql://u:p@postgres:5432/db');
  });

  it('enables non-verified TLS when PGSSL_MODE is require and strips sslmode query param', () => {
    const cfg = buildPostgresPoolConfig({
      DATABASE_URL: 'postgresql://u:p@postgres:5432/db?sslmode=disable',
      PGSSL_MODE: 'require',
    });
    expect(cfg.ssl).toEqual({ rejectUnauthorized: false });
    expect(cfg.connectionString).toBe('postgresql://u:p@postgres:5432/db');
  });

  it('enables verified TLS when PGSSL_MODE is verify-full', () => {
    const cfg = buildPostgresPoolConfig({
      DATABASE_URL: 'postgresql://u:p@postgres:5432/db',
      PGSSL_MODE: 'verify-full',
    });
    expect(cfg.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('leaves ssl undefined when PGSSL_MODE is unset and preserves query string', () => {
    const cfg = buildPostgresPoolConfig({
      DATABASE_URL: 'postgresql://u:p@localhost:5432/vms?sslmode=prefer',
    });
    expect(cfg.ssl).toBeUndefined();
    expect(cfg.connectionString).toBe('postgresql://u:p@localhost:5432/vms?sslmode=prefer');
  });

  it('supports forceNoVerifySsl override', () => {
    const cfg = buildPostgresPoolConfig(
      { DATABASE_URL: 'postgresql://u:p@postgres:5432/db', PGSSL_MODE: 'disable' },
      { forceNoVerifySsl: true }
    );
    expect(cfg.ssl).toEqual({ rejectUnauthorized: false });
  });
});

describe('stripSslModeFromConnectionString', () => {
  it('removes sslmode while preserving other query parameters', () => {
    expect(stripSslModeFromConnectionString('postgresql://u:p@host:5432/db?sslmode=disable&application_name=vms')).toBe(
      'postgresql://u:p@host:5432/db?application_name=vms'
    );
  });

  it('returns invalid URLs untouched', () => {
    expect(stripSslModeFromConnectionString('not-a-url')).toBe('not-a-url');
  });
});

describe('isUnencryptedRejectedError & canUpgradeUnencryptedToTls', () => {
  it('detects Postgres 28000 pg_hba.conf no-encryption rejection', () => {
    const err = Object.assign(
      new Error('no pg_hba.conf entry for host "172.16.4.7", user "pawanshukla", database "packing_database", no encryption'),
      { code: '28000' }
    );
    expect(isUnencryptedRejectedError(err)).toBe(true);
  });

  it('does not match SSL-on rejections, bad passwords, or network errors', () => {
    expect(
      isUnencryptedRejectedError(
        Object.assign(new Error('no pg_hba.conf entry for host "172.16.4.7", user "u", database "d", SSL encryption'), {
          code: '28000',
        })
      )
    ).toBe(false);
    expect(isUnencryptedRejectedError(Object.assign(new Error('password authentication failed'), { code: '28P01' }))).toBe(
      false
    );
    expect(isUnencryptedRejectedError(new Error('connect ECONNREFUSED'))).toBe(false);
  });

  it('allows upgrade only when TLS was not already required or CA-pinned', () => {
    expect(canUpgradeUnencryptedToTls({ PGSSL_MODE: 'disable' })).toBe(true);
    expect(canUpgradeUnencryptedToTls({ PGSSL_MODE: 'false' })).toBe(true);
    expect(canUpgradeUnencryptedToTls({})).toBe(true);
    expect(canUpgradeUnencryptedToTls({ PGSSL_MODE: 'require' })).toBe(false);
    expect(canUpgradeUnencryptedToTls({ PGSSL_MODE: 'verify-full' })).toBe(false);
    expect(canUpgradeUnencryptedToTls({ PGSSL_MODE: 'disable', PGSSL_CA_CERT: 'pem' })).toBe(false);
  });
});

describe('connectPoolWithSslFallback', () => {
  it('returns the initial pool when SELECT 1 succeeds', async () => {
    const initial = { query: vi.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] }), end: vi.fn() };
    const createPool = vi.fn();
    const result = await connectPoolWithSslFallback(initial, createPool, { PGSSL_MODE: 'require' });
    expect(result).toBe(initial);
    expect(createPool).not.toHaveBeenCalled();
  });

  it('upgrades to TLS pool and closes the rejected plaintext pool on 28000 no encryption', async () => {
    const hbaErr = Object.assign(
      new Error('no pg_hba.conf entry for host "172.16.4.7", user "pawanshukla", database "packing_database", no encryption'),
      { code: '28000' }
    );
    const initial = { query: vi.fn().mockRejectedValue(hbaErr), end: vi.fn().mockResolvedValue(undefined) };
    const tlsPool = { query: vi.fn().mockResolvedValue({ rows: [] }), end: vi.fn().mockResolvedValue(undefined) };
    const configs: PoolConfig[] = [];
    const createPool = vi.fn((cfg: PoolConfig) => {
      configs.push(cfg);
      return tlsPool;
    });
    const warn = vi.fn();

    const result = await connectPoolWithSslFallback(
      initial,
      createPool,
      { DATABASE_URL: 'postgresql://u:p@postgres:5432/db', PGSSL_MODE: 'disable' },
      { warn }
    );

    expect(result).toBe(tlsPool);
    expect(initial.end).toHaveBeenCalledOnce();
    expect(configs[0]?.ssl).toEqual({ rejectUnauthorized: false });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('closes the TLS pool and rethrows if the TLS retry also fails', async () => {
    const hbaErr = Object.assign(
      new Error('no pg_hba.conf entry for host "172.16.4.7", user "pawanshukla", database "packing_database", no encryption'),
      { code: '28000' }
    );
    const sslErr = Object.assign(
      new Error('no pg_hba.conf entry for host "172.16.4.7", user "pawanshukla", database "packing_database", SSL encryption'),
      { code: '28000' }
    );
    const initial = { query: vi.fn().mockRejectedValue(hbaErr), end: vi.fn().mockResolvedValue(undefined) };
    const tlsPool = { query: vi.fn().mockRejectedValue(sslErr), end: vi.fn().mockResolvedValue(undefined) };

    await expect(
      connectPoolWithSslFallback(
        initial,
        () => tlsPool,
        { DATABASE_URL: 'postgresql://u:p@postgres:5432/db', PGSSL_MODE: 'disable' },
        { warn: vi.fn() }
      )
    ).rejects.toThrow(/SSL encryption/);
    expect(tlsPool.end).toHaveBeenCalledOnce();
  });

  it('rethrows without retrying when PGSSL_MODE is verify-full or error is non-SSL', async () => {
    const authErr = Object.assign(new Error('password authentication failed'), { code: '28P01' });
    const initial = { query: vi.fn().mockRejectedValue(authErr), end: vi.fn() };
    const createPool = vi.fn();

    await expect(
      connectPoolWithSslFallback(initial, createPool, { PGSSL_MODE: 'disable' })
    ).rejects.toThrow(/password authentication failed/);
    expect(createPool).not.toHaveBeenCalled();
  });
});

describe('guardPool', () => {
  const dropped = new Error('terminating connection due to administrator command');

  it('survives a connection dropped while idle or while a request holds it', () => {
    const logger = { warn: vi.fn() };
    const pool = guardPool(new EventEmitter() as never, logger) as unknown as EventEmitter;
    const client = new EventEmitter();
    // Without a listener EventEmitter throws, which is what killed the API.
    expect(() => new EventEmitter().emit('error', dropped)).toThrow(dropped);

    pool.emit('connect', client);
    expect(() => client.emit('error', dropped)).not.toThrow();
    expect(() => pool.emit('error', dropped)).not.toThrow();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
