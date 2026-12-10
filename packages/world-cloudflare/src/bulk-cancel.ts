import {
  BulkCancelWorkflowRunsRequestSchema,
  type BulkCancelWorkflowRunResult,
  type Storage,
} from '@workflow/world';
import { WorkflowRunNotFoundError } from '@workflow/errors';

export function bulkCancel(storage: Storage): NonNullable<Storage['runs']['cancelMany']> {
  return async (request) => {
    const { runIds, cancelReason } = BulkCancelWorkflowRunsRequestSchema.parse(request);
    const results: BulkCancelWorkflowRunResult[] = [];
    for (const runId of runIds) {
      try {
        const params = { resolveData: 'none' as const, cancelIfActive: true };
        const result = await storage.events.create(
          runId,
          { eventType: 'run_cancelled', eventData: { cancelReason } },
          params,
        );
        if (!result.run) throw new Error('Cancellation returned no run');
        if (result.run.status !== 'cancelled')
          results.push({ runId, outcome: 'not_cancellable', status: result.run.status });
        else
          results.push({
            runId,
            outcome:
              result.event || ('bulkCancelled' in result && result.bulkCancelled)
                ? 'cancelled'
                : 'already_cancelled',
          });
      } catch (error) {
        if (WorkflowRunNotFoundError.is(error)) results.push({ runId, outcome: 'not_found' });
        else results.push({ runId, outcome: 'failed', code: 'cancel_failed', retryable: true });
      }
    }
    const count = (outcome: BulkCancelWorkflowRunResult['outcome']) =>
      results.filter((r) => r.outcome === outcome).length;
    return {
      results,
      summary: {
        requested: results.length,
        cancelled: count('cancelled'),
        alreadyCancelled: count('already_cancelled'),
        notCancellable: count('not_cancellable'),
        notFound: count('not_found'),
        failed: count('failed'),
      },
    };
  };
}
