// Only the additive share-link migration is part of this release. Older deployments
// used a mix of SQL and Drizzle migrations, so do not replay the entire journal.
import { readFile } from 'node:fs/promises';
import { Client } from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL required to deploy share version support');
const client = new Client({
  connectionString,
  ...(process.env.DATABASE_SSL_MODE === 'require' ? { ssl: true } : {}),
  connectionTimeoutMillis: 10000,
});
try {
  const migration = await readFile(
    new URL(
      '../src/infrastructure/database/migrations/0046_pin_share_version.sql',
      import.meta.url,
    ),
    'utf8',
  );
  await client.connect();
  await client.query('BEGIN');
  await client.query("SET LOCAL lock_timeout = '5s'");
  await client.query("SET LOCAL statement_timeout = '60s'");
  await client.query("SELECT pg_advisory_xact_lock(hashtext('lembar-share-version-0046'))");
  const result = await client.query(
    "SELECT 1 FROM pg_attribute WHERE attrelid = 'share_links'::regclass AND attname = 'assessment_version_id' AND NOT attisdropped",
  );
  if (!result.rowCount) await client.query(migration);
  await client.query('SELECT assessment_version_id FROM share_links LIMIT 0');
  await client.query('COMMIT');
  console.log('Share version migration verified');
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('Share version migration failed', error.code ?? 'database error');
  process.exitCode = 1;
} finally {
  await client.end();
}
