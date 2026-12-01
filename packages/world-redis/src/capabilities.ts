import type { WorldCapabilities } from '@workflow/world';

/** Only what this World enforces; every absent capability fails closed. */
export const capabilities: WorldCapabilities = {
  // run_created and the resilient run_started store the code on the run.
  dynamicWorkflowCode: true,
  // The token transfer, the owner's disposal and the claimer's creation
  // commit in one script; a delivery commits only while its hook exists.
  hookForceClaim: true,
  // A run's end keeps a hook whose retention runs on, expiring it then.
  hookRetention: { active: true },
  // run_created admits the start Hook in the script that creates the run.
  atomicStartHook: { active: true },
  // A spec 9 run's orchestrator deliveries hold a per-run lease; the others
  // park in the delayed set until its release wakes them. Step messages skip it.
  maxConcurrency: true,
  // Every append script checks and advances the run's in-band count.
  inBandFence: true,
  // One script checks the key's arrival time and commits the decided event;
  // rate events are single writes since this World has no events.createBatch.
  rateLimits: true,
};
