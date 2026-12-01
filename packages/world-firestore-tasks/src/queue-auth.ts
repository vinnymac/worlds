import {
  isQueueAuthKey,
  isWellFormedQueueAuthKey,
  QUEUE_AUTH_HEADER,
  QUEUE_AUTH_REFUSED_CODE,
  QUEUE_AUTH_REFUSED_HEADER,
  setQueueAuthKeySource,
} from '@workflow/utils';

export const QUEUE_AUTH_KEY_ENV = 'WORKFLOW_QUEUE_AUTH_KEY';

const SOURCE_ID = '@fantasticfour/workflow-queue';

/**
 * The shared key every instance of the app and the queue transport agree on.
 * A production queue delivers from outside the process, so a per-process
 * random key could never match; refusing to start beats an open flow route.
 */
export function resolveQueueAuthKey(
  configured: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string {
  const key = configured ?? env[QUEUE_AUTH_KEY_ENV];
  if (key === undefined || key === '') {
    throw new Error(
      `A production queue needs a shared delivery key. Set ${QUEUE_AUTH_KEY_ENV} ` +
        '(or the queueAuthKey option) to the same 32-byte base64url value on every instance; ' +
        'generateQueueAuthKey() from @workflow/utils makes one.',
    );
  }
  if (!isWellFormedQueueAuthKey(key)) {
    throw new Error(`${QUEUE_AUTH_KEY_ENV} must be a base64url-encoded 32-byte key`);
  }
  return key;
}

/** Make the runtime's flow-route check accept deliveries carrying `key`. */
export function registerQueueAuthKey(key: string): () => void {
  setQueueAuthKeySource(SOURCE_ID, { current: () => key, reload: async () => key });
  return () => setQueueAuthKeySource(SOURCE_ID, undefined);
}

/** The 401 the runtime answers with, or undefined when `req` carries `key`. */
export function refuseUnauthenticated(req: Request, key: string): Response | undefined {
  if (isQueueAuthKey(req.headers.get(QUEUE_AUTH_HEADER), key)) return undefined;
  return Response.json(
    { error: 'Unauthorized queue delivery', code: QUEUE_AUTH_REFUSED_CODE },
    { status: 401, headers: { [QUEUE_AUTH_REFUSED_HEADER]: '1' } },
  );
}
