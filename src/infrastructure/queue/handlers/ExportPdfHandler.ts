/**
 * Handler for export_pdf jobs.
 *
 * Renders finalized assessment to PDF format using the configured RenderAdapter.
 * In development/CI the StubHtmlToPdfAdapter is used; in production the adapter
 * is selected via the PDF_RENDERER env var (see createRenderAdapter).
 */
import type { PrintService } from '../../../modules/assessments/application/PrintService.js';
import { renderAssessmentPdf } from '../../../modules/assessments/application/PdfDocumentRenderer.js';
import type { StorageAdapter } from '../../storage/StorageAdapter.js';
import type { JobHandler, JobContext, JobResult } from '../domain/JobHandler.js';
import type { RenderAdapter } from '../../pdf/RenderAdapter.js';
import { createRenderAdapter } from '../../pdf/createRenderAdapter.js';

export class ExportPdfHandler implements JobHandler {
  readonly kind = 'export_pdf' as const;

  private readonly renderer: RenderAdapter;

  constructor(
    renderer: RenderAdapter = createRenderAdapter(),
    private readonly services?: { print: PrintService; storage: StorageAdapter },
  ) {
    this.renderer = renderer;
  }

  async handle(context: JobContext): Promise<JobResult> {
    const { payload, signal } = context;

    if (signal.aborted) {
      return { status: 'failure', error: { code: 'CANCELLED', message: 'Job was cancelled' } };
    }

    console.log(
      `[ExportPdfHandler] Processing job ${context.jobId} for workspace ${context.workspaceId}`,
    );

    try {
      if (this.services) {
        if (typeof payload.assessmentId !== 'string') throw new Error('Missing assessment');
        const doc = await this.services.print.buildPrintDocument(
          context.workspaceId,
          payload.assessmentId,
          context.jobId,
          typeof payload.assessmentVersionId === 'string' ? payload.assessmentVersionId : undefined,
        );
        const copy = payload.includeAnswerKey === false ? 'student' : 'teacher';
        if (payload.includeExplanation !== true) {
          doc.questions = doc.questions.map((q) => ({ ...q, explanation: '' }));
        }
        const bytes = await renderAssessmentPdf(doc, copy);
        if (signal.aborted)
          return { status: 'failure', error: { code: 'CANCELLED', message: 'Job was cancelled' } };
        const stored = await this.services.storage.putObject({
          key: 'exports/' + context.jobId + '.pdf',
          contentType: 'application/pdf',
          body: bytes,
        });
        return {
          status: 'success',
          output: {
            assessmentId: doc.meta.assessmentId,
            exportId: context.jobId,
            format: 'pdf',
            mediaType: 'application/pdf',
            sizeBytes: stored.byteSize,
            checksumSha256: stored.checksumSha256,
          },
        };
      }
      // Standalone renderer smoke tests have no database or storage.
      const html = `<html><body><h1>Assessment ${String(payload.assessmentId)}</h1></body></html>`;
      const artifact = await this.renderer.renderPdf(html, { pageFormat: 'A4' });

      return {
        status: 'success',
        output: {
          assessmentId: payload.assessmentId,
          exportId: payload.exportId,
          format: 'pdf',
          mediaType: artifact.mediaType,
          sizeBytes: artifact.byteSize,
          checksumSha256: artifact.checksumSha256,
          rendererVersion: artifact.rendererVersion,
        },
      };
    } catch (err) {
      if (signal.aborted) {
        return { status: 'failure', error: { code: 'CANCELLED', message: 'Job was cancelled' } };
      }
      return {
        status: 'failure',
        error: {
          code: 'EXPORT_ERROR',
          message: err instanceof Error ? err.message : String(err),
          details: err,
        },
      };
    }
  }
}
