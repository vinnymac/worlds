import type { WorldCapabilities } from '@workflow/world';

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
