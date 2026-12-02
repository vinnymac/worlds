import type { Sql } from 'postgres';
import { debug } from './util.js';

export interface RunUpdateNotification {
  runId: string;
  status: string;
  updatedAt: string;
}

export type RunUpdateListener = (notification: RunUpdateNotification) => void;

/** Wake primitive behind `runs.waitForTerminalStatus`. The notification is a
 * signal only: the caller re-reads the run row, so a duplicate or lost
 * message can never produce a wrong answer. */
export interface RunStatusWaiter {
  /** Resolve when `runId` is announced updated, when `timeoutMs` elapses, or
   * when `signal` aborts, whichever is first. */
  wait(runId: string, timeoutMs: number, signal?: AbortSignal): Promise<void>;
}

const RUN_UPDATE_CHANNEL = 'workflow_run_update';

/**
 * Subscribe to real-time run status updates via PostgreSQL LISTEN/NOTIFY.
 *
 * The trigger `runs_notify_update` (installed by migration 0002) fires
 * on every INSERT or UPDATE to `workflow_runs`, publishing a JSON payload
 * with `{ runId, status, updatedAt }`.
 *
 * @param postgres - The postgres.js connection instance
 * @returns An object with `subscribe` and `unsubscribe` methods
 */
export function createRunUpdateSubscriber(postgres: Sql) {
  const listeners = new Set<RunUpdateListener>();
  let listening = false;

  async function ensureListening(): Promise<void> {
    if (listening) return;
    listening = true;

    postgres
      .listen(RUN_UPDATE_CHANNEL, (payload) => {
        try {
          const data = JSON.parse(payload) as RunUpdateNotification;
          for (const listener of listeners) {
            try {
              listener(data);
            } catch (err) {
              debug('Run update listener error:', err);
            }
          }
        } catch (err) {
          debug('Failed to parse run update notification:', err);
        }
      })
      .catch((err) => {
        debug('Failed to LISTEN on', RUN_UPDATE_CHANNEL, err);
        listening = false;
      });
  }

  return {
    /**
     * Subscribe to run update notifications.
     * @returns An unsubscribe function.
     */
    subscribe(listener: RunUpdateListener): () => void {
      listeners.add(listener);
      ensureListening();
      return () => {
        listeners.delete(listener);
      };
    },

    /**
     * Park until `runId` sees an update notification, `timeoutMs` elapses, or
     * `signal` aborts. The `runs_notify_update` trigger fires on every run
     * UPDATE, so a waiter can wake on a non-terminal write; the caller
     * re-reads and decides, which keeps a lost or extra wake harmless.
     */
    wait(runId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
      if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve();
      // Kick off (or reuse) the shared LISTEN without awaiting it, so this
      // waiter is registered in the same tick. A notification delivered while
      // the connection is still coming up lands on the backstop instead.
      ensureListening();
      return new Promise((resolve) => {
        let settled = false;
        const onUpdate: RunUpdateListener = (notification) => {
          if (notification.runId === runId) settle();
        };
        const settle = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          listeners.delete(onUpdate);
          signal?.removeEventListener('abort', settle);
          resolve();
        };
        // Left ref'd: this timer can be the only thing holding the event loop
        // open while a wait is legitimately parked. A caller that stops
        // caring aborts via `signal`.
        const timer = setTimeout(settle, timeoutMs);
        listeners.add(onUpdate);
        signal?.addEventListener('abort', settle, { once: true });
      });
    },

    /** Number of active listeners. */
    get listenerCount() {
      return listeners.size;
    },
  };
}
