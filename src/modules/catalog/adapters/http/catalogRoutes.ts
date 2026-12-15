/**
 * Catalog HTTP routes — OpenAPI: /v1/catalog/grades|subjects|materials
 *
 * Returns CatalogOption[]: { id, label, status }
 * Reads from curriculum tables when available; falls back to seed options.
 *
 * Admin CRUD endpoints (superadmin only):
 *   PATCH /v1/admin/catalog/grades/:id/status
 *   PATCH /v1/admin/catalog/subjects/:id/status
 *   POST  /v1/admin/catalog/grades
 *   POST  /v1/admin/catalog/subjects
 *   DELETE /v1/admin/catalog/grades/:id
 *   DELETE /v1/admin/catalog/subjects/:id
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import { and, eq, isNotNull } from 'drizzle-orm';
import {
  MATERIAL_KINDS,
  APPROVED_SOURCE_RIGHTS,
  SOURCE_RIGHTS_VALUES,
} from '../../../curriculum/persistence/schema.js';
import { randomUUID } from 'node:crypto';

import type { Database } from '../../../../infrastructure/database/db.js';
import { getPool } from '../../../../infrastructure/database/db.js';
import {
  curricula,
  curriculumVersions,
  grades,
  subjects,
  materials,
} from '../../../curriculum/persistence/schema.js';
import {
  createJwtAuthMiddleware,
  requireRole,
} from '../../../../common/middleware/jwtMultiRoleAuth.js';
import {
  OFFICIAL_GRADES,
  OFFICIAL_PHASES,
  listOfficialMaterials,
  listOfficialSubjects,
  materializedOfficialTopicMaterials,
  resolveOfficialSubject,
} from '../../officialCatalog.js';
import {
  resolveOfficialTenant,
  OfficialOutcomeNotFound,
  findMaterializedOfficialChain,
  isUuid,
  materializeOfficialOutcome,
} from '../../persistence/officialMaterialization.js';

export interface CatalogOption {
  id: string;
  label: string;
  status: 'active' | 'archived' | 'unavailable';
}

/**
 * `outcomeId` is the curriculum outcome (CP) a material belongs to. It is
 * optional/additive: DB-backed tenant materials carry the uuid of the
 * `materials.outcome_id` row, official catalog materials carry the derived
 * `<subjectId>-cp` id. Consumers that need to attribute generated content to a
 * curriculum anchor read this field first and may fall back to deriving it from
 * the id shape when it is absent.
 */
export interface CatalogMaterialOption extends CatalogOption {
  outcomeId?: string | null;
}

export interface CatalogGradeOption extends CatalogOption {
  jenjang: 'sd' | 'smp' | 'sma' | 'smk';
}

export interface CatalogSubjectOption extends CatalogOption {
  /** Daftar jenjang yang memiliki mata pelajaran ini */
  jenjangList: ('sd' | 'smp' | 'sma' | 'smk')[];
}

export interface RegisterCatalogRoutesOptions {
  db?: Database | undefined;
  jwtSecret?: string | undefined;
}

// ── Kurikulum Merdeka seed data ────────────────────────────────────────────────

type Jenjang = 'sd' | 'smp' | 'sma' | 'smk';

const FALLBACK_GRADES: CatalogGradeOption[] = [
  // SD (Sekolah Dasar) — 6 kelas
  { id: 'sd-1', label: 'Kelas 1 SD', status: 'active', jenjang: 'sd' },
  { id: 'sd-2', label: 'Kelas 2 SD', status: 'active', jenjang: 'sd' },
  { id: 'sd-3', label: 'Kelas 3 SD', status: 'active', jenjang: 'sd' },
  { id: 'sd-4', label: 'Kelas 4 SD', status: 'active', jenjang: 'sd' },
  { id: 'sd-5', label: 'Kelas 5 SD', status: 'active', jenjang: 'sd' },
  { id: 'sd-6', label: 'Kelas 6 SD', status: 'active', jenjang: 'sd' },
  // SMP (Sekolah Menengah Pertama) — 3 kelas
  { id: 'smp-7', label: 'Kelas 7 SMP', status: 'active', jenjang: 'smp' },
  { id: 'smp-8', label: 'Kelas 8 SMP', status: 'active', jenjang: 'smp' },
  { id: 'smp-9', label: 'Kelas 9 SMP', status: 'active', jenjang: 'smp' },
  // SMA (Sekolah Menengah Atas) — 3 kelas
  { id: 'sma-10', label: 'Kelas 10 SMA', status: 'active', jenjang: 'sma' },
  { id: 'sma-11', label: 'Kelas 11 SMA', status: 'active', jenjang: 'sma' },
  { id: 'sma-12', label: 'Kelas 12 SMA', status: 'active', jenjang: 'sma' },
  // SMK (Sekolah Menengah Kejuruan) — 3 kelas
  { id: 'smk-10', label: 'Kelas 10 SMK', status: 'active', jenjang: 'smk' },
  { id: 'smk-11', label: 'Kelas 11 SMK', status: 'active', jenjang: 'smk' },
  { id: 'smk-12', label: 'Kelas 12 SMK', status: 'active', jenjang: 'smk' },
];

