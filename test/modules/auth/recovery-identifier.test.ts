import { expect, it } from 'vitest';
import { sessionFixture } from '../../helpers/sessionFixture.js';
import { createDatabase, closeDatabase, getPool } from '../../../src/infrastructure/database/db.js';
import { AuthRecoveryService } from '../../../src/modules/auth/application/JwtAuthFlows.js';

const { userId } = sessionFixture('teacher');
it.skipIf(!process.env['DATABASE_URL'])(
  'recovers a username and an email neutrally, without disclosing the account',
  async () => {
    const db = createDatabase({ connectionString: process.env['DATABASE_URL']! });
    const pool = getPool(db)!;
    try {
      const service = new AuthRecoveryService(db, {
        appUrl: 'https://example.test',
        jwtSecret: 'test',
        jwtExpiryDays: 1,
      });
      const unknown = await service.requestRecovery('absent-' + userId);
      const username = 'qa_' + userId.slice(0, 8);
      expect(await service.requestRecovery(username.toUpperCase())).toEqual(unknown);
      expect(await service.requestRecovery(userId + '@fixture.test')).toEqual(unknown);
      const result = await pool.query(
        'SELECT count(*)::int AS n FROM password_resets WHERE user_id=$1',
        [userId],
      );
      expect(result.rows[0].n).toBe(2);
    } finally {
      await pool.query('DELETE FROM password_resets WHERE user_id=$1', [userId]);
      await closeDatabase(db);
    }
  },
);
