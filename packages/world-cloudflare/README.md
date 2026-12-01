# @fantasticfour/world-cloudflare

Workflow SDK v5 storage and queue implementation for Cloudflare Workers. A SQLite-backed Durable Object stores each run and its event log. Workers KV indexes runs. Stream readers poll stream Durable Objects.

## Worker setup

Install the world and the application runtime with matching QuickJS binaries.

```sh
pnpm add @fantasticfour/world-cloudflare workflow@5.8.1 @workflow/core@5.8.1 quickjs-wasi@3.7.0
pnpm add -D wrangler
```

Copy the package's `example/` directory into the application. The entry expects your workflow build to export its VM source string from `compiled-workflows.mjs` and register the corresponding host step functions from `compiled-steps.mjs`. Both artifacts must describe the same build. Use the example's Wrangler configuration, create the queue and dead-letter queue, and replace the placeholder KV namespace ID.

Workerd needs `WORKFLOW_VM=quickjs`. The helper imports the WASM runtime and its four native extensions as compiled modules and calls core's `setPrecompiledQuickJSModules` before creating the flow handler. The Wrangler rules cover both file extensions. The config selects gzip for payload compression and supplies Workers version metadata for the deployment ID. A deployment ID identifies the build. Operators must keep queue consumers compatible with the runs they receive.

The example exports a queue consumer. It injects the world with `setWorld`, passes each message to the flow handler and acknowledges successful responses. Failed deliveries retry individually. This entry sets `queueAuthMode` to `skip` because only the platform queue binding invokes the handler. Keep the flow handler private. In an application fetch handler, call `worker.initialize(env)` before using `start` or `resumeHook` and authenticate those application routes.

## Local verification

`pnpm test` runs unit tests, Durable Object tests in workerd, and a Wrangler integration that executes a step, a sleep and a resumed hook through local Queues. The upstream Node conformance harness cannot inject Worker bindings. Hosted deployment has not been verified.
