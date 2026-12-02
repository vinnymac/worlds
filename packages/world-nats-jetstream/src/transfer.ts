import { createHash } from 'node:crypto';
import { parse, stringify } from '@fantasticfour/shared';
import type { KV } from '@nats-io/kv';
import { eventIdToSlot, type Hook } from '@workflow/world';
import type { StoredEventShape } from './storage.js';
import type { tokenIndex } from './token-index.js';

export interface Transfer {
  id: string;
  token: string;
  revision: number;
  oldHook: string;
  newHook: string;
  winner: StoredEventShape;
  victim: StoredEventShape;
  winnerCounter: number;
  context: Hook['resumeContext'];
  terminalVictim: boolean;
}

export interface TransferStorage {
  journals: KV;
  events: KV;
  tokens: Awaited<ReturnType<typeof tokenIndex>>;
  conflict(error: unknown): boolean;
  project(event: StoredEventShape, slot: number, context?: Hook['resumeContext']): Promise<void>;
}

export function transferKeyPart(value: string) {
  return createHash('sha256').update(value).digest('base64url');
}

export function transferKey(plan: Transfer) {
  return [
    transferKeyPart(plan.winner.runId),
    transferKeyPart(plan.victim.runId),
    transferKeyPart(plan.token),
    plan.id,
  ].join('.');
}

export async function driveTransfer(db: TransferStorage, plan: Transfer): Promise<boolean> {
  const { winner, victim, token, id } = plan;
  const keyOfPlan = transferKey(plan);
  const journal = await db.journals.get(keyOfPlan);
  if (journal?.operation !== 'PUT') return false;
  const active = '#' + keyOfPlan;
  const journalRevision = journal.revision;
  async function finishJournal() {
    try {
      await db.journals.delete(keyOfPlan, { previousSeq: journalRevision });
    } catch (error) {
      if (!db.conflict(error)) throw error;
    }
  }
  try {
    await db.tokens.update(token, active, plan.revision);
  } catch (error) {
    if (!db.conflict(error)) throw error;
  }
  const pointer = await db.tokens.get(token);
  if (pointer?.string() !== active) {
    await finishJournal();
    return false;
  }

  const key = (event: StoredEventShape) => event.runId + '.' + event.eventId;
  function seal(event: StoredEventShape): StoredEventShape {
    return {
      runId: event.runId,
      eventId: event.eventId,
      eventType: 'noop',
      eventData: { sealed: true },
      createdAt: event.createdAt,
      specVersion: event.specVersion,
      seqInBand: event === winner ? plan.winnerCounter : event.seqInBand,
      transferId: id,
    };
  }
  async function reserve(event: StoredEventShape) {
    try {
      await db.events.put(key(event), stringify({ ...seal(event), reserved: true }), {
        previousSeq: 0,
      });
    } catch (error) {
      if (!db.conflict(error)) throw error;
    }
    const entry = await db.events.get(key(event));
    return entry?.operation === 'PUT' && parse<StoredEventShape>(entry.string()).transferId === id;
  }
  async function finish(event: StoredEventShape, commit: boolean) {
    for (;;) {
      const entry = await db.events.get(key(event));
      if (entry?.operation !== 'PUT') return;
      const saved = parse<StoredEventShape>(entry.string());
      if (saved.transferId !== id || !saved.reserved) return;
      try {
        await db.events.update(
          key(event),
          stringify(commit ? { ...event, transferId: id } : seal(event)),
          entry.revision,
        );
        return;
      } catch (error) {
        if (!db.conflict(error)) throw error;
      }
    }
  }
  // The first slot always belongs to the destination run. A competing terminal
  // write either wins it outright or helps finish the transfer before appending.
  const sameRun = winner.runId === victim.runId;
  const first = sameRun ? victim : winner;
  const second = sameRun ? winner : victim;
  const acquired = await reserve(first);
  const commit = acquired && (plan.terminalVictim || (await reserve(second)));
  if (acquired) {
    if (!plan.terminalVictim) await finish(victim, commit);
    await finish(winner, commit);
  }
  if (commit) {
    for (const event of [victim, winner]) {
      const slot = eventIdToSlot(event.eventId);
      if (!slot) throw new Error('Invalid transfer position');
      await db.project(event, slot, event === winner ? plan.context : undefined);
    }
  }
  try {
    await db.tokens.update(token, commit ? plan.newHook : plan.oldHook, pointer.revision);
  } catch (error) {
    if (!db.conflict(error)) throw error;
  }
  await finishJournal();
  return commit;
}
