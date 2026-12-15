import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiError } from '../../../../common/errors/envelope.js';
import type { QueueStore } from '../../../../infrastructure/queue/adapters/queue-store.js';
import { submitToSharedStore } from '../../../../infrastructure/queue/adapters/http/jobRoutes.js';
import { IdempotencyKeyReusedError } from '../../../../infrastructure/queue/domain/errors.js';
import type { PlanService } from '../../../plans/application/PlanService.js';
import { QuotaExceededError } from '../../../plans/domain/errors.js';
import type { AssessmentService } from '../../application/AssessmentService.js';
import type { FinalizationService } from '../../application/FinalizationService.js';
import type { Assessment, AssessmentsStore, Difficulty } from '../../domain/Assessment.js';
import type { QuestionReviewStore } from '../../domain/QuestionReview.js';
import { normalizeQuestionGenerationContext } from '../../domain/QuestionGeneration.js';
import {
  assessmentPrivateAuth,
  jwtActor,
  jwtWorkspace,
  type AssessmentRouteAuthOptions,
} from './privateAuth.js';

type Options = {
  auth: AssessmentRouteAuthOptions;
  service: AssessmentService;
  store: AssessmentsStore;
  reviews: QuestionReviewStore;
  finalization: FinalizationService;
  queue: QueueStore;
  plan: PlanService | null;
};
type CreateBody = {
  title?: string;
  sourceMode: 'catalog' | 'own_pdf' | 'catalog_and_own_pdf';
  sourceIds?: string[];
  gradeId: string;
  curriculumVersionId: string;
  subjectId: string;
  materialIds: string[];
  assessmentType: string;
  difficulty: Difficulty | 'mixed';
  questionCount: number;
  reviewMode: string;
  teacherFocus?: string;
  exampleQuestion?: string;
};
const text = { type: 'string', minLength: 1, pattern: '\\S' };
const ids = { type: 'array', items: text };
const createSchema = {
  type: 'object',
  required: [
    'sourceMode',
    'gradeId',
    'curriculumVersionId',
    'subjectId',
    'materialIds',
    'assessmentType',
    'difficulty',
    'questionCount',
    'reviewMode',
  ],
  properties: {
    title: text,
    sourceMode: { enum: ['catalog', 'own_pdf', 'catalog_and_own_pdf'] },
    sourceIds: ids,
    gradeId: text,
    curriculumVersionId: text,
    subjectId: text,
    materialIds: { ...ids, minItems: 1 },
    assessmentType: { enum: ['practice', 'daily', 'midterm', 'final', 'tka'] },
    difficulty: { enum: ['easy', 'medium', 'hard', 'mixed'] },
    questionCount: { type: 'integer', minimum: 5, maximum: 50 },
    reviewMode: { enum: ['quick', 'detail'] },
    teacherFocus: { type: 'string', maxLength: 500 },
    exampleQuestion: { type: 'string', maxLength: 3000 },
  },
};
const uuid = { type: 'string', format: 'uuid' };
const params = { type: 'object', required: ['assessmentId'], properties: { assessmentId: uuid } };
type Params = { assessmentId: string };
const root = '/v1/assessments';
const item = root + '/:assessmentId';
const levels: Difficulty[] = ['easy', 'medium', 'hard'];
const statuses = {
  created: 'queued',
  queued: 'queued',
  running: 'generating',
  retry_wait: 'queued',
  succeeded: 'completed',
  partially_succeeded: 'partially_failed',
  failed: 'failed',
  dead_letter: 'failed',
  cancelled: 'cancelled',
};

function conflict(r: FastifyRequest): never {
  throw new ApiError({
    code: 'STATE_CONFLICT',
    status: 409,
    message: 'Assessment is not ready for this operation.',
    requestId: r.id,
  });
}
function key(r: FastifyRequest) {
  return createHash('sha256')
    .update(JSON.stringify([jwtActor(r), r.routeOptions.url, r.headers['idempotency-key']]))
    .digest('hex');
}

