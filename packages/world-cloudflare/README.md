# @fantasticfour/world-cloudflare

Workflow SDK v5 storage and queue implementation for Cloudflare Workers. A SQLite-backed Durable Object stores each run and its event log. Workers KV indexes runs. Stream readers poll stream Durable Objects.

## Worker setup

Install the world and the application runtime with matching QuickJS binaries.

```sh
pnpm add @fantasticfour/world-cloudflare workflow@5.9.2 @workflow/core@5.9.2 quickjs-wasi@3.7.1
pnpm add -D wrangler
```

Copy the package's `example/` directory into the application. The included approval workflow has a host step, a sleep, and a hook. Replace its VM source and registered host step with the matching artifacts from your workflow build. Use the example's Wrangler configuration, create the queue and dead-letter queue, and replace the placeholder KV namespace ID.

Workerd needs `WORKFLOW_VM=quickjs`. The helper imports the WASM runtime and its four native extensions as compiled modules and calls core's `setPrecompiledQuickJSModules` before creating the flow handler. The Wrangler rules cover both file extensions. The config selects gzip for payload compression and supplies Workers version metadata for the deployment ID. A deployment ID identifies the build. Operators must keep queue consumers compatible with the runs they receive.

The example exports a queue consumer. It injects the world with `setWorld`, passes each message to the flow handler and acknowledges successful responses. Failed deliveries retry individually. This entry sets `queueAuthMode` to `skip` because only the platform queue binding invokes the handler. Keep the flow handler private. In an application fetch handler, call `worker.initialize(env)` before using `start` or `resumeHook` and authenticate those application routes.

## Rolling upgrades

Keep the example's Wrangler migration tag `v1`, which creates both SQLite classes, `WorkflowRunDO` and `StreamDO`. Token coordinators and rate keys use named instances of `WorkflowRunDO`. Deployments that already applied this tag can reuse it. Set `WORKFLOW_SPEC_VERSION=8` in the worker environment while older consumers drain, then remove the override to mint spec 10 runs. Drain every KV-only hook writer before enabling coordinator writes.

## Local verification

`pnpm test` runs unit tests, Durable Object tests in workerd, and a Wrangler integration that executes a step, a sleep and a resumed hook through local Queues. The upstream Node conformance suite loads a bundled World backed by mock bindings. The run object enforces the in-band fence, the token coordinator handles start hooks and forced takeovers, and a Durable Object per rate key serializes reservations across runs. Hosted deployment has not been verified.

## Storage and transport limits

The producer checks the UTF-8 size of the serialized queue envelope against 128 KiB. Delays beyond 24 hours carry an absolute deadline across bounded queue sends. Each event payload and stream chunk must fit a single SQLite-backed Durable Object value. Size failures reject the write. Split application streams into smaller chunks.

A run with `$retention: "0"` loses its payloads, step data, event bodies and stream chunks at termination. `runs.deleteDataMany` also supports explicit deletion for terminal runs. New stream names are scoped to their run. Existing registrations retain their previous stream address. Each hook token has an authoritative Durable Object owner. Drain runs with ULID event IDs on their v4 deployment.