const FALLBACK_SUBJECTS: CatalogSubjectOption[] = [
  // ── Lintas jenjang (SD + SMP + SMA + SMK) ──────────────────────────────────
  {
    id: 'subject-matematika',
    label: 'Matematika',
    status: 'active',
    jenjangList: ['sd', 'smp', 'sma', 'smk'],
  },
  {
    id: 'subject-bahasa-indonesia',
    label: 'Bahasa Indonesia',
    status: 'active',
    jenjangList: ['sd', 'smp', 'sma', 'smk'],
  },
  { id: 'subject-ppkn', label: 'PPKn', status: 'active', jenjangList: ['sd', 'smp', 'sma', 'smk'] },
  { id: 'subject-pjok', label: 'PJOK', status: 'active', jenjangList: ['sd', 'smp', 'sma', 'smk'] },

  // ── SD saja ────────────────────────────────────────────────────────────────
  { id: 'subject-ipa', label: 'IPA', status: 'active', jenjangList: ['sd'] },
  { id: 'subject-ips', label: 'IPS', status: 'active', jenjangList: ['sd'] },
  { id: 'subject-seni-budaya', label: 'Seni Budaya', status: 'active', jenjangList: ['sd'] },
  { id: 'subject-prakarya', label: 'Prakarya', status: 'active', jenjangList: ['sd'] },
  {
    id: 'subject-pai',
    label: 'PAI (Pendidikan Agama Islam)',
    status: 'active',
    jenjangList: ['sd'],
  },

  // ── SMP saja ───────────────────────────────────────────────────────────────
  { id: 'subject-bahasa-inggris', label: 'Bahasa Inggris', status: 'active', jenjangList: ['smp'] },
  { id: 'subject-ipa-smp', label: 'IPA', status: 'active', jenjangList: ['smp'] },
  { id: 'subject-ips-smp', label: 'IPS', status: 'active', jenjangList: ['smp'] },
  { id: 'subject-seni-budaya-smp', label: 'Seni Budaya', status: 'active', jenjangList: ['smp'] },
  { id: 'subject-prakarya-smp', label: 'Prakarya', status: 'active', jenjangList: ['smp'] },
  { id: 'subject-informatika-smp', label: 'Informatika', status: 'active', jenjangList: ['smp'] },
  {
    id: 'subject-pai-smp',
    label: 'PAI (Pendidikan Agama Islam)',
    status: 'active',
    jenjangList: ['smp'],
  },

  // ── SMA saja ───────────────────────────────────────────────────────────────
  {
    id: 'subject-bahasa-inggris-sma',
    label: 'Bahasa Inggris',
    status: 'active',
    jenjangList: ['sma'],
  },
  { id: 'subject-fisika', label: 'Fisika', status: 'active', jenjangList: ['sma'] },
  { id: 'subject-kimia', label: 'Kimia', status: 'active', jenjangList: ['sma'] },
  { id: 'subject-biologi', label: 'Biologi', status: 'active', jenjangList: ['sma'] },
  { id: 'subject-ekonomi', label: 'Ekonomi', status: 'active', jenjangList: ['sma'] },
  { id: 'subject-geografi', label: 'Geografi', status: 'active', jenjangList: ['sma'] },
  { id: 'subject-sosiologi', label: 'Sosiologi', status: 'active', jenjangList: ['sma'] },
  {
    id: 'subject-sejarah-indonesia',
    label: 'Sejarah Indonesia',
    status: 'active',
    jenjangList: ['sma'],
  },
  { id: 'subject-seni-budaya-sma', label: 'Seni Budaya', status: 'active', jenjangList: ['sma'] },
  { id: 'subject-informatika-sma', label: 'Informatika', status: 'active', jenjangList: ['sma'] },
  {
    id: 'subject-pai-sma',
    label: 'PAI (Pendidikan Agama Islam)',
    status: 'active',
    jenjangList: ['sma'],
  },
  { id: 'subject-pkwu', label: 'PKWU', status: 'active', jenjangList: ['sma'] },

  // ── SMK saja ───────────────────────────────────────────────────────────────
  {
    id: 'subject-bahasa-inggris-smk',
    label: 'Bahasa Inggris',
    status: 'active',
    jenjangList: ['smk'],
  },
  { id: 'subject-produktif', label: 'Produktif', status: 'active', jenjangList: ['smk'] },
  {
    id: 'subject-kompetensi-keahlian',
    label: 'Kompetensi Keahlian',
    status: 'active',
    jenjangList: ['smk'],
  },
  {
    id: 'subject-pai-smk',
    label: 'PAI (Pendidikan Agama Islam)',
    status: 'active',
    jenjangList: ['smk'],
  },
];

