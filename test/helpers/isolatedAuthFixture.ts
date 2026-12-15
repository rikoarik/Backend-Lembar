import { randomUUID } from 'node:crypto';
import { closeDatabase, createDatabase, getPool, type Database } from '../../src/infrastructure/database/db.js';
import type { UserRole } from '../../src/modules/auth/persistence/jwtUsersSchema.js';

/** Fixtures may only write to the disposable test database, never a hosted DB. */
export function assertIsolatedTestDb(): void {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (
    process.env.NODE_ENV !== 'test' ||
    url.hostname !== '127.0.0.1' ||
    url.port !== '55432' ||
    url.pathname !== '/lembar_test' ||
    url.username !== 'lembar_test'
  ) throw new Error('Auth fixture requires the isolated lembar_test database');
}

export async function seedAuthFixture(
  db: Database,
  userId: string,
  role: UserRole,
  workspaceId: string | null,
): Promise<void> {
  assertIsolatedTestDb();
  const pool = getPool(db);
  if (!pool) throw new Error('Missing fixture database pool');
  if (workspaceId) {
    await pool.query(
      'INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING',
      [workspaceId, 'qa-' + workspaceId, 'QA workspace'],
    );
  }
  await pool.query(
    `INSERT INTO jwt_users (id, email, username, name, roles, workspace_id, session_version)
     VALUES ($1, $2, $3, $4, ARRAY[$5]::text[], $6, 1)
     ON CONFLICT (id) DO NOTHING`,
    [userId, userId + '@qa.example.invalid', 'qa_' + userId, 'QA user', role, workspaceId],
  );
}

export async function seedUploadFixture(userId: string, workspaceId: string): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  assertIsolatedTestDb();
  const db = createDatabase({ connectionString: process.env.DATABASE_URL });
  try {
    await seedAuthFixture(db, userId, 'teacher', workspaceId);
  } finally {
    await closeDatabase(db);
  }
}
