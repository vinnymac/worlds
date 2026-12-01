import type { WorldCapabilities } from '@workflow/world';

// invoke: The queue supports asynchronous delivery only.
// experimental_queueHold: The sender cannot claim a queued message for inline execution.
// hookResumeDedup: Event storage has no persistent (runId, resumeId) deduplication key.
// resolvedHookResume: Cached Hook delivery requires atomic resume deduplication.
// deploymentAffinity: Deployment IDs do not route deliveries to immutable builds.
export const capabilities = {
  hookRetention: { active: true },
  hookForceClaim: true,
  dynamicWorkflowCode: true,
  inBandFence: true,
  maxConcurrency: true,
  rateLimits: true,
  rateEventsInBatch: true,
  atomicStartHook: { active: true },
} satisfies WorldCapabilities;