const FALLBACK_CURRICULA = [
  {
    id: '11111111-1111-1111-1111-111111111111',
    curriculumVersionId: '11111111-1111-1111-1111-111111111111',
    curriculumId: '11111111-1111-1111-1111-111111111111',
    label: 'Kurikulum Merdeka',
    version: 1,
    status: 'active' as const,
  },
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function getRequestId(req: FastifyRequest): string {
  return (req.headers['x-request-id'] as string | undefined) ?? req.requestId ?? 'req_unknown';
}

function validationError(reply: FastifyReply, message: string, requestId: string) {
  return reply.status(400).send({
    error: {
      code: 'VALIDATION_FAILED',
      message,
      requestId,
      retryable: false,
    },
  });
}

function notFoundError(reply: FastifyReply, message: string, requestId: string) {
  return reply.status(404).send({
    error: {
      code: 'NOT_FOUND',
      message,
      requestId,
      retryable: false,
    },
  });
}

/** Generate a URL-safe slug from a label, e.g. "Kelas 10" → "kelas-10" */
function labelToSlug(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

const VALID_STATUSES = ['active', 'archived', 'unavailable'] as const;
type CatalogStatus = (typeof VALID_STATUSES)[number];

function isValidStatus(v: unknown): v is CatalogStatus {
  return VALID_STATUSES.includes(v as CatalogStatus);
}

/**
 * Resolve jenjang from a gradeId like 'sd-1' → 'sd', 'smp-7' → 'smp', etc.
 */
function jenjangFromGradeId(gradeId: string): Jenjang | null {
  if (gradeId.startsWith('sd-')) return 'sd';
  if (gradeId.startsWith('smp-')) return 'smp';
  if (gradeId.startsWith('sma-')) return 'sma';
  if (gradeId.startsWith('smk-')) return 'smk';
  return null;
}

/** Best-effort audit log — uses raw pool like adminRoutes.ts */
async function auditLog(
  db: Database | undefined,
  actorId: string,
  action: string,
  targetType: string,
  targetId: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  if (!db) return;
  const pool = getPool(db);
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO admin_audit (actor_id, action, target_type, target_id, metadata)
       VALUES ($1, $2, $3, $4, $5)`,
      [actorId, action, targetType, targetId, JSON.stringify(metadata)],
    );
  } catch {
    /* best-effort */
  }
}

/**
 * Derive the official subject id from an official CP outcome id
 * (`<officialSubjectId>-cp` → `<officialSubjectId>`). Returns null when the id is
 * not an official CP id, so callers can treat it as "not found" rather than
 * sending a non-uuid value to a `uuid` column.
 */
function officialSubjectIdFromOutcomeId(outcomeId: string): string | null {
  if (!outcomeId.endsWith('-cp')) return null;
  const subjectId = outcomeId.slice(0, -'-cp'.length);
  return resolveOfficialSubject(subjectId) ? subjectId : null;
}

/**
 * Grade options for a caller: the official snapshot grades plus any published
 * grade rows owned by the caller's tenant. Shared by the public and admin read
 * routes so both surfaces can never drift apart.
 */
async function listGradesFor(
  db: Database | undefined,
  request: FastifyRequest,
): Promise<unknown[]> {
  const pool = db ? getPool(db) : undefined;
  if (pool) {
    const rows = await pool.query(
      `SELECT id,label,coalesce((SELECT n.label FROM catalog_nodes n WHERE n.id=grades.level_node),level_label) AS jenjang,CASE WHEN published_version IS NULL THEN 'archived' ELSE 'active' END AS status FROM grades
    WHERE (tenant_id=$1 OR code LIKE 'forma-class-%') AND code NOT LIKE 'official-%' AND (published_version IS NOT NULL OR $2) ORDER BY ordering,label`,
      [
        request.jwtUser?.workspaceId ?? null,
        request.jwtUser?.roles.includes('superadmin') ?? false,
      ],
    );
    return [...OFFICIAL_GRADES, ...rows.rows];
  }
  const tenantId = request.jwtUser?.workspaceId;
  if (db && tenantId) {
    try {
      const rows = await db
        .select({
          id: grades.id,
          code: grades.code,
          label: grades.label,
          publishedVersion: grades.publishedVersion,
          tenantId: grades.tenantId,
        })
        .from(grades)
        .where(and(eq(grades.tenantId, tenantId), isNotNull(grades.publishedVersion)));

      if (rows.length > 0) {
        return [
          ...OFFICIAL_GRADES,
          ...rows
            .filter((r) => r.tenantId === tenantId)
            .filter((r) => !OFFICIAL_GRADES.some((grade) => grade.id === r.id))
            // Creating a material against an official CP materializes the
            // official chain into the caller's tenant (see
            // `officialMaterialization`). Those rows mirror the snapshot, so
            // listing them again would duplicate every official grade in the
            // picker — they are reference data, not the caller's own grades.
            .filter((r) => !(r.code ?? '').startsWith('official-'))
            .map((r) => ({ id: r.id, label: r.label, status: 'active' as const })),
        ];
      }
    } catch {
      // fall through to the official catalog
    }
  }
  return OFFICIAL_GRADES;
}

/**
 * Subject options for a grade. Official grades resolve straight from the
 * snapshot; tenant grade uuids resolve from the DB and fall back to the legacy
 * jenjang-filtered seed list. Shared by the public and admin read routes.
 */
async function listSubjectsFor(
  db: Database | undefined,
  gradeId: string,
  request: FastifyRequest,
): Promise<unknown[]> {
  const pool = db ? getPool(db) : undefined;
  if (pool && (isUuid(gradeId) || OFFICIAL_GRADES.some((g) => g.id === gradeId))) {
    const rows = await pool.query(
      `SELECT s.id,s.title AS label,CASE WHEN s.published_version IS NULL THEN 'archived' ELSE 'active' END AS status FROM subjects s JOIN grades g ON g.id=s.grade_id
    WHERE (s.tenant_id=$1 OR s.code LIKE 'forma-subject-%') AND (g.id::text=$2 OR g.code='official-extension-'||$2) AND (s.published_version IS NOT NULL OR $3) ORDER BY s.ordering,s.title`,
      [
        request.jwtUser?.workspaceId ?? null,
        gradeId,
        request.jwtUser?.roles.includes('superadmin') ?? false,
      ],
    );
    return [...listOfficialSubjects(gradeId), ...rows.rows];
  }
  const tenantId = request.jwtUser?.workspaceId;
  if (db && tenantId) {
    try {
      const rows = await db
        .select({
          id: subjects.id,
          label: subjects.title,
          publishedVersion: subjects.publishedVersion,
          tenantId: subjects.tenantId,
        })
        .from(subjects)
        .where(
          and(
            eq(subjects.tenantId, tenantId),
            eq(subjects.gradeId, gradeId),
            isNotNull(subjects.publishedVersion),
          ),
        );

      if (rows.length > 0) {
        return rows
          .filter((r) => r.tenantId === tenantId)
          .map((r) => ({
            id: r.id,
            label: r.label,
            gradeId,
            status: 'active' as const,
          }));
      }
    } catch {
      // fall through
    }
  }

  const official = listOfficialSubjects(gradeId);
  if (official.length > 0) return official;

  // Legacy fallback: filter subjects by jenjang from gradeId
  const jenjang = jenjangFromGradeId(gradeId);
  const filtered = jenjang
    ? FALLBACK_SUBJECTS.filter((s) => s.jenjangList.includes(jenjang))
    : FALLBACK_SUBJECTS;

  return filtered.map((s) => ({
    id: s.id,
    label: s.label,
    gradeId,
    status: s.status,
  }));
}

/**
 * Pure CP-option resolution for an official subject slug — no DB access, so it
 * is unit-testable and cannot be the source of the `uuid` syntax 500. The DB
 * lookup that upgrades this to the materialized outcome uuid lives in
 * `listOutcomeOptions`.
 */
export function officialOutcomeOption(subjectId: string): { id: string; label: string }[] {
  const ref = resolveOfficialSubject(subjectId);
  if (!ref) return [];
  return [{ id: ref.cpId, label: `CP — ${ref.cpLabel}` }];
}

/**
 * CP/outcome options for a subject id. Tenant subject uuids read from the
 * `outcomes` table; official subject slugs (`official-subject-…`) have no rows
 * until something is materialized, so they answer straight from the snapshot.
 *
 * The id is never interpolated into a `uuid` column unless it is a real uuid —
 * that mismatch was the original 500 (`invalid input syntax for type uuid`).
 */
async function listOutcomeOptions(
  pool: Pool,
  subjectId: string,
  workspaceId: string | null,
): Promise<{ id: string; label: string }[]> {
  if (isUuid(subjectId)) {
    const result = await pool.query<{ id: string; code: string; text: string }>(
      `SELECT id, code, text, archived FROM outcomes WHERE subject_id = $1::uuid AND tenant_id=COALESCE($2::uuid,(SELECT id FROM tenants WHERE slug='official-kemendikdasmen')) ORDER BY ordering, code`,
      [subjectId, workspaceId],
    );
    return result.rows.map((row) => ({ ...row, label: `${row.code} — ${row.text}` }));
  }

  const ref = resolveOfficialSubject(subjectId);
  if (!ref) return [];

  // Once a material has been created against this CP the chain exists in the
  // DB; reuse the real uuid so a second material attaches to the same outcome
  // instead of materializing a parallel one.
  const existing = await findMaterializedOfficialChain(pool, subjectId, workspaceId);
  if (existing) {
    return listOutcomeOptions(pool, existing.subjectId, existing.tenantId);
  }

  return officialOutcomeOption(subjectId);
}

// ── Route registration ────────────────────────────────────────────────────────

export async function registerCatalogRoutes(
  app: FastifyInstance,
  options: RegisterCatalogRoutesOptions = {},
): Promise<void> {
  const db = options.db;

  // Build auth middlewares only when jwtSecret is available
  const auth = options.jwtSecret
    ? createJwtAuthMiddleware({ secret: options.jwtSecret, db: options.db })
    : null;
  const superadmin = requireRole(['superadmin']);

  // Guard: used as preHandler array for admin routes
  const adminGuard = auth ? [auth, superadmin] : [superadmin];

  app.get('/v1/admin/catalog/structure', { preHandler: adminGuard }, async (req, reply) => {
    const pool = db && getPool(db),
      scope = (req.query as { scope?: string }).scope;
    if (!pool || !scope)
      return reply.code(400).send({ error: { message: 'Pilih lingkup katalog.' } });
    const tenant = await resolveOfficialTenant(pool, req.jwtUser?.workspaceId ?? null);
    return {
      data: (
        await pool.query(
          'SELECT id,label,parent_id AS parent FROM catalog_nodes WHERE tenant_id=$1 AND scope=$2 ORDER BY position,label',
          [tenant, scope],
        )
      ).rows,
    };
  });
  app.post('/v1/admin/catalog/structure', { preHandler: adminGuard }, async (req, reply) => {
    const pool = db && getPool(db);
    const { scope, id, parent, action, label, ids, code } = (req.body ?? {}) as Record<
      string,
      unknown
    >;
    const fail = (message: string) => validationError(reply, message, getRequestId(req));
    if (
      !pool ||
      typeof scope !== 'string' ||
      !scope ||
      scope.length > 450 ||
      typeof action !== 'string'
    )
      return fail('Pilih lingkup katalog.');
    const tenant = await resolveOfficialTenant(pool, req.jwtUser?.workspaceId ?? null);
    if (id !== undefined && (typeof id !== 'string' || !isUuid(id)))
      return fail('Pilihan tidak valid.');
    const c = await pool.connect();
    let committed = false;
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tenant + scope]);
      if (action === 'restore') {
        if (
          !(
            await c.query(
              'UPDATE materials SET archived=false, published_version=NULL, current_version=current_version+1 WHERE id=$1 AND tenant_id=$2 AND archived RETURNING id',
              [id, tenant],
            )
          ).rowCount
        )
          return fail('Arsip tidak ditemukan.');
      } else if (action === 'order' || action === 'order-material') {
        if (
          !Array.isArray(ids) ||
          !ids.length ||
          ids.length > 2000 ||
          !ids.every((v) => typeof v === 'string' && isUuid(v))
        )
          return fail('Urutan tidak valid.');
        const result =
          action === 'order'
            ? await c.query(
                `UPDATE catalog_nodes n SET position=u.pos FROM unnest($1::uuid[]) WITH ORDINALITY u(id,pos) WHERE n.tenant_id=$2 AND n.scope=$3 AND n.id=u.id`,
                [ids, tenant, scope],
              )
            : await c.query(
                `UPDATE materials m SET ordering=u.pos FROM unnest($1::uuid[]) WITH ORDINALITY u(id,pos) WHERE m.tenant_id=$2 AND m.id=u.id AND NOT m.archived AND concat_ws('|',details->>'catalogGrade',details->>'catalogSubject',details->>'curriculum')=$3`,
                [ids, tenant, scope],
              );
        if (result.rowCount !== ids.length) return fail('Daftar berubah. Muat ulang.');
      } else if (['edit-cp', 'archive-cp', 'restore-cp'].includes(action)) {
        const cp = (
          await c.query(
            "SELECT id FROM outcomes WHERE id=$1 AND tenant_id=$2 AND code<>'CP' FOR UPDATE",
            [id, tenant],
          )
        ).rows[0];
        if (!cp) return fail('CP resmi tidak dapat diubah.');
        if (action === 'edit-cp') {
          if (
            typeof code !== 'string' ||
            !code.trim() ||
            code.trim() === 'CP' ||
            typeof label !== 'string' ||
            !label.trim()
          )
            return fail('Lengkapi kode dan capaian.');
          await c.query('UPDATE outcomes SET code=$2,text=$3,updated_at=now() WHERE id=$1', [
            id,
            code.trim(),
            label.trim(),
          ]);
        } else {
          if (
            action === 'archive-cp' &&
            (
              await c.query(
                'SELECT 1 FROM materials WHERE outcome_id=$1 AND NOT archived LIMIT 1',
                [id],
              )
            ).rowCount
          )
            return fail('Arsipkan materi terkait lebih dulu.');
          await c.query('UPDATE outcomes SET archived=$2 WHERE id=$1', [
            id,
            action === 'archive-cp',
          ]);
        }
      } else if (action === 'remove') {
        const removed = await c.query(
          `DELETE FROM catalog_nodes n WHERE tenant_id=$1 AND scope=$2 AND id=$3 AND NOT EXISTS(SELECT 1 FROM catalog_nodes WHERE parent_id=n.id) AND NOT EXISTS(SELECT 1 FROM grades WHERE level_node=n.id) AND NOT EXISTS(SELECT 1 FROM materials WHERE details->>'chapterId'=n.id::text OR details->>'subchapterId'=n.id::text)`,
          [tenant, scope, id],
        );
        if (!removed.rowCount) return fail('Masih dipakai. Pindahkan data terkait lebih dulu.');
      } else if (
        action === 'save' &&
        typeof label === 'string' &&
        label.trim() &&
        label.trim().length <= 120
      ) {
        if (id) {
          const changed = await c.query(
            'UPDATE catalog_nodes SET label=$4 WHERE tenant_id=$1 AND scope=$2 AND id=$3 RETURNING id',
            [tenant, scope, id, label.trim()],
          );
          if (!changed.rowCount) return fail('Pilihan sudah berubah.');
          await c.query(
            `UPDATE materials SET details=jsonb_set(details,CASE WHEN details->>'chapterId'=$1 THEN '{chapter}'::text[] ELSE '{subchapter}'::text[] END,to_jsonb($2::text)) WHERE tenant_id=$3 AND (details->>'chapterId'=$1 OR details->>'subchapterId'=$1)`,
            [id, label.trim(), tenant],
          );
        } else {
          if (
            parent &&
            (scope === 'levels' ||
              typeof parent !== 'string' ||
              !isUuid(parent) ||
              !(
                await c.query(
                  'SELECT 1 FROM catalog_nodes WHERE id=$1 AND tenant_id=$2 AND scope=$3 AND parent_id IS NULL',
                  [parent, tenant, scope],
                )
              ).rowCount)
          )
            return fail('Pilih bab induk yang sesuai.');
          await c.query(
            'INSERT INTO catalog_nodes(tenant_id,scope,parent_id,label,position) SELECT $1,$2,$3,$4,coalesce(max(position),0)+1 FROM catalog_nodes WHERE tenant_id=$1 AND scope=$2',
            [tenant, scope, parent || null, label.trim()],
          );
        }
      } else return fail('Nama atau tindakan tidak valid.');
      await c.query('COMMIT');
      committed = true;
      return { data: { ok: true } };
    } catch (error) {
      if ((error as { code?: string }).code === '23505')
        return fail('Nama atau kode sudah dipakai.');
      throw error;
    } finally {
      try {
        if (!committed) await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    }
  });
  // ── Public read endpoints ──────────────────────────────────────────────────

  app.get('/v1/catalog/curricula', async (_request, reply) => {
    if (!db) return reply.status(200).send({ data: [] });

    try {
      const rows = await db
        .select({
          id: curriculumVersions.id,
          curriculumId: curricula.id,
          label: curricula.title,
          version: curriculumVersions.version,
        })
        .from(curricula)
        .innerJoin(
          curriculumVersions,
          and(
            eq(curriculumVersions.curriculumId, curricula.id),
            eq(curriculumVersions.version, curricula.publishedVersion),
          ),
        )
        .where(eq(curricula.active, true));

      const data = [
        ...FALLBACK_CURRICULA,
        ...rows
          .filter((row) => row.id !== FALLBACK_CURRICULA[0]?.id)
          .map((row) => ({ ...row, curriculumVersionId: row.id, status: 'active' as const })),
      ];
      return reply.status(200).send({ data });
    } catch {
      return reply.status(200).send({ data: FALLBACK_CURRICULA });
    }
  });

  const optionalAuth = auth
    ? async (request: FastifyRequest, reply: FastifyReply) => {
        if (request.headers.authorization) await auth(request, reply);
      }
    : async () => {};

  app.get('/v1/catalog/grades', { preHandler: optionalAuth }, async (request, reply) => {
    return reply.status(200).send({ data: await listGradesFor(db, request) });
  });

  app.get('/v1/catalog/phases', async (request, reply) => {
    const { gradeId } = request.query as { gradeId?: string };
    const data = gradeId
      ? OFFICIAL_PHASES.filter((phase) => phase.gradeIds.includes(gradeId))
      : OFFICIAL_PHASES;
    return reply.status(200).send({ data });
  });

  app.get('/v1/catalog/subjects', { preHandler: optionalAuth }, async (request, reply) => {
    const q = request.query as { gradeId?: string; curriculumVersionId?: string };
    const requestId = getRequestId(request);

    if (!q.gradeId) {
      return validationError(reply, 'Query gradeId wajib diisi.', requestId);
    }

    return reply.status(200).send({ data: await listSubjectsFor(db, q.gradeId, request) });
  });

  app.get('/v1/catalog/materials', { preHandler: optionalAuth }, async (request, reply) => {
    const q = request.query as {
      gradeId?: string;
      subjectId?: string;
      curriculumVersionId?: string;
    };
    const requestId = getRequestId(request);

    if (!q.gradeId || !q.subjectId || !q.curriculumVersionId) {
      return validationError(
        reply,
        'Query gradeId, subjectId, dan curriculumVersionId wajib diisi.',
        requestId,
      );
    }

    const catalogPool = db ? getPool(db) : undefined;
    if (catalogPool && resolveOfficialSubject(q.subjectId)) {
      const official = listOfficialMaterials(q.gradeId, q.subjectId);
      if (!official.length) return { data: [] };
      const rows = await catalogPool.query(
        `SELECT id,title AS label,outcome_id AS "outcomeId",details,'active' AS status FROM materials
       WHERE published_version IS NOT NULL AND NOT archived AND details->>'catalogSubject'=$1 AND details->>'catalogGrade'=$2 AND details->>'curriculum'=$3 AND (details->>'publicCatalog'='true' OR tenant_id=$4) ORDER BY ordering,title`,
        [q.subjectId, q.gradeId, q.curriculumVersionId, request.jwtUser?.workspaceId ?? null],
      );
      return { data: [...official, ...rows.rows] };
    }
    if (catalogPool && isUuid(q.subjectId)) {
      const rows = await catalogPool.query(
        `SELECT m.id,m.title AS label,m.outcome_id AS "outcomeId",m.details,'active' AS status FROM materials m JOIN subjects s ON s.id=m.subject_id JOIN grades g ON g.id=s.grade_id
      WHERE s.id=$1 AND (g.id::text=$2 OR g.code='official-extension-'||$2) AND (m.tenant_id=$3 OR (s.code LIKE 'forma-subject-%' AND m.details->>'publicCatalog'='true')) AND COALESCE(m.details->>'curriculum',$4)=$4 AND m.published_version IS NOT NULL AND NOT m.archived AND s.published_version IS NOT NULL AND g.published_version IS NOT NULL ORDER BY m.ordering,m.title`,
        [q.subjectId, q.gradeId, request.jwtUser?.workspaceId ?? null, q.curriculumVersionId],
      );
      return { data: rows.rows };
    }
    const tenantId = request.jwtUser?.workspaceId;
    if (db && tenantId) {
      try {
        const rows = await db
          .select({
            id: materials.id,
            label: materials.title,
            outcomeId: materials.outcomeId,
            publishedVersion: materials.publishedVersion,
            tenantId: materials.tenantId,
          })
          .from(materials)
          .where(
            and(
              eq(materials.tenantId, tenantId),
              eq(materials.gradeId, q.gradeId),
              eq(materials.subjectId, q.subjectId),
              isNotNull(materials.publishedVersion),
            ),
          );

        if (rows.length > 0) {
          return reply.status(200).send({
            data: rows
              .filter((r) => r.tenantId === tenantId)
              .map((r) => ({
                id: r.id,
                label: r.label,
                // Tenant materials are keyed by uuid, so the owning outcome
                // cannot be derived from the id shape the way the official
                // catalog ids allow — expose it explicitly instead.
                outcomeId: r.outcomeId ?? null,
                status: 'active' as const,
              })),
          });
        }
      } catch {
        // fall through
      }
    }

    return reply.status(200).send({
      data: listOfficialMaterials(q.gradeId, q.subjectId),
    });
  });

  // ── Admin CRUD endpoints (superadmin only) ────────────────────────────────

  // PATCH /v1/admin/catalog/grades/:id/status
  app.patch(
    '/v1/admin/catalog/grades/:id/status',
    { preHandler: adminGuard },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = request.body as { status?: unknown };
      const requestId = getRequestId(request);
      const actor = request.jwtUser;

      if (!isValidStatus(body.status)) {
        return validationError(
          reply,
          `status harus salah satu dari: ${VALID_STATUSES.join(', ')}`,
          requestId,
        );
      }
      const status = body.status;

      if (db && getPool(db)) {
        if (!isUuid(id))
          return validationError(reply, 'Referensi resmi tidak dapat diubah.', requestId);
        const result = await getPool(db)!.query(
          `UPDATE grades SET published_version=$3,updated_at=now() WHERE id=$1 AND tenant_id=COALESCE($2::uuid,(SELECT id FROM tenants WHERE slug='official-kemendikdasmen')) AND code LIKE 'forma-%' RETURNING id`,
          [id, actor?.workspaceId ?? null, status === 'active' ? 1 : null],
        );
        if (!result.rowCount) return notFoundError(reply, 'Data tidak tersedia.', requestId);
        return { data: { id, status } };
      }
      // Update in-memory fallback
      const fallbackItem = FALLBACK_GRADES.find((g) => g.id === id);
      if (fallbackItem) fallbackItem.status = status;

      // Update DB jika tersedia (best-effort)
      if (db) {
        const pool = getPool(db);
        if (pool) {
          try {
            await pool.query(`UPDATE grades SET updated_at = now() WHERE id = $1`, [id]);
          } catch {
            /* best-effort */
          }
        }
      }

      await auditLog(db, actor?.userId ?? 'unknown', 'catalog.grade.status', 'grade', id, {
        status,
      });

      return reply.status(200).send({ data: { id, status } });
    },
  );

  // PATCH /v1/admin/catalog/subjects/:id/status
  app.patch(
    '/v1/admin/catalog/subjects/:id/status',
    { preHandler: adminGuard },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = request.body as { status?: unknown };
      const requestId = getRequestId(request);
      const actor = request.jwtUser;

      if (!isValidStatus(body.status)) {
        return validationError(
          reply,
          `status harus salah satu dari: ${VALID_STATUSES.join(', ')}`,
          requestId,
        );
      }
      const status = body.status;

      if (db && getPool(db)) {
        if (!isUuid(id))
          return validationError(reply, 'Referensi resmi tidak dapat diubah.', requestId);
        const result = await getPool(db)!.query(
          `UPDATE subjects SET published_version=$3,updated_at=now() WHERE id=$1 AND tenant_id=COALESCE($2::uuid,(SELECT id FROM tenants WHERE slug='official-kemendikdasmen')) AND code LIKE 'forma-%' RETURNING id`,
          [id, actor?.workspaceId ?? null, status === 'active' ? 1 : null],
        );
        if (!result.rowCount) return notFoundError(reply, 'Data tidak tersedia.', requestId);
        return { data: { id, status } };
      }
      // Update in-memory fallback
      const fallbackItem = FALLBACK_SUBJECTS.find((s) => s.id === id);
      if (fallbackItem) fallbackItem.status = status;

      // Update DB jika tersedia (best-effort)
      if (db) {
        const pool = getPool(db);
        if (pool) {
          try {
            await pool.query(`UPDATE subjects SET updated_at = now() WHERE id = $1`, [id]);
          } catch {
            /* best-effort */
          }
        }
      }

      await auditLog(db, actor?.userId ?? 'unknown', 'catalog.subject.status', 'subject', id, {
        status,
      });

      return reply.status(200).send({ data: { id, status } });
    },
  );

  // POST /v1/admin/catalog/grades
  app.post('/v1/admin/catalog/grades', { preHandler: adminGuard }, async (request, reply) => {
    const body = request.body as { label?: unknown; status?: unknown };
    const requestId = getRequestId(request);
    const actor = request.jwtUser;

    if (typeof body.label !== 'string' || !body.label.trim()) {
      return validationError(reply, 'label wajib diisi (string).', requestId);
    }

    const label = body.label.trim();
    const status: CatalogStatus = body.status === 'archived' ? 'archived' : 'active';
    const pool = db ? getPool(db) : undefined;
    if (pool) {
      const tenant = await resolveOfficialTenant(pool, actor?.workspaceId ?? null);
      const cur = (
        await pool.query(
          `INSERT INTO curricula(tenant_id,slug,code,title,level,active,published_version) VALUES($1,'forma-custom','forma-custom','Kurikulum sekolah','other',true,1) ON CONFLICT(tenant_id,code) DO UPDATE SET updated_at=now() RETURNING id`,
          [tenant],
        )
      ).rows[0];
      const level = (body as { jenjang?: string }).jenjang;
      const custom =
        typeof level === 'string'
          ? (
              await pool.query(
                "SELECT id FROM catalog_nodes WHERE tenant_id=$1 AND scope='levels' AND label=$2",
                [tenant, level],
              )
            ).rows[0]
          : null;
      const item = await pool.query(
        'INSERT INTO grades(curriculum_id,tenant_id,code,label,ordering,published_version,level_node,level_label) VALUES($1,$2,$3,$4,999,$5,$6,$7) RETURNING id,label',
        [
          cur.id,
          tenant,
          'forma-class-' + randomUUID(),
          label,
          status === 'active' ? 1 : null,
          custom?.id ?? null,
          level ?? null,
        ],
      );
      return reply.code(201).send({ data: { ...item.rows[0], status } });
    }
    const id = `grade-${labelToSlug(label)}-${randomUUID().slice(0, 8)}`;

    const newItem: CatalogGradeOption = {
      id,
      label,
      status,
      jenjang: 'sd', // default; admin can update later
    };
    FALLBACK_GRADES.push(newItem);

    // Insert ke DB jika tersedia (best-effort, pakai raw SQL karena
    // kolom status tidak ada di schema Drizzle — disimpan sebagai metadata)
    if (db) {
      const pool = getPool(db);
      if (pool) {
        try {
          await pool.query(
            `INSERT INTO grades (id, curriculum_id, tenant_id, code, label, ordering)
               VALUES ($1, '00000000-0000-0000-0000-000000000000',
                       '00000000-0000-0000-0000-000000000000', $2, $3, 999)
               ON CONFLICT DO NOTHING`,
            [randomUUID(), id, label],
          );
        } catch {
          /* best-effort */
        }
      }
    }

    await auditLog(db, actor?.userId ?? 'unknown', 'catalog.grade.create', 'grade', id, {
      label,
      status,
    });

    return reply.status(201).send({ data: newItem });
  });

  // POST /v1/admin/catalog/subjects
  app.post('/v1/admin/catalog/subjects', { preHandler: adminGuard }, async (request, reply) => {
    const body = request.body as { label?: unknown; status?: unknown };
    const requestId = getRequestId(request);
    const actor = request.jwtUser;

    if (typeof body.label !== 'string' || !body.label.trim()) {
      return validationError(reply, 'label wajib diisi (string).', requestId);
    }

    const label = body.label.trim();
    const status: CatalogStatus = body.status === 'archived' ? 'archived' : 'active';
    const pool = db ? getPool(db) : undefined;
    if (pool) {
      const tenant = await resolveOfficialTenant(pool, actor?.workspaceId ?? null);
      const gradeId = String((body as { gradeId?: string }).gradeId ?? '');
      const official = OFFICIAL_GRADES.find((g) => g.id === gradeId);
      let parent = gradeId;
      if (official) {
        const cur = (
          await pool.query(
            `INSERT INTO curricula(tenant_id,slug,code,title,level,active,published_version) VALUES($1,'forma-custom','forma-custom','Kurikulum sekolah','other',true,1) ON CONFLICT(tenant_id,code) DO UPDATE SET updated_at=now() RETURNING id`,
            [tenant],
          )
        ).rows[0];
        parent = (
          await pool.query(
            `INSERT INTO grades(curriculum_id,tenant_id,code,label,ordering,published_version) VALUES($1,$2,$3,$4,999,1) ON CONFLICT(curriculum_id,code) DO UPDATE SET updated_at=now() RETURNING id`,
            [cur.id, tenant, 'official-extension-' + gradeId, official.label],
          )
        ).rows[0].id;
      }
      if (!isUuid(parent)) return validationError(reply, 'Pilih kelas.', requestId);
      const item = await pool.query(
        `WITH p AS (INSERT INTO phases(grade_id,curriculum_id,tenant_id,code,label,ordering,published_version)
      SELECT id,curriculum_id,tenant_id,'custom','Kustom',999,1 FROM grades WHERE id=$1 AND tenant_id=$2 AND published_version IS NOT NULL ON CONFLICT(grade_id,code) DO UPDATE SET updated_at=now() RETURNING *)
      INSERT INTO subjects(phase_id,grade_id,curriculum_id,tenant_id,code,title,ordering,published_version) SELECT id,grade_id,curriculum_id,tenant_id,$3,$4,999,$5 FROM p RETURNING id,title AS label`,
        [parent, tenant, 'forma-subject-' + randomUUID(), label, status === 'active' ? 1 : null],
      );
      if (!item.rowCount) return validationError(reply, 'Kelas tidak tersedia.', requestId);
      return reply.code(201).send({ data: { ...item.rows[0], status } });
    }
    const id = `subject-${labelToSlug(label)}-${randomUUID().slice(0, 8)}`;

    const newItem: CatalogSubjectOption = {
      id,
      label,
      status,
      jenjangList: ['sd', 'smp', 'sma', 'smk'], // default: lintas jenjang
    };
    FALLBACK_SUBJECTS.push(newItem);

    await auditLog(db, actor?.userId ?? 'unknown', 'catalog.subject.create', 'subject', id, {
      label,
      status,
    });

    return reply.status(201).send({ data: newItem });
  });

  // ── Admin read endpoints (superadmin only) ────────────────────────────────
  //
  // BUG-11/12: `/ops/catalog` and its "Tambah Materi" form are driven from the
  // superadmin console, so the same catalog the public routes serve must also be
  // reachable under `/v1/admin/catalog/*`. These previously fell through to the
  // not-found handler ("Module admin belum di-register"), which is what the
  // audit saw as 404.

  // GET /v1/admin/catalog/grades
  app.get('/v1/admin/catalog/grades', { preHandler: adminGuard }, async (request, reply) => {
    return reply.status(200).send({ data: await listGradesFor(db, request) });
  });

  // GET /v1/admin/catalog/subjects?gradeId=…
  app.get('/v1/admin/catalog/subjects', { preHandler: adminGuard }, async (request, reply) => {
    const gradeId = String((request.query as { gradeId?: string }).gradeId ?? '');
    const requestId = getRequestId(request);
    if (!gradeId) return validationError(reply, 'Query gradeId wajib diisi.', requestId);
    return reply.status(200).send({ data: await listSubjectsFor(db, gradeId, request) });
  });

  // GET /v1/admin/catalog/materials?gradeId=…&subjectId=…&curriculumVersionId=…
  //
  // Unlike the public route this also returns unpublished drafts, so a material
  // saved without "Publikasikan sekarang" is still visible to the admin who
  // created it.
  app.get('/v1/admin/catalog/materials', { preHandler: adminGuard }, async (request, reply) => {
    const q = request.query as {
      gradeId?: string;
      subjectId?: string;
      curriculumVersionId?: string;
    };
    const requestId = getRequestId(request);
    if (!q.gradeId || !q.subjectId || !q.curriculumVersionId) {
      return validationError(
        reply,
        'Query gradeId, subjectId, dan curriculumVersionId wajib diisi.',
        requestId,
      );
    }
    const tenantId = request.jwtUser?.workspaceId ?? null;
    const pool = db ? getPool(db) : undefined;
    const chain =
      pool && !isUuid(q.subjectId)
        ? await findMaterializedOfficialChain(pool, q.subjectId, tenantId)
        : null;
    const sid = chain?.subjectId ?? q.subjectId;
    if (pool && isUuid(sid)) {
      const rows = await pool.query(
        `SELECT id,title AS label,code,kind,source_rights AS "sourceRights",outcome_id AS "outcomeId",details,current_version AS revision,
       CASE WHEN archived THEN 'archived' WHEN published_version IS NULL THEN 'draft' ELSE 'active' END AS status
       FROM materials WHERE tenant_id=COALESCE($1::uuid,(SELECT id FROM tenants WHERE slug='official-kemendikdasmen')) AND subject_id=$2 AND (grade_id::text=$3 OR grade_id IN (SELECT id FROM grades WHERE code='official-extension-'||$3)) AND (NOT archived OR $6)
       AND COALESCE(details->>'catalogGrade',$4)=$4 AND COALESCE(details->>'curriculum',$5)=$5 ORDER BY ordering,updated_at DESC`,
        [
          chain?.tenantId ?? tenantId,
          sid,
          chain?.gradeId ?? q.gradeId,
          q.gradeId,
          q.curriculumVersionId,
          (request.query as { archive?: string }).archive === '1',
        ],
      );
      if (rows.rows.length)
        return {
          data: [...rows.rows, ...materializedOfficialTopicMaterials(q.gradeId, q.subjectId)],
        };
    }
    return { data: listOfficialMaterials(q.gradeId, q.subjectId) };
  });
  app.post('/v1/admin/catalog/outcomes', { preHandler: adminGuard }, async (request, reply) => {
    const { subjectId, code, text } = (request.body ?? {}) as Record<string, unknown>;
    const pool = db ? getPool(db) : undefined;
    const tid = request.jwtUser?.workspaceId ?? null;
    if (
      !pool ||
      typeof subjectId !== 'string' ||
      typeof code !== 'string' ||
      !code.trim() ||
      typeof text !== 'string' ||
      !text.trim() ||
      (!isUuid(subjectId) && !resolveOfficialSubject(subjectId))
    )
      return validationError(reply, 'Lengkapi mapel, kode dan capaian.', getRequestId(request));
    const chain = isUuid(subjectId) ? null : await materializeOfficialOutcome(pool, subjectId, tid);
    const result = await pool.query(
      `INSERT INTO outcomes(subject_id,phase_id,grade_id,curriculum_id,tenant_id,code,text,bloom_level,ordering,published_version)
    SELECT id,phase_id,grade_id,curriculum_id,tenant_id,$3,$4,'understand',0,1 FROM subjects WHERE id=$1 AND tenant_id=COALESCE($2::uuid,(SELECT id FROM tenants WHERE slug='official-kemendikdasmen')) ON CONFLICT(subject_id,code) DO NOTHING RETURNING id`,
      [chain?.subjectId ?? subjectId, chain?.tenantId ?? tid, code.trim(), text.trim()],
    );
    if (!result.rowCount)
      return validationError(
        reply,
        'Kode sudah digunakan atau mapel tidak tersedia.',
        getRequestId(request),
      );
    return { data: result.rows[0] };
  });
  app.delete(
    '/v1/admin/catalog/materials/:id',
    { preHandler: adminGuard },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const pool = db ? getPool(db) : undefined;
      if (!pool || !isUuid(id))
        return validationError(reply, 'Materi tidak valid.', getRequestId(request));
      const result = await pool.query(
        `UPDATE materials SET archived=true,published_version=NULL WHERE id=$1 AND tenant_id=COALESCE($2::uuid,(SELECT id FROM tenants WHERE slug='official-kemendikdasmen')) RETURNING id`,
        [id, request.jwtUser?.workspaceId ?? null],
      );
      if (!result.rowCount)
        return notFoundError(reply, 'Materi tidak tersedia.', getRequestId(request));
      return { data: result.rows[0] };
    },
  );

  app.get('/v1/admin/catalog/outcomes', { preHandler: adminGuard }, async (request, reply) => {
    const subjectId = String((request.query as { subjectId?: string }).subjectId ?? '');
    const requestId = getRequestId(request);
    if (!subjectId) return validationError(reply, 'subjectId wajib diisi.', requestId);
    const pool = db ? getPool(db) : undefined;
    if (!pool) {
      return reply.status(503).send({
        error: {
          code: 'CATALOG_UNAVAILABLE',
          message: 'Penyimpanan katalog belum tersedia.',
          requestId,
        },
      });
    }
    return reply.status(200).send({
      data: await listOutcomeOptions(pool, subjectId, request.jwtUser?.workspaceId ?? null),
    });
  });

  // POST /v1/admin/catalog/materials — trusted parent linkage is derived from outcome.
  app.post('/v1/admin/catalog/materials', { preHandler: adminGuard }, async (request, reply) => {
    const body = request.body as {
      outcomeId?: unknown;
      id?: string;
      revision?: number;
      details?: Record<string, unknown>;
      code?: unknown;
      kind?: unknown;
      title?: unknown;
      sourceRights?: unknown;
      publish?: unknown;
    };
    const requestId = getRequestId(request);
    const actor = request.jwtUser;
    if (
      typeof body.outcomeId !== 'string' ||
      !body.outcomeId ||
      typeof body.code !== 'string' ||
      !body.code.trim() ||
      typeof body.title !== 'string' ||
      !body.title.trim() ||
      typeof body.kind !== 'string' ||
      !(MATERIAL_KINDS as readonly string[]).includes(body.kind) ||
      typeof body.sourceRights !== 'string' ||
      !(SOURCE_RIGHTS_VALUES as readonly string[]).includes(body.sourceRights)
    ) {
      return validationError(
        reply,
        'outcomeId, kode, jenis, judul, dan hak sumber yang valid wajib diisi.',
        requestId,
      );
    }
    const pool = db ? getPool(db) : undefined;
    if (!pool)
      return reply.status(503).send({
        error: {
          code: 'CATALOG_UNAVAILABLE',
          message: 'Penyimpanan katalog belum tersedia.',
          requestId,
        },
      });
    const publish = body.publish === true;
    if (publish && !(APPROVED_SOURCE_RIGHTS as readonly string[]).includes(body.sourceRights)) {
      return validationError(
        reply,
        'Hak sumber harus internal, CC BY, atau CC BY-SA sebelum materi dipublikasikan.',
        requestId,
      );
    }

    // The outcome id is either a tenant outcome uuid or the derived official CP
    // id (`<officialSubjectId>-cp`). Official ids have no DB row yet, so the
    // parent chain is materialized on demand — otherwise the insert would have
    // no FK parent and the caller would be stuck.
    let p: {
      id: string;
      subject_id: string;
      phase_id: string;
      grade_id: string;
      curriculum_id: string;
      tenant_id: string;
    };
    if (isUuid(body.outcomeId)) {
      const parent = await pool.query(
        `SELECT id, subject_id, phase_id, grade_id, curriculum_id, tenant_id FROM outcomes WHERE id = $1 AND NOT archived AND tenant_id=COALESCE($2::uuid,(SELECT id FROM tenants WHERE slug='official-kemendikdasmen')) LIMIT 1`,
        [body.outcomeId, actor?.workspaceId ?? null],
      );
      if (!parent.rows[0]) return notFoundError(reply, 'CP/Outcome tidak ditemukan.', requestId);
      p = parent.rows[0] as typeof p;
    } else {
      const officialSubjectId = officialSubjectIdFromOutcomeId(body.outcomeId);
      if (!officialSubjectId) return notFoundError(reply, 'CP/Outcome tidak ditemukan.', requestId);
      try {
        const chain = await materializeOfficialOutcome(
          pool,
          officialSubjectId,
          request.jwtUser?.workspaceId ?? null,
        );
        p = {
          id: chain.outcomeId,
          subject_id: chain.subjectId,
          phase_id: chain.phaseId,
          grade_id: chain.gradeId,
          curriculum_id: chain.curriculumId,
          tenant_id: chain.tenantId,
        };
      } catch (err) {
        if (err instanceof OfficialOutcomeNotFound) {
          return notFoundError(reply, 'CP/Outcome tidak ditemukan.', requestId);
        }
        throw err;
      }
    }

    const details = body.details ?? {};
    if (
      typeof details !== 'object' ||
      Array.isArray(details) ||
      JSON.stringify(details).length > 20000
    )
      return validationError(reply, 'Periksa detail materi.', requestId);
    if (details.chapterId || details.subchapterId) {
      const scope = [details.catalogGrade, details.catalogSubject, details.curriculum].join('|');
      const node = (
        await pool.query(
          `SELECT n.label AS chapter,sub.label AS subchapter FROM catalog_nodes n LEFT JOIN catalog_nodes sub ON sub.parent_id=n.id AND sub.id::text=$4 WHERE n.scope=$1 AND n.tenant_id=$2 AND n.id::text=$3 AND n.parent_id IS NULL`,
          [scope, p.tenant_id, details.chapterId, details.subchapterId || null],
        )
      ).rows[0];
      if (!node || (details.subchapterId && !node.subchapter))
        return validationError(reply, 'Bab dan subbab tidak sesuai.', requestId);
      details.chapter = node.chapter;
      details.subchapter = node.subchapter || '';
    }
    if (details.catalogSubject || details.publicCatalog) {
      const sid = String(details.catalogSubject);
      const ref = resolveOfficialSubject(sid);
      const chain = ref
        ? await findMaterializedOfficialChain(pool, sid, actor?.workspaceId ?? null)
        : null;
      const valid = ref
        ? chain?.subjectId === p.subject_id &&
          listOfficialMaterials(String(details.catalogGrade), sid).length > 0
        : sid === p.subject_id &&
          (
            await pool.query(
              `SELECT 1 FROM grades g JOIN subjects s ON s.grade_id=g.id WHERE g.id=$1 AND s.id=$2 AND (g.id::text=$3 OR g.code='official-extension-'||$3) AND (NOT $4 OR s.code LIKE 'forma-subject-%')`,
              [p.grade_id, sid, details.catalogGrade, details.publicCatalog === true],
            )
          ).rowCount;
      if (!valid) return validationError(reply, 'Kelas, mapel dan CP tidak cocok.', requestId);
    }
    try {
      // One transaction so a failed publish (material_versions insert or the
      // published_version update) cannot leave a half-created material behind.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = body.id
          ? await client.query(
              `UPDATE materials SET code=$1,kind=$2,title=$3,source_rights=$4,details=$5,current_version=current_version+1,published_version=NULL,updated_at=now()
        WHERE id=$6 AND tenant_id=$7 AND outcome_id=$8 AND current_version=$9 AND NOT archived RETURNING *`,
              [
                body.code.trim(),
                body.kind,
                body.title.trim(),
                body.sourceRights,
                details,
                body.id,
                p.tenant_id,
                p.id,
                body.revision,
              ],
            )
          : await client.query(
              `INSERT INTO materials(outcome_id,subject_id,phase_id,grade_id,curriculum_id,tenant_id,code,kind,title,source_rights,ordering,details)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,$11) RETURNING *`,
              [
                p.id,
                p.subject_id,
                p.phase_id,
                p.grade_id,
                p.curriculum_id,
                p.tenant_id,
                body.code.trim(),
                body.kind,
                body.title.trim(),
                body.sourceRights,
                details,
              ],
            );
        const item = result.rows[0];
        if (!item) {
          await client.query('ROLLBACK');
          return validationError(reply, 'Materi berubah. Muat ulang.', requestId);
        }
        if (publish) {
          await client.query(
            'INSERT INTO material_versions(material_id,version,payload,published_by) VALUES($1,$2,$3,$4)',
            [item.id, item.current_version, item, actor?.userId ?? null],
          );
          await client.query('UPDATE materials SET published_version=current_version WHERE id=$1', [
            item.id,
          ]);
        }
        await client.query('COMMIT');
        await auditLog(
          db,
          actor?.userId ?? 'unknown',
          'catalog.material.create',
          'material',
          item.id,
          { publish },
        );
        return reply
          .status(201)
          .send({ data: { id: item.id, title: item.title, published: publish } });
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      if ((err as { code?: string }).code === '23505')
        return validationError(reply, 'Kode materi sudah digunakan pada CP ini.', requestId);
      throw err;
    }
  });

  // DELETE /v1/admin/catalog/grades/:id  (soft delete → archived)
  app.delete('/v1/admin/catalog/grades/:id', { preHandler: adminGuard }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const requestId = getRequestId(request);
    const actor = request.jwtUser;

    if (db && getPool(db)) {
      if (!isUuid(id))
        return validationError(reply, 'Referensi resmi tidak dapat diubah.', requestId);
      const result = await getPool(db)!.query(
        `UPDATE grades SET published_version=$3,updated_at=now() WHERE id=$1 AND tenant_id=COALESCE($2::uuid,(SELECT id FROM tenants WHERE slug='official-kemendikdasmen')) AND code LIKE 'forma-%' RETURNING id`,
        [id, actor?.workspaceId ?? null, null],
      );
      if (!result.rowCount) return notFoundError(reply, 'Data tidak tersedia.', requestId);
      return { data: { id, archived: true } };
    }
    const item = FALLBACK_GRADES.find((g) => g.id === id);
    if (!item) {
      return notFoundError(reply, `Grade '${id}' tidak ditemukan.`, requestId);
    }

    item.status = 'archived';

    await auditLog(db, actor?.userId ?? 'unknown', 'catalog.grade.delete', 'grade', id, {});

    return reply.status(200).send({ data: { id, archived: true } });
  });

  // DELETE /v1/admin/catalog/subjects/:id  (soft delete → archived)
  app.delete(
    '/v1/admin/catalog/subjects/:id',
    { preHandler: adminGuard },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const requestId = getRequestId(request);
      const actor = request.jwtUser;

      if (db && getPool(db)) {
        if (!isUuid(id))
          return validationError(reply, 'Referensi resmi tidak dapat diubah.', requestId);
        const result = await getPool(db)!.query(
          `UPDATE subjects SET published_version=$3,updated_at=now() WHERE id=$1 AND tenant_id=COALESCE($2::uuid,(SELECT id FROM tenants WHERE slug='official-kemendikdasmen')) AND code LIKE 'forma-%' RETURNING id`,
          [id, actor?.workspaceId ?? null, null],
        );
        if (!result.rowCount) return notFoundError(reply, 'Data tidak tersedia.', requestId);
        return { data: { id, archived: true } };
      }
      const item = FALLBACK_SUBJECTS.find((s) => s.id === id);
      if (!item) {
        return notFoundError(reply, `Subject '${id}' tidak ditemukan.`, requestId);
      }

      item.status = 'archived';

      await auditLog(db, actor?.userId ?? 'unknown', 'catalog.subject.delete', 'subject', id, {});

      return reply.status(200).send({ data: { id, archived: true } });
    },
  );
}
