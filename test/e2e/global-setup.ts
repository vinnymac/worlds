import { execFileSync } from 'node:child_process';
import path from 'node:path';

/**
 * Compile the e2e app's workflows with the real workflow CLI before any suite
 * runs. Emits .well-known/workflow/v1/{flow.mjs,manifest.json,...} in the app.
 */
export default function setup(): void {
  const root = path.resolve(import.meta.dirname, '../..');
  const wf = path.join(root, 'node_modules/.bin/wf');
  execFileSync(wf, ['build'], {
    cwd: path.join(root, 'test/e2e/app'),
    stdio: 'inherit',
  });
}
