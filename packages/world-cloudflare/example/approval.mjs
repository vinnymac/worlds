export const workflowId = 'workflow//fixture//approval';
const stepId = 'step//fixture//increment';
export const workflowCode = `globalThis.__private_workflows.set("${workflowId}", async token => {
  const value = await globalThis[Symbol.for("WORKFLOW_USE_STEP")]("${stepId}")(41);
  await globalThis[Symbol.for("WORKFLOW_SLEEP")](1100);
  const decision = await globalThis[Symbol.for("WORKFLOW_CREATE_HOOK")]({ token });
  return [value, decision];
});`;
(globalThis[Symbol.for('@workflow/core//registeredSteps')] ??= new Map()).set(
  stepId,
  async (value) => value + 1,
);
