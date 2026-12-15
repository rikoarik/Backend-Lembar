import { finalQuestions, sharedExam } from '../../application/finalQuestions.js';
/**
 * B5-03 — HTTP routes for controlled share links.
 *
 * Endpoints:
 *   GET    /v1/shares                    — list share links by assessmentId (tenant-scoped)
 *   POST   /v1/shares                    — create share link (tenant-scoped)
 *   GET    /v1/shares/:token             — public access, validate token + expiry + title + questions (B4 fix)
 *   DELETE /v1/shares/:token/revoke      — revoke share link (owner only)
 *
 * Tenant isolation: workspaceId from x-workspace-id header.
 * Public endpoint (GET /:token) does not require workspace header.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

import { ApiError, buildErrorEnvelope } from '../../../../common/errors/envelope.js';
import type { ShareLinkService } from '../../application/ShareLinkService.js';
import type { AssessmentsStore } from '../../domain/Assessment.js';
import type { QuestionReviewStore } from '../../domain/QuestionReview.js';
import { assessmentPrivateAuth, jwtWorkspace } from './privateAuth.js';
import { rateLimit } from '../../../../common/security/rateLimit.js';

function getRequestId(request: FastifyRequest): string {
  return (request.headers['x-request-id'] as string | undefined) ?? 'unknown';
}

function handleError(err: unknown, request: FastifyRequest, reply: FastifyReply): void {
  if (err instanceof ApiError) {
    reply.status(err.status).send(err.toEnvelope());
    return;
  }
  reply.status(500).send(
    buildErrorEnvelope({
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
      requestId: getRequestId(request),
    }),
  );
}

interface CreateShareBody {
  assessmentId: string;
  ttlSeconds?: number;
}

export interface RegisterShareRoutesOptions {
  assessmentsStore: AssessmentsStore;
  reviewStore: QuestionReviewStore;
  jwtSecret: string;
}

export async function registerShareRoutes(
  app: FastifyInstance,
  service: ShareLinkService,
  options: RegisterShareRoutesOptions,
): Promise<void> {
  const { assessmentsStore, reviewStore } = options;
  const privateAuth = assessmentPrivateAuth({ jwtSecret: options.jwtSecret });

  /**
   * GET /v1/shares?assessmentId=<id>
   * List all share links for an assessment (tenant-scoped).
   * Requires x-workspace-id header.
   */
  app.get(
    '/v1/shares',
    { preHandler: privateAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const workspaceId = jwtWorkspace(request);

      const { assessmentId } = request.query as { assessmentId?: string };
      if (!assessmentId) {
        return reply.status(400).send(
          buildErrorEnvelope({
            code: 'VALIDATION_FAILED',
            message: 'assessmentId query param is required',
            requestId: getRequestId(request),
          }),
        );
      }

      try {
        const links = await service.listByAssessment(workspaceId, assessmentId);
        return reply.status(200).send({
          data: links.map((l) => ({
            id: l.id,
            token: l.token,
            assessmentId: l.assessmentId,
            expiresAt: l.expiresAt,
            revokedAt: l.revokedAt ?? null,
            createdAt: l.createdAt,
          })),
        });
      } catch (err) {
        handleError(err, request, reply);
      }
    },
  );

  /**
   * POST /v1/shares
   * Create share link with expiry TTL and high-entropy token.
   * Requires x-workspace-id header.
   */
  app.post(
    '/v1/shares',
    { preHandler: privateAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const workspaceId = jwtWorkspace(request);

      const body = request.body as CreateShareBody | undefined;
      if (!body?.assessmentId) {
        return reply.status(400).send(
          buildErrorEnvelope({
            code: 'VALIDATION_FAILED',
            message: 'assessmentId is required',
            requestId: getRequestId(request),
          }),
        );
      }

      try {
        const assessment = await assessmentsStore.getAssessmentById(workspaceId, body.assessmentId);
        const version = await assessmentsStore.getLatestVersion(workspaceId, body.assessmentId);
        if (!assessment || assessment.status !== 'ready' || !version)
          throw new ApiError({
            code: 'RESOURCE_NOT_FOUND',
            message: 'Assessment tidak tersedia untuk dibagikan.',
            requestId: getRequestId(request),
            status: 404,
          });
        await finalQuestions(reviewStore, workspaceId, version.id, getRequestId(request));
        const link = await service.createShareLink({
          workspaceId,
          assessmentId: body.assessmentId,
          assessmentVersionId: version.id,
          requestId: getRequestId(request),
          ...(body.ttlSeconds !== undefined ? { ttlSeconds: body.ttlSeconds } : {}),
        });
        return reply.status(201).send({
          data: {
            id: link.id,
            token: link.token,
            assessmentId: link.assessmentId,
            expiresAt: link.expiresAt,
            createdAt: link.createdAt,
          },
        });
      } catch (err) {
        handleError(err, request, reply);
      }
    },
  );

  /**
   * GET /v1/shares/:token
   * Public access: validate token + expiry.
   * B4 fix: returns assessment title + questions in addition to assessmentId.
   * No workspace header required (public endpoint).
   */
  app.get(
    '/v1/shares/:token',
    {
      preHandler: async (request, reply) => {
        rateLimit(request, reply, 'share-token-public', 30, 60_000);
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { token } = request.params as { token: string };

      try {
        const link = await service.validateToken(token, getRequestId(request));

        const {
          assessment,
          version,
          questions: reviewed,
        } = await sharedExam(options, link, getRequestId(request));
        const title = assessment.title;
        const questions = reviewed.map((q) => ({
          id: q.originalQuestionId,
          blueprintSequence: q.blueprintSequence,
          questionType: q.questionType,
          difficulty: q.difficulty,
          stem: q.stem,
          options: q.options.map(({ key, text }) => ({ key, text })),
        }));
        const snap = version.configSnapshot as unknown as Record<string, unknown>;
        const durationMinutes =
          typeof snap['durationMinutes'] === 'number' ? snap['durationMinutes'] : null;

        return reply.status(200).send({
          data: {
            assessmentId: link.assessmentId,
            title,
            expiresAt: link.expiresAt,
            ...(durationMinutes !== null ? { durationMinutes } : {}),
            questions,
          },
        });
      } catch (err) {
        handleError(err, request, reply);
      }
    },
  );

  /**
   * DELETE /v1/shares/:token/revoke
   * Revoke share link. Only the owning workspace can revoke.
   * Requires x-workspace-id header.
   */
  app.delete(
    '/v1/shares/:token/revoke',
    { preHandler: privateAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const workspaceId = jwtWorkspace(request);

      const { token } = request.params as { token: string };

      try {
        const revoked = await service.revokeShareLink(token, workspaceId, getRequestId(request));
        return reply.status(200).send({
          data: {
            id: revoked.id,
            token: revoked.token,
            revokedAt: revoked.revokedAt,
          },
        });
      } catch (err) {
        handleError(err, request, reply);
      }
    },
  );
}
