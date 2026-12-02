import { start, resumeHook, getRun } from 'workflow/api';
import { createWorkflowWorker } from './worker.mjs';
export { StreamDO, WorkflowRunDO } from './worker.mjs';

import { workflowCode, workflowId } from './approval.mjs';

const worker = createWorkflowWorker(workflowCode);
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