async function enqueue(
  o: Options,
  r: FastifyRequest,
  operation: 'assessment_generation' | 'export_pdf',
  payload: Record<string, unknown>,
) {
  try {
    const job = await submitToSharedStore(o.queue, {
      workspaceId: jwtWorkspace(r),
      actorId: jwtActor(r),
      operation,
      payload,
      idempotencyKey: key(r),
      quotaUnits: operation === 'export_pdf' ? 0 : 1,
    });
    return {
      jobId: job.jobId,
      status:
        job.status === 'running' && operation === 'export_pdf' ? 'rendering' : statuses[job.status],
    };
  } catch (e) {
    if (e instanceof IdempotencyKeyReusedError)
      throw new ApiError({
        code: 'IDEMPOTENCY_KEY_REUSED',
        status: 409,
        message: 'Idempotency key already used.',
        requestId: r.id,
      });
    throw e;
  }
}

export function registerLegacyAssessmentRoutes(app: FastifyInstance, o: Options) {
  // JWT and current membership are authoritative for all five operations.
  const preHandler = [
    ...assessmentPrivateAuth(o.auth),
    async (r: FastifyRequest) => {
      if (r.headers['x-workspace-id'] !== jwtWorkspace(r))
        throw new ApiError({
          code: 'PERMISSION_DENIED',
          status: 403,
          message: 'Workspace mismatch.',
          requestId: r.id,
        });
      if (r.method === 'POST') {
        const k = r.headers['idempotency-key'];
        if (typeof k !== 'string' || k.length < 16 || k.length > 128 || !r.headers['x-csrf-token'])
          throw new ApiError({
            code: 'VALIDATION_FAILED',
            requestId: r.id,
            message: 'Missing or invalid write headers.',
          });
      }
    },
  ];
  async function describe(a: Assessment, detail: boolean) {
    const v = await o.store.getVersionByNumber(a.workspaceId, a.id, a.currentVersion);
    const snapshot = v?.configSnapshot;
    const final = v && (await o.finalization.isFinalized(a.workspaceId, v.id));
    const status =
      a.status === 'archived'
        ? 'archived'
        : final
          ? 'final'
          : a.status === 'ready'
            ? 'review'
            : a.status === 'failed'
              ? 'draft'
              : a.status;
    const summary = {
      id: a.id,
      title: a.title,
      status,
      updatedAt: a.updatedAt,
      gradeLabel: snapshot?.gradeLabel || snapshot?.gradeId || '',
      subjectLabel: snapshot?.subjectLabel || snapshot?.subjectId || '',
    };
    if (!detail) return summary;
    const questions = v ? await o.reviews.listByAssessmentVersion(a.workspaceId, v.id) : [];
    return {
      ...summary,
      currentVersion: a.currentVersion,
      questionCount: questions.length || snapshot?.blueprintItems?.length || 0,
      reviewedCount: questions.filter((q) => q.status !== 'pending').length,
    };
  }
  app.get<{ Querystring: { limit?: number; cursor?: string } }>(
    root,
    {
      preHandler,
      schema: {
        querystring: {
          type: 'object',
          properties: { limit: { type: 'integer', minimum: 1, maximum: 100 }, cursor: uuid },
        },
      },
    },
    async (r) => {
      const { limit = 20, cursor } = r.query;
      const rows = await o.store.listAssessments(jwtWorkspace(r), {
        limit: limit + 1,
        ...(cursor ? { cursor } : {}),
      });
      const hasMore = rows.length > limit;
      const data = await Promise.all(rows.slice(0, limit).map((a) => describe(a, false)));
      return { data, page: { hasMore, nextCursor: hasMore ? data.at(-1)?.id : null } };
    },
  );
  app.get<{ Params: Params }>(item, { preHandler, schema: { params } }, async (r) => {
    const { assessment } = await o.service.getAssessment(
      jwtWorkspace(r),
      r.params.assessmentId,
      r.id,
    );
    return { data: await describe(assessment, true) };
  });
  app.post<{ Body: CreateBody }>(
    root,
    { preHandler, schema: { body: createSchema } },
    async (r, reply) => {
      const b = r.body,
        workspaceId = jwtWorkspace(r),
        idempotencyKey = key(r);
      const sourceUploadIds = b.sourceIds ?? [];
      if ((b.sourceMode === 'catalog') !== !sourceUploadIds.length)
        throw new ApiError({
          code: 'VALIDATION_FAILED',
          message: 'Source selection does not match sourceMode.',
          requestId: r.id,
        });
      const prior = await o.queue.getIdempotency({
        workspaceId,
        operation: 'assessment_generation',
        key: idempotencyKey,
      });
      if (!prior) {
        if (!o.plan)
          throw new ApiError({
            code: 'INTERNAL_ERROR',
            status: 503,
            message: 'Generation service unavailable.',
            requestId: r.id,
          });
        const device = r.headers['x-trial-device-token'];
        try {
          await o.plan.assertQuota(
            workspaceId,
            workspaceId,
            typeof device === 'string' ? device : undefined,
          );
        } catch (e) {
          if (e instanceof QuotaExceededError)
            throw new ApiError({
              code: 'RATE_LIMITED',
              status: 429,
              message: 'Generation quota exhausted.',
              requestId: r.id,
            });
          throw e;
        }
      }
      const generationContext = normalizeQuestionGenerationContext({
        ...b,
        sourceMode:
          b.sourceMode === 'own_pdf'
            ? 'pdf'
            : b.sourceMode === 'catalog_and_own_pdf'
              ? 'catalog_and_pdf'
              : 'catalog',
      });
      const blueprintItems = Array.from({ length: b.questionCount }, (_, sequence) => ({
        sequence,
        questionType: 'multiple_choice' as const,
        difficulty: b.difficulty === 'mixed' ? levels[sequence % 3]! : b.difficulty,
        sourceUploadId: sourceUploadIds.length
          ? (sourceUploadIds[sequence % sourceUploadIds.length] ?? null)
          : null,
      }));
      const { assessment, version } = await o.service.createConfig({
        workspaceId,
        creatorUserId: jwtActor(r),
        requestId: r.id,
        idempotencyKey,
        title: b.title?.trim() || [b.subjectId, b.gradeId, b.assessmentType].join(' · '),
        curriculumVersionId: b.curriculumVersionId,
        subjectId: b.subjectId,
        gradeId: b.gradeId,
        assessmentType: b.assessmentType,
        reviewMode: b.reviewMode,
        generationContext,
        blueprintItems,
        sourceUploadIds,
      });
      const assessmentId = assessment.id;
      if (assessment.status === 'draft')
        await o.store.updateAssessment({ workspaceId, id: assessmentId, status: 'generating' });
      const job = await enqueue(o, r, 'assessment_generation', {
        assessmentId,
        assessmentVersionId: version.id,
        generationContext,
        blueprintItems,
      });
      return reply.code(201).send({ data: { assessmentId, ...job } });
    },
  );
  app.post<{ Params: Params }>(
    item + '/finalize',
    { preHandler, schema: { params } },
    async (r) => {
      const workspaceId = jwtWorkspace(r);
      const { assessment, version } = await o.service.getAssessment(
        workspaceId,
        r.params.assessmentId,
        r.id,
      );
      if (!version || assessment.status !== 'ready') return conflict(r);
      const questions = await o.reviews.listByAssessmentVersion(workspaceId, version.id);
      if (!questions.length || questions.some((q) => q.status !== 'accepted')) return conflict(r);
      await o.finalization.finalizeAssessmentVersion(workspaceId, version.id, jwtActor(r));
      return { data: await describe(assessment, true) };
    },
  );
  app.post<{
    Params: Params;
    Body: { format: 'pdf'; includeAnswerKey?: boolean; includeExplanation?: boolean };
  }>(
    item + '/exports',
    {
      preHandler,
      schema: {
        params,
        body: {
          type: 'object',
          required: ['format'],
          properties: {
            format: { const: 'pdf' },
            includeAnswerKey: { type: 'boolean' },
            includeExplanation: { type: 'boolean' },
          },
        },
      },
    },
    async (r, reply) => {
      const workspaceId = jwtWorkspace(r);
      const { assessment, version } = await o.service.getAssessment(
        workspaceId,
        r.params.assessmentId,
        r.id,
      );
      if (
        !version ||
        assessment.status !== 'ready' ||
        !(await o.finalization.isFinalized(workspaceId, version.id))
      )
        return conflict(r);
      const data = await enqueue(o, r, 'export_pdf', {
        assessmentId: assessment.id,
        assessmentVersionId: version.id,
        includeAnswerKey: r.body.includeAnswerKey ?? true,
        includeExplanation: r.body.includeExplanation ?? false,
      });
      return reply.code(202).send({ data });
    },
  );
}
