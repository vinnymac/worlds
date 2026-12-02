import type { WorldCapabilities } from '@workflow/world';

// invoke: The queue supports asynchronous delivery only.
// experimental_queueHold: The sender cannot claim a queued message for inline execution.
// resolvedHookResume: The storage API has no cached Hook delivery endpoint.
// deploymentAffinity: Deployment IDs do not route deliveries to immutable builds.
export const capabilities = {
  hookRetention: { active: true },
  hookForceClaim: true,
  hookResumeDedup: true,
  dynamicWorkflowCode: true,
  inBandFence: true,
  maxConcurrency: true,
  rateLimits: true,
  rateEventsInBatch: true,
  atomicStartHook: { active: true },
} satisfies WorldCapabilities;
