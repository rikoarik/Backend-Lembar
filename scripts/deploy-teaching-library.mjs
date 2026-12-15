import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
if (!process.env.DATABASE_URL) throw Error('DATABASE_URL required');
const db = new Client({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 10000,
  ...(process.env.DATABASE_SSL_MODE === 'require' ? { ssl: true } : {}),
});
await db.connect();
try {
  await db.query('BEGIN');
  await db.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s'");
  await db.query("SELECT pg_advisory_xact_lock(hashtext('forma-teaching-library'))");
  for (const [name, marker] of [
    ['0047_teaching_library', 'teaching_library'],
    ['0048_curriculum_structure', 'catalog_nodes'],
  ]) {
    const { rows } = await db.query('SELECT to_regclass($1) AS marker', [marker]);
    if (!rows[0].marker)
      await db.query(
        await readFile(
          new URL('../src/infrastructure/database/migrations/' + name + '.sql', import.meta.url),
          'utf8',
        ),
      );
  }
  await db.query(
    'SELECT l.revision,h.content,s.item_id,u.job_id,p.curriculum,t.active,n.position,g.level_node,g.level_label,m.details,m.archived,o.archived FROM teaching_library l, teaching_history h, teaching_stars s, teaching_usage u, teaching_preferences p, teaching_terms t, catalog_nodes n, grades g, materials m, outcomes o LIMIT 0',
  );
  await db.query('COMMIT');
  console.log('Teaching library migrations 0047 and 0048 verified');
} catch (error) {
  await db.query('ROLLBACK').catch(() => {});
  console.error('Teaching library migration failed', error.code);
  process.exitCode = 1;
} finally {
  await db.end();
}
