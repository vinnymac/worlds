import { workflowCode } from './approval.mjs';
import { createWorkflowWorker } from './worker.mjs';
export { WorkflowRunDO, StreamDO } from './worker.mjs';

const worker = createWorkflowWorker(workflowCode);
export default { queue: worker.queue };
