import { start, resumeHook, getRun } from 'workflow/api';
import { createWorkflowWorker } from './worker.mjs';
export { StreamDO, WorkflowRunDO } from './worker.mjs';

const workflowId = 'workflow//fixture//approval';
const stepId = 'step//fixture//increment';
const code = `globalThis.__private_workflows.set("${workflowId}", async token => {
  const value = await globalThis[Symbol.for("WORKFLOW_USE_STEP")]("${stepId}")(41);
  await globalThis[Symbol.for("WORKFLOW_SLEEP")](1100);
  const decision = await globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({ token });
  return [value, decision];
});`;
(globalThis[Symbol.for('@workflow/core//registeredSteps')] ??= new Map()).set(
  stepId,
  async (value) => value + 1,
);

const worker = createWorkflowWorker(code);
export default {
  queue: worker.queue,
  async fetch(req, env) {
    const world = worker.initialize(env);
    const { pathname, searchParams } = new URL(req.url);
    const token = searchParams.get('token');
    if (pathname === '/start') return Response.json((await start({ workflowId }, [token])).runId);
    if (pathname === '/resume') return Response.json((await resumeHook(token, 'approved')).runId);
    const runId = searchParams.get('runId');
    const run = await world.runs.get(runId);
    const events = (await world.events.list({ runId })).data.map((e) => e.eventType);
    return Response.json({
      status: run.status,
      events,
      error: run.error,
      value: run.status === 'completed' ? await getRun(runId).returnValue : undefined,
    });
  },
};
