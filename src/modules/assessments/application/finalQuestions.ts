import type { AssessmentsStore } from '../domain/Assessment.js';
import type { ShareLink } from '../domain/ShareLink.js';
import { ApiError } from '../../../common/errors/envelope.js';
import type { QuestionReviewStore } from '../domain/QuestionReview.js';

export async function finalQuestions(
  store: QuestionReviewStore,
  workspaceId: string,
  versionId: string,
  requestId: string,
) {
  const finalization = await store.getFinalization(workspaceId, versionId);
  if (!finalization) {
    throw new ApiError({
      code: 'STATE_CONFLICT',
      message: 'Assessment must be finalized before printing or sharing this version.',
      status: 409,
      requestId,
    });
  }

  const questions = (await store.listByAssessmentVersion(workspaceId, versionId))
    .filter((q) => q.status === 'accepted')
    .sort((a, b) => a.blueprintSequence - b.blueprintSequence);
  if (
    !questions.length ||
    new Set(questions.map((q) => q.originalQuestionId)).size !== questions.length
  ) {
    throw new ApiError({
      code: 'STATE_CONFLICT',
      message: 'Final questions are unavailable.',
      status: 409,
      requestId,
    });
  }
  return { questions, finalization };
}

export async function sharedExam(
  stores: { assessmentsStore: AssessmentsStore; reviewStore: QuestionReviewStore },
  link: ShareLink,
  requestId: string,
) {
  const { workspaceId, assessmentId, assessmentVersionId } = link;
  const assessment = await stores.assessmentsStore.getAssessmentById(workspaceId, assessmentId);
  const version = assessmentVersionId
    ? await stores.assessmentsStore.getVersionById(workspaceId, assessmentVersionId)
    : null;
  if (
    !assessment ||
    assessment.status !== 'ready' ||
    !version ||
    version.assessmentId !== assessmentId
  ) {
    throw new ApiError({
      code: 'RESOURCE_NOT_FOUND',
      message: 'Assessment tidak tersedia.',
      status: 404,
      requestId,
    });
  }
  const { questions } = await finalQuestions(
    stores.reviewStore,
    workspaceId,
    version.id,
    requestId,
  );
  return { assessment, version, questions };
}
