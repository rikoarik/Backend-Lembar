import { it, expect } from 'vitest';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { createDatabase, getPool, closeDatabase } from '../../../src/infrastructure/database/db.js';
import { registerCatalogRoutes } from '../../../src/modules/catalog/adapters/http/catalogRoutes.js';
import { teachingRoutes } from '../../../src/modules/school/adapters/http/teachingRoutes.js';
import { generateJwt } from '../../../src/modules/auth/infrastructure/jwtMultiRole.js';
import type { UserRole } from '../../../src/modules/auth/persistence/jwtUsersSchema.js';

it.skipIf(!process.env.DATABASE_URL)(
  'isolates teaching materials and publishes official topics to the generator',
  async () => {
    const db = createDatabase({ connectionString: process.env.DATABASE_URL! }),
      pool = getPool(db)!,
      app = Fastify(),
      jwtSecret = randomUUID();
    const workspace = randomUUID(),
      other = randomUUID();
    try {
      await registerCatalogRoutes(app, { db, jwtSecret });
      teachingRoutes(app, { db, jwtSecret });
      for (const id of [workspace, other])
        await pool.query("INSERT INTO tenants(id,slug,name) VALUES($1,$2,'Teaching test')", [
          id,
          id,
        ]);
      async function actor(role: UserRole, workspaceId = workspace) {
        const userId = randomUUID(),
          email = userId + '@example.invalid',
          roles = [role];
        await pool.query(
          "INSERT INTO jwt_users(id,email,username,name,password_hash,roles,workspace_id) VALUES($1,$2,substring($2,1,20),'Test','-', $3,$4)",
          [userId, email, roles, workspaceId],
        );
        const token = generateJwt(
          { userId, email, roles, workspaceId },
          { secret: jwtSecret, expiryDays: 1 },
        );
        return async (url: string, payload?: Record<string, unknown>, status = 200) => {
          const result = await app.inject({
            url,
            method: payload ? 'POST' : 'GET',
            headers: { authorization: 'Bearer ' + token },
            ...(payload ? { payload } : {}),
          });
          expect(result.statusCode, result.body.slice(0, 300)).toBe(status);
          return result.json().data;
        };
      }
      const teacher = await actor('teacher'),
        admin = await actor('school_admin'),
        outsider = await actor('teacher', other),
        ops = await actor('superadmin');
      const path = '/v1/school/materials';
      await teacher(path, { action: 'curriculum', content: 'Kurikulum Merdeka' }, 403);
      await admin(path, { action: 'curriculum', content: 'Kurikulum Merdeka' });
      const row = await teacher(path, {
        action: 'save',
        content: { title: 'Satu', text: 'Bahan', grade: '1', subject: 'IPA' },
      });
      expect(await admin(path)).toEqual([]);
      await teacher(path, { ...row, action: 'approve' }, 403);
      const pending = await teacher(path, { ...row, action: 'submit' });
      expect((await admin(path))[0].state).toBe('pending');
      await admin(path, { ...row, action: 'approve' }, 409);
      await admin(path, { ...pending, action: 'approve' });
      expect(await outsider(path)).toEqual([]);
      expect((await teacher(path + '?history=' + row.id)).length).toBe(3);
      const base = '/v1/admin/catalog/',
        gradeId = 'official-grade-sd-mi-1';
      const term = { schoolYear: '2026/2027', semester: '1' };
      await teacher(path, { action: 'term', content: term }, 403);
      await admin(path, { action: 'term', content: term });
      await admin(path, { action: 'term', content: { ...term, semester: '2' } });
      expect(
        (
          await pool.query('select semester from teaching_terms where workspace_id=$1 and active', [
            workspace,
          ])
        ).rows,
      ).toEqual([{ semester: '2' }]);
      const structure = base + 'structure';
      await ops(structure, { action: 'save', scope: 'levels', label: 'Khusus' });
      const level = (await ops(structure + '?scope=levels'))[0];
      const custom = await ops(base + 'grades', { label: 'Kelas 5', jenjang: 'Khusus' }, 201);
      await ops(structure, { action: 'remove', scope: 'levels', id: level.id }, 400);
      expect(
        (await ops(base + 'grades')).find((g: { id: string }) => g.id === custom.id).jenjang,
      ).toBe('Khusus');
      const subject = await ops(
        base + 'subjects',
        { gradeId: custom.id, label: 'Mapel baru' },
        201,
      );
      const outcome = await ops(base + 'outcomes', {
        subjectId: subject.id,
        code: '1',
        text: 'Bisa',
      });
      await ops(
        base + 'materials',
        {
          code: '1',
          outcomeId: outcome.id,
          title: 'Uji',
          kind: 'lesson',
          sourceRights: 'license:internal',
          details: {
            curriculum: 'kurmer-1',
            catalogSubject: subject.id,
            catalogGrade: custom.id,
            publicCatalog: true,
          },
          publish: true,
        },
        201,
      );
      expect(
        (
          await outsider(
            '/v1/catalog/materials?gradeId=' +
              custom.id +
              '&subjectId=' +
              subject.id +
              '&curriculumVersionId=kurmer-1',
          )
        )[0].label,
      ).toBe('Uji');
      await teacher(path, { id: row.id, action: 'star' });
      expect((await teacher(path))[0].favorite).toBe(true);
      const archived = await teacher(path, { action: 'archive', id: row.id, revision: 3 });
      expect(await teacher(path)).toEqual([]);
      expect((await teacher(path + '?archive=1'))[0].state).toBe('archived');
      await teacher(path, { ...archived, action: 'restore' });
      expect((await teacher(path))[0].state).toBe('private');
      const subjectId = (await ops(base + 'subjects?gradeId=' + gradeId))[0].id;
      const cp = await ops(base + 'outcomes', { subjectId, code: randomUUID(), text: 'Capaian' });
      const scope = gradeId + '|' + subjectId + '|kurmer-1';
      const nodes = structure + '?scope=' + encodeURIComponent(scope);
      await ops(structure, { scope, action: 'edit-cp', id: cp.id, code: 'CP1', label: 'Belajar' });
      await ops(structure, { scope, action: 'archive-cp', id: cp.id });
      await ops(structure, { scope, action: 'restore-cp', id: cp.id });
      await ops(structure, { scope, action: 'save', label: 'Bab pertama' });
      const first = (await ops(nodes))[0];
      await ops(structure, { scope, action: 'save', label: 'Bab kedua' });
      const second = (await ops(nodes))[1];
      await ops(structure, { scope, action: 'order', ids: [second.id, first.id] });
      expect((await ops(nodes))[0].id).toBe(second.id);
      await ops(structure, { scope, action: 'save', label: 'Subbab', parent: first.id });
      const data = {
        title: 'Satu',
        outcomeId: cp.id,
        kind: 'lesson',
        code: randomUUID(),
        sourceRights: 'license:internal',
        details: {
          chapterId: first.id,
          catalogGrade: gradeId,
          catalogSubject: subjectId,
          curriculum: 'kurmer-1',
          publicCatalog: true,
          text: 'Materi',
        },
      };
      const item = await ops(base + 'materials', data, 201);
      await ops(structure, { scope, action: 'order-material', ids: [item.id] });
      await ops(structure, { scope, action: 'save', id: first.id, label: 'Judul diperbarui' });
      const query =
        'materials?' + new URLSearchParams({ gradeId, subjectId, curriculumVersionId: 'kurmer-1' });
      expect((await ops(base + query))[0].status).toBe('draft');
      expect(await outsider('/v1/catalog/' + query)).not.toContainEqual(
        expect.objectContaining({ id: item.id }),
      );
      await ops(base + 'materials', { ...data, id: item.id, revision: 1, publish: true }, 201);
      expect(await outsider('/v1/catalog/' + query)).toContainEqual(
        expect.objectContaining({ id: item.id }),
      );
    } finally {
      await app.close();
      for (const table of ['teaching_library', 'jwt_users'])
        await pool.query('DELETE FROM ' + table + ' WHERE workspace_id IN ($1,$2)', [
          workspace,
          other,
        ]);
      await pool.query('DELETE FROM tenants WHERE id IN ($1,$2)', [workspace, other]);
      await closeDatabase(db);
    }
  },
);
