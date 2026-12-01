import { WorkflowRunSchema, type Event, type Step, type WorkflowRun } from '@workflow/world';

export function projectRun(run: WorkflowRun, event: Event): WorkflowRun {
  const updatedAt = event.createdAt;
  const completedAt = updatedAt;
  switch (event.eventType) {
    case 'run_started':
      return WorkflowRunSchema.parse({
        ...run,
        status: 'running',
        startedAt: run.startedAt ?? updatedAt,
        updatedAt,
      });
    case 'run_completed':
      return WorkflowRunSchema.parse({
        ...run,
        status: 'completed',
        output: event.eventData?.output,
        updatedAt,
        completedAt,
      });
    case 'run_failed':
      return WorkflowRunSchema.parse({
        ...run,
        status: 'failed',
        error: event.eventData.error,
        errorCode: event.eventData.errorCode,
        updatedAt,
        completedAt,
      });
    case 'run_cancelled':
      return WorkflowRunSchema.parse({ ...run, status: 'cancelled', updatedAt, completedAt });
    default:
      throw new Error('Unexpected run projection event ' + event.eventType);
  }
}

export function projectStep(step: Step, event: Event): Step {
  const updatedAt = event.createdAt;
  switch (event.eventType) {
    case 'step_started':
      return {
        ...step,
        status: 'running',
        attempt: step.attempt + 1,
        startedAt: step.startedAt ?? updatedAt,
        retryAfter: undefined,
        updatedAt,
      };
    case 'step_completed':
      return {
        ...step,
        status: 'completed',
        output: event.eventData?.result,
        completedAt: updatedAt,
        updatedAt,
      };
    case 'step_failed':
      return {
        ...step,
        status: 'failed',
        error: event.eventData.error,
        completedAt: updatedAt,
        updatedAt,
      };
    case 'step_retrying':
      return {
        ...step,
        status: 'pending',
        error: event.eventData.error,
        retryAfter: event.eventData.retryAfter,
        updatedAt,
      };
    default:
      throw new Error('Unexpected step projection event ' + event.eventType);
  }
}
