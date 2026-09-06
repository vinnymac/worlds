import { createHook, getStepMetadata, getWritable, RetryableError, sleep } from 'workflow';

/**
 * Scenario 1: a run that suspends on a step and resumes to completion. The
 * runtime executes healthy steps inline within one flow invocation, so the
 * first step fails retryably once to force a real suspend/resume cycle,
 * which the suite asserts via the flow handler invocation count.
 */
export async function stepChain(a: number, b: number): Promise<number> {
  'use workflow';
  const first = await addFlakyOnce(a, b);
  const second = await add(first, b);
  return second;
}

async function addFlakyOnce(x: number, y: number): Promise<number> {
  'use step';
  const { attempt } = getStepMetadata();
  if (attempt === 1) {
    throw new RetryableError('forcing a suspend/resume cycle', { retryAfter: 500 });
  }
  return x + y;
}

async function add(x: number, y: number): Promise<number> {
  'use step';
  return x + y;
}

/** Scenario 2: suspend on a timer event and resume after it fires. */
export async function sleepBetween(): Promise<{ before: number; after: number }> {
  'use workflow';
  const before = await now();
  await sleep('1s');
  const after = await now();
  return { before, after };
}

async function now(): Promise<number> {
  'use step';
  return Date.now();
}

/**
 * Scenario 3: parallel fan-out. Six concurrent steps race their
 * `events.create` calls against each other in the world under test.
 */
export async function fanOut(count: number): Promise<number[]> {
  'use workflow';
  const indices = Array.from({ length: count }, (_, i) => i);
  return Promise.all(indices.map((i) => double(i)));
}

async function double(i: number): Promise<number> {
  'use step';
  return i * 2;
}

/**
 * Scenario 4: the hook is created first, then the run progresses through two
 * more steps before awaiting it. The steps write observable chunks so the
 * suite can resume the hook only once the run is well past hook creation.
 */
export async function hookAfterProgress(token: string): Promise<{ note: string }> {
  'use workflow';
  const hook = createHook<{ note: string }>({ token });
  await writeChunk('p1;');
  await writeChunk('p2;');
  const payload = await hook;
  return { note: payload.note };
}

/**
 * Scenario 5a: write to the run's output stream, gated by a hook so the
 * reader can attach while the stream is still open. The final write closes
 * the stream so an attached reader observes end of stream.
 */
export async function streamGated(token: string): Promise<string> {
  'use workflow';
  const hook = createHook<{ go: boolean }>({ token });
  await writeChunk('before;');
  await hook;
  await writeChunkAndClose('after;');
  return 'streamed';
}

/**
 * Scenario 5b: write and close the output stream inside the run, so a reader
 * attaching after completion sees the chunks of an already-closed stream.
 */
export async function streamAndClose(): Promise<string> {
  'use workflow';
  await writeChunkAndClose('early;');
  return 'closed';
}

async function writeChunk(text: string): Promise<void> {
  'use step';
  const writer = getWritable<Uint8Array>().getWriter();
  await writer.write(new TextEncoder().encode(text));
  writer.releaseLock();
}

async function writeChunkAndClose(text: string): Promise<void> {
  'use step';
  const writer = getWritable<Uint8Array>().getWriter();
  await writer.write(new TextEncoder().encode(text));
  await writer.close();
}
