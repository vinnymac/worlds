import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { MySqlContainer } from '@testcontainers/mysql';
import { test } from 'vitest';
import { REPO_ROOT } from './harness.js';
import { defineE2eSuite } from './suite.js';

const PKG_DIR = path.join(REPO_ROOT, 'packages/world-mysql');

// Skip on Windows since the suite relies on docker containers.
if (process.platform === 'win32') {
  test.skip('skipped on Windows since it relies on a docker container', () => {});
} else {
  defineE2eSuite({
    world: '@fantasticfour/world-mysql',
    entry: path.join(PKG_DIR, 'dist/index.js'),
    boot: async () => {
      // MySQL 8.0 for SKIP LOCKED, same image the conformance spec uses.
      const container = await new MySqlContainer('mysql:8.0')
        .withDatabase('main')
        .withUsername('testuser')
        .withRootPassword('root')
        .withCommand(['--default-authentication-plugin=mysql_native_password'])
        .start();
      const dbUrl = `mysql://root:root@${container.getHost()}:${container.getPort()}/main`;
      const env = { DATABASE_URL: dbUrl, WORKFLOW_MYSQL_URL: dbUrl };
      // Same migration path the conformance spec uses (applyMigrations).
      execFileSync(process.execPath, [path.join(PKG_DIR, 'dist/cli.js')], {
        cwd: PKG_DIR,
        stdio: 'inherit',
        env: { ...process.env, ...env },
      });
      return {
        env,
        teardown: async () => {
          await container.stop();
        },
      };
    },
  });
}
