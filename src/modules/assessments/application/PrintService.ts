import { finalQuestions } from './finalQuestions.js';
/**
 * B5-01 — Print service: builds a versioned PrintDocument DTO from
 * an accepted/finalized assessment.
 *
 * Tenant isolation: every public method requires workspaceId.
 * No external I/O — pure domain assembly. Storage/PDF is B5-02's concern.
 */

import {
  PRINT_DTO_VERSION,
  type PrintDocument,
  type PrintQuestion,
} from '../domain/PrintDocument.js';
import type { AssessmentsStore } from '../domain/Assessment.js';
import type { QuestionReviewStore } from '../domain/QuestionReview.js';
import { ApiError } from '../../../common/errors/envelope.js';

export interface PrintServiceOptions {
  assessmentsStore: AssessmentsStore;
  reviewStore: QuestionReviewStore;
  clock?: () => Date;
}

export class PrintService {
  private readonly clock: () => Date;

  constructor(private readonly options: PrintServiceOptions) {
    this.clock = options.clock ?? (() => new Date());
  }

  /**
   * Build a PrintDocument DTO for the given assessment.
   *
   * @throws ApiError RESOURCE_NOT_FOUND (404) if assessment not found for this workspace
   * @throws ApiError STATE_CONFLICT (409) if assessment is not finalized
   */
  async buildPrintDocument(
    workspaceId: string,
    assessmentId: string,
    requestId: string,
    versionId?: string,
  ): Promise<PrintDocument> {
    const assessment = await this.options.assessmentsStore.getAssessmentById(
      workspaceId,
      assessmentId,
    );
    if (!assessment) {
      throw new ApiError({
        code: 'RESOURCE_NOT_FOUND',
        message: `Assessment not found: ${assessmentId}`,
        status: 404,
        requestId,
      });
    }

    const version = versionId
      ? await this.options.assessmentsStore.getVersionById(workspaceId, versionId)
      : await this.options.assessmentsStore.getLatestVersion(workspaceId, assessmentId);
    if (!version || version.assessmentId !== assessmentId) {
      throw new ApiError({
        code: 'RESOURCE_NOT_FOUND',
        message: 'Assessment version not found',
        status: 404,
        requestId,
      });
    }

    const { questions, finalization } = await finalQuestions(
      this.options.reviewStore,
      workspaceId,
      version.id,
      requestId,
    );

    const printQuestions: PrintQuestion[] = questions.map((q) => ({
      sequence: q.blueprintSequence,
      questionType: q.questionType,
      difficulty: q.difficulty,
      stem: q.stem,
      options: q.options.map((o) => ({ key: o.key, text: o.text })),
      answer: q.answer,
      explanation: q.explanation,
    }));

    const doc: PrintDocument = {
      meta: {
        dtoVersion: PRINT_DTO_VERSION,
        assessmentId: assessment.id,
        assessmentVersion: version.version,
        workspaceId: assessment.workspaceId,
        title: assessment.title,
        ...(version.configSnapshot.assessmentType
          ? { assessmentType: version.configSnapshot.assessmentType }
          : {}),
        ...(version.configSnapshot.academicYear
          ? { academicYear: version.configSnapshot.academicYear }
          : {}),
        ...(version.configSnapshot.subjectLabel
          ? { subjectLabel: version.configSnapshot.subjectLabel }
          : {}),
        ...(version.configSnapshot.gradeLabel
          ? { gradeLabel: version.configSnapshot.gradeLabel }
          : {}),
        finalizedAt: finalization.finalizedAt,
        generatedAt: this.clock().toISOString(),
      },
      questions: printQuestions,
    };

    return doc;
  }
}
