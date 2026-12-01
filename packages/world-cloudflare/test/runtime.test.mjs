import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, copyFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestHarness } from 'wrangler';

test('a real queue delivery runs a step, sleep and resumed hook in QuickJS', async (t) => {
  const app = await mkdtemp(join(tmpdir(), 'world-cloudflare-'));
  t.after(() => rm(app, { recursive: true, force: true }));
  const require = createRequire(import.meta.url);
  const workflow = dirname(dirname(require.resolve('workflow/api')));
  const core = dirname(
    dirname(createRequire(join(workflow, 'package.json')).resolve('@workflow/core/runtime')),
  );
  const wasi = dirname(
    createRequire(join(core, 'package.json')).resolve('quickjs-wasi/package.json'),
  );
  for (const [name, target] of Object.entries({
    workflow,
    '@workflow/core': core,
    'quickjs-wasi': wasi,
    '@fantasticfour/world-cloudflare': resolve('.'),
  })) {
    const link = join(app, 'node_modules', name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(target, link);
  }
  await copyFile('example/approval.mjs', join(app, 'approval.mjs'));
  await copyFile('example/worker.mjs', join(app, 'worker.mjs'));
  await copyFile('example/wrangler.toml', join(app, 'wrangler.toml'));
  await copyFile('test/runtime-entry.mjs', join(app, 'entry.mjs'));
  const worker = createTestHarness({ root: app, workers: [{ configPath: 'wrangler.toml' }] });
  t.after(() => worker.close());
  await worker.listen();
  async function json(path) {
    const response = await worker.fetch(path);
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return JSON.parse(body);
  }
  const token = crypto.randomUUID();
  const runId = await json('/start?token=' + token);
  async function waitFor(type) {
    const deadline = Date.now() + 45000;
    let state;
    do {
      state = await json('/state?runId=' + runId);
      assert.notEqual(state.status, 'failed', JSON.stringify(state));
      if (state.events.includes(type)) return state;
      await delay(250);
    } while (Date.now() < deadline);
    assert.fail(JSON.stringify(state));
  }
  await waitFor('hook_created');
  assert.equal(await json('/resume?token=' + token), runId);
  const state = await waitFor('run_completed');
  assert.deepEqual(state.value, [42, 'approved']);
  for (const event of ['step_completed', 'wait_created', 'wait_completed', 'hook_received'])
    assert.ok(state.events.includes(event), event);
});
