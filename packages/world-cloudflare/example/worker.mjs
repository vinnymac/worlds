import { createWorld } from '@fantasticfour/world-cloudflare';
import { setPrecompiledQuickJSModules, setWorld, workflowEntrypoint } from '@workflow/core/runtime';
import quickjs from 'quickjs-wasi/quickjs.wasm';
import encoding from 'quickjs-wasi/encoding.so';
import headers from 'quickjs-wasi/headers.so';
import url from 'quickjs-wasi/url.so';
import structuredClone from 'quickjs-wasi/structured-clone.so';

export { StreamDO, WorkflowRunDO } from '@fantasticfour/world-cloudflare/worker';

setPrecompiledQuickJSModules({
  quickjs,
  extensions: { encoding, headers, url, 'structured-clone': structuredClone },
});

export function createWorkflowWorker(workflowCode) {
  let route;
  let world;
  function initialize(env) {
    if (!world) {
      world = createWorld({ env, deploymentId: env.WORKER_VERSION.id });
      world.queueAuthMode = 'skip';
      setWorld(world);
      route = workflowEntrypoint(workflowCode);
    }
    return world;
  }
  return {
    initialize,
    async queue(batch, env) {
      initialize(env);
      await Promise.all(
        batch.messages.map(async (message) => {
          try {
            const response = await route(
              new Request('https://workflow.internal/.well-known/workflow/v1/flow', {
                method: 'POST',
                headers: { 'CF-Queue-Retry-Count': String(message.attempts - 1) },
                body: message.body,
              }),
            );
            if (response.ok) message.ack();
            else message.retry({ delaySeconds: Number(response.headers.get('retry-after') ?? 1) });
          } catch (error) {
            console.error('Workflow queue delivery failed', error);
            message.retry();
          }
        }),
      );
    },
  };
}
