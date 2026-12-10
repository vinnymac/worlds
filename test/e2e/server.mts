/**
 * Standalone app server for the e2e suite, spawned once per world under test.
 *
 * Modeled on @workflow/world-testing's dist/src/server.mjs: it serves the
 * `wf build` output of test/e2e/app through the real `workflow` runtime, with
 * WORKFLOW_TARGET_WORLD pointing at a built @fantasticfour world entrypoint.
 * Runs directly under Node 24 via type stripping.
 */
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { getHookByToken, getRun, resumeHook, start } from 'workflow/api';
import { getWorld } from 'workflow/runtime';

interface ManifestWorkflow {
  workflowId: string;
}
type Manifest = {
  workflows: Record<string, Record<string, ManifestWorkflow>>;
};

const appDir = process.env.E2E_APP_DIR;
if (!appDir) throw new Error('E2E_APP_DIR environment variable is not set.');
if (!process.env.WORKFLOW_TARGET_WORLD) {
  throw new Error('WORKFLOW_TARGET_WORLD environment variable is not set.');
}

const wellKnown = path.join(appDir, '.well-known/workflow/v1');
const manifest = JSON.parse(
  readFileSync(path.join(wellKnown, 'manifest.json'), 'utf8'),
) as Manifest;
if (typeof manifest.workflows !== 'object' || manifest.workflows === null) {
  throw new Error('manifest.json has no workflows map; did `wf build` run?');
}

const flowModule: unknown = await import(pathToFileURL(path.join(wellKnown, 'flow.mjs')).href);
const flowPOST = (flowModule as { POST: (req: Request) => Promise<Response> }).POST;
if (typeof flowPOST !== 'function') {
  throw new Error('flow.mjs does not export a POST handler; did `wf build` run?');
}

/** Flow handler invocations per run, proving suspend/resume round trips. */
const flowInvocationCounts = new Map<string, number>();

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  // Uint8Array survives as base64 so WorkflowRun payloads stay inspectable.
  const text = JSON.stringify(body, (_key, value: unknown) => {
    if (value instanceof Uint8Array) {
      return { __type: 'Uint8Array', data: Buffer.from(value).toString('base64') };
    }
    return value;
  });
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(text);
}

function runIdOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const record = body as Record<string, unknown>;
  if (typeof record.runId === 'string') return record.runId;
  const payload = record.payload;
  if (typeof payload === 'object' && payload !== null) {
    const inner = (payload as Record<string, unknown>).runId;
    if (typeof inner === 'string') return inner;
  }
  return undefined;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const method = req.method ?? 'GET';
  const segments = url.pathname.split('/').filter((s) => s.length > 0);

  if (method === 'POST' && url.pathname === '/.well-known/workflow/v1/flow') {
    const body = await readBody(req);
    try {
      const runId = runIdOf(JSON.parse(body.toString('utf8')));
      if (runId) flowInvocationCounts.set(runId, (flowInvocationCounts.get(runId) ?? 0) + 1);
    } catch {
      // Health checks and non-JSON messages carry no runId.
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(key, value);
    }
    const response = await flowPOST(
      new Request(`http://127.0.0.1${req.url}`, { method: 'POST', headers, body }),
    );
    res.statusCode = response.status;
    res.setHeader('content-type', 'application/json');
    res.end(await response.text());
    return;
  }

  if (method === 'POST' && url.pathname === '/invoke') {
    const body = JSON.parse((await readBody(req)).toString('utf8')) as {
      file: string;
      workflow: string;
      args?: unknown[];
    };
    const entry = manifest.workflows[body.file]?.[body.workflow];
    if (!entry) {
      json(res, 400, { error: `Unknown workflow ${body.workflow} in ${body.file}` });
      return;
    }
    const run = await start(entry, body.args ?? []);
    json(res, 200, { runId: run.runId });
    return;
  }

  if (method === 'POST' && segments[0] === 'hooks' && segments.length === 2) {
    const hook = await getHookByToken(decodeURIComponent(segments[1]));
    const payload = JSON.parse((await readBody(req)).toString('utf8')) as Record<string, unknown>;
    const { runId } = await resumeHook(hook.token, { ...payload, metadata: await hook.metadata });
    json(res, 200, { runId, hookId: hook.hookId });
    return;
  }

  if (method === 'GET' && segments[0] === '_flow-invocations' && segments.length === 2) {
    json(res, 200, { count: flowInvocationCounts.get(decodeURIComponent(segments[1])) ?? 0 });
    return;
  }

  if (method === 'GET' && segments[0] === 'runs' && segments.length >= 2) {
    const runId = decodeURIComponent(segments[1]);
    if (segments.length === 2) {
      const world = await getWorld();
      json(res, 200, await world.runs.get(runId));
      return;
    }
    if (segments[2] === 'events') {
      const world = await getWorld();
      const events: unknown[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await world.events.list({ runId, pagination: { sortOrder: 'asc', cursor } });
        events.push(
          ...page.data.map((e) => ({
            eventId: e.eventId,
            eventType: e.eventType,
            correlationId: e.correlationId,
          })),
        );
        if (!page.hasMore || !page.cursor) break;
        cursor = page.cursor;
      }
      json(res, 200, { events });
      return;
    }
    if (segments[2] === 'readable') {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/octet-stream');
      Readable.fromWeb(getRun(runId).getReadable()).pipe(res);
      return;
    }
    if (segments[2] === 'return') {
      json(res, 200, { value: await getRun(runId).returnValue });
      return;
    }
  }

  json(res, 404, { error: `No route for ${method} ${url.pathname}` });
}

const server = createServer((req, res) => {
  handle(req, res).catch((err: unknown) => {
    console.error('[e2e server] request failed:', err);
    if (!res.headersSent) {
      json(res, 500, { error: err instanceof Error ? err.stack : String(err) });
    } else {
      res.end();
    }
  });
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address() as AddressInfo;
  // Worlds resolve their flow callback URL from PORT; set it before start().
  process.env.PORT = String(port);
  void (async () => {
    const world = await getWorld();
    if (world.start) await world.start();
    process.stdout.write(`E2E_READY ${JSON.stringify({ port })}\n`);
  })().catch((err: unknown) => {
    console.error('[e2e server] world start failed:', err);
    process.exit(1);
  });
});
