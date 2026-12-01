import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { generateQueueAuthKey, QUEUE_AUTH_HEADER } from '@workflow/utils';
import { startServer } from '@workflow/world-testing/dist/src/util.mjs';
import { createWorld } from '../src/index.js';
import { MySqlContainer } from '@testcontainers/mysql';
import { RedisContainer } from '@testcontainers/redis';
import { createTestSuite } from '@workflow/world-testing';
// Not re-exported from the package entry point and not wired into
// createTestSuite (world-testing 5.0.0-beta.48); opt in via the deep import.
import { eventLimit } from '@workflow/world-testing/dist/src/event-limit.mjs';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import mysql from 'mysql2/promise';
import { applyMigrations } from '../src/migrate.js';

// Skip these tests on Windows since it relies on docker containers
const shouldSkipTests = process.platform === 'win32';

if (shouldSkipTests) {
  test.skip('skipped on Windows since it relies on docker containers', () => {});
} else {
  let mysqlContainer: Awaited<ReturnType<MySqlContainer['start']>>;
  let redisContainer: Awaited<ReturnType<RedisContainer['start']>>;

  beforeAll(async () => {
    // Start MySQL container
    mysqlContainer = await new MySqlContainer('mysql:8.0')
      .withDatabase('main')
      .withUsername('testuser')
      .withRootPassword('root')
      .withCommand(['--default-authentication-plugin=mysql_native_password'])
      .start();

    console.log('[test beforeAll] MySQL container started');

    // Get connection URI
    const dbUrl = `mysql://root:root@${mysqlContainer.getHost()}:${mysqlContainer.getPort()}/main`;
    process.env.DATABASE_URL = dbUrl;
    process.env.WORKFLOW_MYSQL_URL = dbUrl;

    // Apply the real migrations so the conformance suite runs against
    // exactly what `world-mysql-redis-setup` provisions.
    const connection = await mysql.createConnection(dbUrl);
    await applyMigrations(connection);
    await connection.end();

    console.log('[test beforeAll] MySQL schema applied');

    // Start Redis container
    redisContainer = await new RedisContainer('redis:7-alpine').start();
    const redisHost = redisContainer.getHost();
    const redisPort = redisContainer.getFirstMappedPort();
    const redisUrl = `redis://${redisHost}:${redisPort}`;
    process.env.WORKFLOW_REDIS_URL = redisUrl;
    process.env.REDIS_URL = redisUrl;

    console.log('[test beforeAll] Redis container started');
  }, 120_000);

  afterAll(async () => {
    await mysqlContainer?.stop();
    await redisContainer?.stop();
  });

  test('smoke', () => {});
  test('authenticates a delivery sent by another world instance', { timeout: 60_000 }, async () => {
    const key = generateQueueAuthKey();
    const server = await startServer({
      world: fileURLToPath(new URL('./queue-auth-world.mjs', import.meta.url)),
      env: { WORKFLOW_QUEUE_AUTH: 'on', WORKFLOW_QUEUE_AUTH_KEY: key },
    });
    const baseUrl = `http://localhost:${server.info.port}`;
    vi.stubEnv('WORKFLOW_QUEUE_AUTH_KEY', key);
    const sender = createWorld({
      databaseUrl: process.env.DATABASE_URL ?? '',
      redis: process.env.WORKFLOW_REDIS_URL ?? '',
      baseUrl,
      jobPrefix: 'cross-process-auth',
      queueConcurrency: 1,
    });
    const fetchRequest = globalThis.fetch;
    const delivery = vi.spyOn(globalThis, 'fetch');
    try {
      await sender.start();
      if (!sender.queueBatch) throw new Error('Queue batches are unavailable');
      const result = await sender.queueBatch('__wkf_workflow_healthCheck', [
        {
          message: { __healthCheck: true, correlationId: randomUUID() },
        },
      ]);
      expect(result[0]?.messageId).toMatch(/^msg_/);
      await vi.waitFor(() => expect(delivery).toHaveBeenCalled(), { timeout: 10_000 });
      const [input, init] = delivery.mock.calls[0];
      const request = new Request(input, init);
      expect(request.headers.get(QUEUE_AUTH_HEADER)).toBe(key);
      const accepted = await delivery.mock.results[0].value;
      expect(accepted.status).toBe(200);
      for (const wrongKey of [generateQueueAuthKey(), undefined]) {
        const rejectedRequest = new Request(input, init);
        if (wrongKey) rejectedRequest.headers.set(QUEUE_AUTH_HEADER, wrongKey);
        else rejectedRequest.headers.delete(QUEUE_AUTH_HEADER);
        const refused = await fetchRequest(rejectedRequest);
        expect(refused.status).toBe(401);
        expect(refused.headers.get('x-workflow-auth-refused')).toBe('1');
      }
    } finally {
      delivery.mockRestore();
      vi.unstubAllEnvs();
      await sender.close();
    }
  });

  createTestSuite('./dist/index.js');
  eventLimit('./dist/index.js');
}
