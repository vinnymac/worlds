import type { WorldCapabilities } from '@workflow/world';

// Left out (each fails closed):
// invoke: deliveries are asynchronous HTTP POSTs; nothing keeps one runner per run processing inputs.
// resolvedHookResume: The storage API has no cached Hook delivery endpoint.
// deploymentAffinity: getDeploymentId returns a synthetic id, not an immutable build.

/** Only what this World enforces; every absent capability fails closed. */
export const capabilities: WorldCapabilities = {
  // run_created and the resilient run_started store the code on the run.
  dynamicWorkflowCode: true,
  // The token transfer, the owner's disposal and the claimer's creation
  // commit in one script; a delivery commits only while its hook exists.
  hookForceClaim: true,
  // The append script answers a claimed resume ID with its first event and
  // claims a new one with the event it appends.
  hookResumeDedup: true,
  // A run's end keeps a hook whose retention runs on, expiring it then.
  hookRetention: { active: true },
  // run_created admits the start Hook in the script that creates the run.
  atomicStartHook: { active: true },
  // A spec 9 run's orchestrator deliveries hold a per-run lease; the others
  // park in the delayed set until its release wakes them. Step messages skip it.
  maxConcurrency: true,
  // Every append script checks and advances the run's in-band count.
  inBandFence: true,
  // One script checks the key's arrival time and commits the decided event.
  rateLimits: true,
  // events.createBatch plans the batch in JS and commits it in one script that
  // rechecks every read, so its rate events take consecutive slots in order.
  rateEventsInBatch: true,
};
