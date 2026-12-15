import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll } from 'vitest';
import { createDatabase, closeDatabase, getPool } from '../../src/infrastructure/database/db.js';
import { generateJwt } from '../../src/modules/auth/infrastructure/jwtMultiRole.js';

// Keep route tests on the real DB-backed authentication path.
export function sessionFixture(role: 'teacher' | 'superadmin') {
  const userId = randomUUID();
  const workspaceId = role === 'teacher' ? randomUUID() : null;
  const email = userId + '@fixture.test';
  const connectionString = process.env['DATABASE_URL'];
  if (connectionString) {
    beforeAll(async () => {
      const db = createDatabase({ connectionString });
      try {
        const pool = getPool(db)!;
        if (workspaceId)
          await pool.query("INSERT INTO tenants(id,slug,name) VALUES ($1,$2,'QA')", [
            workspaceId,
            'qa-' + workspaceId,
          ]);
        await pool.query(
          "INSERT INTO jwt_users(id,email,username,password_hash,name,roles,workspace_id) VALUES ($1,$2,$3,'disabled','Fixture',$4,$5)",
          [userId, email, 'qa_' + userId.slice(0, 8), [role], workspaceId],
        );
      } finally {
        await closeDatabase(db);
      }
    });
    afterAll(async () => {
      const db = createDatabase({ connectionString });
      try {
        const pool = getPool(db)!;
        await pool.query('DELETE FROM jwt_users WHERE id=$1', [userId]);
        if (workspaceId) await pool.query('DELETE FROM tenants WHERE id=$1', [workspaceId]);
      } finally {
        await closeDatabase(db);
      }
    });
  }
  const token = () =>
    generateJwt(
      { userId, email, roles: [role], workspaceId },
      { secret: process.env['JWT_SECRET'] ?? 'dev-secret-change-in-production', expiryDays: 1 },
    );
  return { userId, workspaceId, token };
}
