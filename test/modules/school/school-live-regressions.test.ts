import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const query = vi.fn();
vi.mock('../../../src/infrastructure/database/db.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/infrastructure/database/db.js')>()),
  getPool: () => ({ query }),
}));

import { generateJwt } from '../../../src/modules/auth/infrastructure/jwtMultiRole.js';
import { FREE_MONTHLY_LIMIT } from '../../../src/modules/plans/persistence/schema.js';
import { registerSchoolAuditRoutes } from '../../../src/modules/school/adapters/http/schoolAuditRoutes.js';
import { registerSchoolNotificationsRoutes } from '../../../src/modules/school/adapters/http/schoolNotificationsRoutes.js';
import { registerUsageRoutes } from '../../../src/modules/school/adapters/http/usageRoutes.js';
import type { Database } from '../../../src/infrastructure/database/db.js';

const SECRET = 'school-live-regression-secret';
const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000002';
const db = {} as Database;
const authorization = `Bearer ${generateJwt(
  {
    userId: USER_ID,
    email: 'admin@example.test',
    roles: ['school_admin'],
    workspaceId: WORKSPACE_ID,
  },
  { secret: SECRET, expiryDays: 1 },
)}`;

beforeEach(() => query.mockReset());

describe('school live regressions', () => {
  it('audit treats text metadata without applying JSON operators', async () => {
    query.mockImplementation(async (input: unknown) => {
      const sql = String(input ?? '');
      if (sql.includes('FROM jwt_users'))
        return {
          rows: [
            {
              roles: ['school_admin'],
              workspace_id: WORKSPACE_ID,
              suspended: false,
              session_version: 1,
            },
          ],
        };
      if (sql.includes('COUNT(*)')) return { rows: [{ total: 0 }] };
      expect(sql).not.toContain('metadata->>');
      return { rows: [] };
    });
    const app = Fastify();
    await registerSchoolAuditRoutes(app, { db, jwtSecret: SECRET });
    const response = await app.inject({
      method: 'GET',
      url: '/v1/school/audit',
      headers: { authorization },
    });
    expect(response.statusCode).toBe(200);
  });

  it('usage uses the same free monthly limit as billing', async () => {
    query.mockImplementation(async (input: unknown) => {
      const sql = String(input ?? '');
      if (sql.includes('FROM jwt_users'))
        return {
          rows: [
            {
              roles: ['school_admin'],
              workspace_id: WORKSPACE_ID,
              suspended: false,
              session_version: 1,
            },
          ],
        };
      if (sql.includes('SUM(units)')) return { rows: [{ quota_used: '0' }] };
      if (sql.includes('workspace_plans')) return { rows: [{ plan: 'free' }] };
      return { rows: [] };
    });
    const app = Fastify();
    await registerUsageRoutes(app, { db, jwtSecret: SECRET });
    const response = await app.inject({
      method: 'GET',
      url: '/v1/school/usage',
      headers: { authorization },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.quotaLimit).toBe(FREE_MONTHLY_LIMIT);
  });

  it('notifications fail closed when outbox has no workspace_id', async () => {
    query.mockImplementation(async (input: unknown) => {
      const sql = String(input ?? '');
      if (sql.includes('FROM jwt_users'))
        return {
          rows: [
            {
              roles: ['school_admin'],
              workspace_id: WORKSPACE_ID,
              suspended: false,
              session_version: 1,
            },
          ],
        };
      if (sql.includes('information_schema.tables')) return { rows: [{ exists: true }] };
      if (sql.includes('information_schema.columns')) return { rows: [{ exists: false }] };
      return { rows: [{ count: '1', id: 'global-secret' }] };
    });
    const app = Fastify();
    await registerSchoolNotificationsRoutes(app, { db, jwtSecret: SECRET });
    const response = await app.inject({
      method: 'GET',
      url: '/v1/school/notifications',
      headers: { authorization },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ data: [], meta: { total: 0 } });
    expect(
      query.mock.calls.some(
        ([sql]) =>
          String(sql).includes('FROM notification_outbox') &&
          !String(sql).includes('information_schema'),
      ),
    ).toBe(false);
  });

  it('notifications enforce suspension through database-backed JWT middleware', async () => {
    query.mockResolvedValue({
      rows: [{ roles: ['school_admin'], workspace_id: WORKSPACE_ID, suspended: true }],
    });
    const app = Fastify();
    await registerSchoolNotificationsRoutes(app, { db, jwtSecret: SECRET });
    const response = await app.inject({
      method: 'GET',
      url: '/v1/school/notifications',
      headers: { authorization },
    });
    expect(response.statusCode).not.toBe(200);
    expect(response.json().message).toContain('ditangguhkan');
    expect(query).toHaveBeenCalledTimes(1);
  });
});

it('preserves short-answer counts and review mode when saving a generation template', async () => {
  const { registerTemplateRoutes } = await import(
    '../../../src/modules/templates/adapters/http/templateRoutes.js'
  );
  query
    .mockResolvedValueOnce({
      rows: [
        {
          roles: ['school_admin'],
          workspace_id: WORKSPACE_ID,
          suspended: false,
          session_version: 1,
        },
      ],
    })
    .mockResolvedValueOnce({ rows: [{ id: 'template' }] });
  const app = Fastify();
  await registerTemplateRoutes(app, { db, jwtSecret: SECRET });
  const config = {
    questionCount: 5,
    questionTypeCounts: { short_answer: 3, essay: 2 },
    reviewMode: 'detail',
  };
  const response = await app.inject({
    method: 'POST',
    url: '/v1/templates',
    headers: { authorization },
    payload: { name: 'Latihan', config },
  });
  expect(response.statusCode).toBe(201);
  expect(JSON.parse(query.mock.calls[1]![1][3])).toMatchObject(config);
  await app.close();
});
