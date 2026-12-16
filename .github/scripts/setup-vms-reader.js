const { Client } = require('pg');

const rawUrl = String(process.env.OWNER_URL || '').trim().replace(/^['"]|['"]$/g, '');
const readerPw = String(process.env.VMS_READER_PASSWORD || '');

if (!rawUrl || !readerPw) {
  console.error('Missing OWNER_URL or VMS_READER_PASSWORD');
  process.exit(1);
}

const normalized = rawUrl.replace(/^postgres(?:ql)?(?:\+[A-Za-z0-9_]+)?:/i, 'postgresql:');
const parsed = new URL(normalized);
if (['localhost', '127.0.0.1', '::1'].includes(parsed.hostname.toLowerCase())) {
  parsed.hostname = 'host.docker.internal';
}
parsed.searchParams.delete('sslmode');
parsed.searchParams.delete('options');

(async () => {
  let client = new Client({
    connectionString: parsed.toString(),
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 8000,
  });
  try {
    await client.connect();
  } catch {
    await client.end().catch(() => {});
    client = new Client({
      connectionString: parsed.toString(),
      ssl: false,
      connectionTimeoutMillis: 8000,
    });
    await client.connect();
  }

  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.vms_pw', $1::text, true)", [readerPw]);
    await client.query(`
      DO $do$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vms_reader') THEN
          EXECUTE format('ALTER ROLE vms_reader WITH LOGIN PASSWORD %L', current_setting('app.vms_pw'));
        ELSE
          EXECUTE format('CREATE ROLE vms_reader WITH LOGIN PASSWORD %L', current_setting('app.vms_pw'));
        END IF;
      END
      $do$;
    `);
    await client.query('ALTER ROLE vms_reader SET default_transaction_read_only = on');
    await client.query('GRANT CONNECT ON DATABASE forward_scan TO vms_reader');
    await client.query('GRANT USAGE ON SCHEMA public TO vms_reader');
    await client.query('GRANT SELECT ON oms_orders, channels, sku_photos TO vms_reader');
    await client.query('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON oms_orders, channels, sku_photos FROM vms_reader');
    await client.query('COMMIT');

    const priv = await client.query(`
      SELECT
        COALESCE(bool_or(has_table_privilege('vms_reader', t, 'INSERT, UPDATE, DELETE, TRUNCATE')), FALSE) AS can_write,
        bool_and(has_table_privilege('vms_reader', t, 'SELECT')) AS can_read
      FROM unnest(ARRAY['oms_orders', 'channels', 'sku_photos']) AS t
    `);
    console.log('vms_reader role ready:', priv.rows[0]);
  } finally {
    await client.end().catch(() => {});
  }
})().catch((err) => {
  console.error('Failed provisioning vms_reader:', err && err.code ? err.code : '', err && err.message ? err.message : err);
  process.exit(1);
});
