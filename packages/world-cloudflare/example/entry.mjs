// The app's build supplies its workflow bundle as source text and imports
// its compiled host steps for their registration side effects.
import { workflowCode } from './compiled-workflows.mjs';
import './compiled-steps.mjs';
import { createWorkflowWorker } from './worker.mjs';
export { WorkflowRunDO, StreamDO } from './worker.mjs';

const worker = createWorkflowWorker(workflowCode);
export default { queue: worker.queue };
