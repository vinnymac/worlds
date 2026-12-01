import type { WorldCapabilities } from '@workflow/world';

export const capabilities = {
  hookRetention: { active: true },
  hookForceClaim: true,
  dynamicWorkflowCode: true,
  atomicStartHook: { active: true },
} satisfies WorldCapabilities;
