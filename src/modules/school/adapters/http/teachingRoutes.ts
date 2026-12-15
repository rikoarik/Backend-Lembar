import type { FastifyInstance } from 'fastify';
import { getPool } from '../../../../infrastructure/database/db.js';
import {
  createJwtAuthMiddleware,
  requireRole,
} from '../../../../common/middleware/jwtMultiRoleAuth.js';

const fields = [
  'title',
  'grade',
  'subject',
  'chapter',
  'semester',
  'schoolYear',
  'curriculum',
  'goal',
  'reference',
  'text',
  'sourceId',
  'folder',
  'subchapter',
  'description',
];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const visible =
  "workspace_id=$1 AND (author_id=$2 OR state='published' OR ($3 AND state='pending'))";
export function teachingRoutes(
  app: FastifyInstance,
  opts: import('./libraryRoutes.js').RegisterLibraryRoutesOptions,
) {
  const pool = getPool(opts.db);
  const preHandler = [
    createJwtAuthMiddleware({ secret: opts.jwtSecret, db: opts.db }),
    requireRole(['teacher', 'subscriber', 'school_admin']),
  ];
  const path = '/v1/school/materials';
  app.get(path + '/:id/pdf', { preHandler }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const u = req.jwtUser!;
    if (!pool || !u.workspaceId || !uuid.test(id)) return reply.code(404).send();
    const row = (
      await pool.query(
        `SELECT v.storage_key FROM (SELECT content,workspace_id FROM teaching_library WHERE ${visible} AND state<>'archived' AND id=$4) l
      JOIN source_uploads s ON s.workspace_id=l.workspace_id AND s.id::text=l.content->>'sourceId' AND s.status='verified'
      JOIN source_upload_versions v ON v.upload_id=s.id ORDER BY v.version DESC LIMIT 1`,
        [u.workspaceId, u.userId, u.roles.includes('school_admin'), id],
      )
    ).rows[0];
    if (!row || !opts.storage) return reply.code(404).send();
    const file = await opts.storage.getObject(row.storage_key);
    return reply
      .type('application/pdf')
      .header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', 'inline; filename="materi.pdf"')
      .send(file.body);
  });
  app.get(path, { preHandler }, async (req, reply) => {
    const user = req.jwtUser!;
    if (!pool || !user.workspaceId)
      return reply.code(403).send({ error: { message: 'Pilih ruang kerja aktif.' } });
    const { history, workspaceId } = req.query as Record<string, string>;
    if (workspaceId && workspaceId !== user.workspaceId)
      return reply
        .code(409)
        .send({ error: { message: 'Ruang kerja berubah. Muat ulang halaman.' } });
    if (history) {
      if (!uuid.test(history)) return reply.code(400).send();
      const versions = await pool.query(
        'SELECT h.revision,h.state,h.content,h.created_at FROM teaching_history h JOIN teaching_library l ON l.id=h.item_id WHERE l.workspace_id=$1 AND l.author_id=$2 AND l.id=$3 ORDER BY h.revision DESC',
        [user.workspaceId, user.userId, history],
      );
      return { data: versions.rows };
    }
    const rows = await pool.query(
      `SELECT id,revision,content,state,updated_at,author_id=$2 AS mine,
 EXISTS(SELECT 1 FROM teaching_stars WHERE item_id=l.id AND user_id=$2) AS favorite,
 (SELECT COUNT(*)::int FROM teaching_usage WHERE item_id=l.id) AS uses,
 (SELECT left(text_normalized,1200) FROM source_passages p WHERE p.upload_id::text=l.content->>'sourceId' AND p.workspace_id=l.workspace_id ORDER BY sequence LIMIT 1) AS preview
 FROM teaching_library l WHERE ${visible} AND (state<>'archived' OR $4) ORDER BY updated_at DESC`,
      [
        user.workspaceId,
        user.userId,
        user.roles.includes('school_admin'),
        (req.query as { archive?: string }).archive === '1',
      ],
    );
    const settings = await pool.query(
      'SELECT curriculum FROM teaching_preferences WHERE workspace_id=$1',
      [user.workspaceId],
    );
    return {
      terms: (
        await pool.query(
          'SELECT id,school_year AS "schoolYear",semester,active FROM teaching_terms WHERE workspace_id=$1 ORDER BY school_year DESC,semester DESC',
          [user.workspaceId],
        )
      ).rows,
      data: rows.rows,
      workspaceId: user.workspaceId,
      curriculum: settings.rows[0]?.curriculum ?? '',
    };
  });
  app.post(path, { preHandler }, async (req, reply) => {
    const user = req.jwtUser!,
      admin = user.roles.includes('school_admin');
    const { action, id, revision, content, workspaceId, jobId } = (req.body ?? {}) as Record<
      string,
      unknown
    >;
    const fail = (message: string, status = 400) => reply.code(status).send({ error: { message } });
    if (!pool || !user.workspaceId || (workspaceId && workspaceId !== user.workspaceId))
      return fail('Periksa ruang kerja aktif.', 403);
    if (action === 'term' || action === 'remove-term') {
      if (!admin) return fail('Hanya admin sekolah yang dapat mengatur semester.', 403);
      const { schoolYear, semester } = (content ?? {}) as Record<string, string>;
      if (action === 'remove-term') {
        if (
          typeof id !== 'string' ||
          !uuid.test(id) ||
          !(
            await pool.query(
              'DELETE FROM teaching_terms WHERE id=$1 AND workspace_id=$2 AND NOT active',
              [id, user.workspaceId],
            )
          ).rowCount
        )
          return fail('Aktifkan semester lain lebih dulu.');
        return { data: { id } };
      }
      if (
        typeof schoolYear !== 'string' ||
        !/^20[0-9]{2}\/20[0-9]{2}$/.test(schoolYear) ||
        Number(schoolYear.slice(5)) !== Number(schoolYear.slice(0, 4)) + 1 ||
        !['1', '2'].includes(semester ?? '')
      )
        return fail('Gunakan dua tahun berurutan, misalnya 2026/2027.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [user.workspaceId]);
        await client.query(
          'UPDATE teaching_terms SET active=false WHERE workspace_id=$1 AND active',
          [user.workspaceId],
        );
        const result = await client.query(
          'INSERT INTO teaching_terms(workspace_id,school_year,semester,active) VALUES($1,$2,$3,true) ON CONFLICT(workspace_id,school_year,semester) DO UPDATE SET active=true RETURNING id',
          [user.workspaceId, schoolYear, semester],
        );
        await client.query('COMMIT');
        return { data: result.rows[0] };
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    }
    if (action === 'curriculum') {
      if (!admin) return fail('Hanya admin sekolah yang dapat mengatur kurikulum.', 403);
      if (typeof content !== 'string' || content.length > 120)
        return fail('Nama kurikulum tidak valid.');
      await pool.query(
        'INSERT INTO teaching_preferences(workspace_id,curriculum) VALUES($1,$2) ON CONFLICT(workspace_id) DO UPDATE SET curriculum=EXCLUDED.curriculum',
        [user.workspaceId, content.trim()],
      );
      return { data: { curriculum: content.trim() } };
    }
    const scope = [user.workspaceId, user.userId, admin];
    if (action === 'star' || action === 'unstar' || action === 'use') {
      if (typeof id !== 'string' || !uuid.test(id)) return fail('ID materi tidak valid.');
      if (action === 'use') {
        if (typeof jobId !== 'string' || !jobId || jobId.length > 120)
          return fail('ID pekerjaan tidak valid.');
        await pool.query(
          `INSERT INTO teaching_usage(item_id,job_id) SELECT id,$5 FROM teaching_library WHERE ${visible} AND id=$4 AND state<>'archived' AND EXISTS(SELECT 1 FROM spike_jobs WHERE id::text=$5 AND workspace_id=$1::uuid::text AND actor_id=$2::uuid::text AND kind='assessment_generation') ON CONFLICT DO NOTHING`,
          [...scope, id, jobId],
        );
      } else if (action === 'star')
        await pool.query(
          `INSERT INTO teaching_stars(item_id,user_id) SELECT id,$2 FROM teaching_library WHERE ${visible} AND id=$4 AND state<>'archived' ON CONFLICT DO NOTHING`,
          [...scope, id],
        );
      else
        await pool.query('DELETE FROM teaching_stars WHERE item_id=$1 AND user_id=$2', [
          id,
          user.userId,
        ]);
      return { data: { id } };
    }
    const client = await pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');
      const old =
        typeof id === 'string' && uuid.test(id)
          ? (
              await client.query(
                `SELECT *, author_id=$2 AS mine FROM teaching_library WHERE ${visible} AND id=$4 FOR UPDATE`,
                [...scope, id],
              )
            ).rows[0]
          : undefined;
      if (
        id &&
        (!old || (old.state === 'archived') !== (action === 'restore') || old.revision !== revision)
      )
        return fail('Materi berubah atau tidak tersedia. Muat ulang.', 409);
      let state: string;
      let data: Record<string, string> = old?.content ?? {};
      if (action === 'save' || action === 'publish') {
        if ((old && !old.mine) || (action === 'publish' && !admin))
          return fail('Akses ditolak.', 403);
        if (!content || typeof content !== 'object') return fail('Isi materi wajib diisi.');
        data = {};
        for (const k of fields) {
          const v = (content as Record<string, unknown>)[k] ?? '';
          if (typeof v !== 'string' || v.length > (k === 'text' ? 12000 : 300))
            return fail('Periksa panjang isian materi.');
          data[k] = v.trim();
        }
        if (!data.title || !data.grade || !data.subject || (!data.text && !data.sourceId))
          return fail('Lengkapi judul, kelas, mapel, dan sumber.');
        if (
          data.sourceId &&
          (!uuid.test(data.sourceId) ||
            !(
              await client.query(
                "SELECT id FROM source_uploads WHERE workspace_id=$1 AND uploader_user_id=$2 AND id=$3 AND status='verified' AND EXISTS(SELECT 1 FROM source_extraction_jobs WHERE upload_id=$3 AND status='succeeded')",
                [user.workspaceId, user.userId, data.sourceId],
              )
            ).rowCount)
        )
          return fail('PDF belum siap atau sudah dihapus.');
        state = action === 'publish' ? 'published' : 'private';
      } else if (action === 'submit' && old?.mine && ['private', 'returned'].includes(old.state))
        state = 'pending';
      else if (admin && old?.state === 'pending' && (action === 'approve' || action === 'return'))
        state = action === 'approve' ? 'published' : 'returned';
      else if (admin && old?.state === 'published' && action === 'return') state = 'returned';
      else if (old?.mine && action === 'restore') state = 'private';
      else if (old?.mine && action === 'archive') state = 'archived';
      else return fail('Tindakan tidak diizinkan.', 403);
      const saved = (
        old
          ? await client.query(
              'UPDATE teaching_library SET content=$2,state=$3,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING id,revision',
              [id, data, state],
            )
          : await client.query(
              'INSERT INTO teaching_library(workspace_id,author_id,content,state) VALUES($1,$2,$3,$4) RETURNING id,revision',
              [user.workspaceId, user.userId, data, state],
            )
      ).rows[0];
      await client.query(
        'INSERT INTO teaching_history(item_id,revision,actor_id,state,content) VALUES($1,$2,$3,$4,$5)',
        [saved.id, saved.revision, user.userId, state, data],
      );
      await client.query('COMMIT');
      committed = true;
      return { data: saved };
    } finally {
      try {
        if (!committed) await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    }
  });
}
