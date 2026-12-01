import { WorkflowWorldError } from '@workflow/errors';
import type { Event, EventsResolveData } from '@workflow/world';
import { BaseEventSchema, EventSchema, stripEventDataRefs } from '@workflow/world';
import { compact } from './util.js';

/**
 * What is left of an event whose `eventData` a purge deleted: the fields
 * every event has whatever its type. The `Event` union requires `eventData`
 * for most types, so the purged shape needs one narrow cast; upstream
 * world-postgres has the same gap.
 */
function purgedEvent(value: Record<string, unknown>): Event {
  const base = BaseEventSchema.parse(value);
  const { runId, eventId, createdAt, resumeId } = value;
  const date =
    typeof createdAt === 'string' || createdAt instanceof Date ? new Date(createdAt) : undefined;
  if (typeof runId !== 'string' || typeof eventId !== 'string' || !date || isNaN(date.getTime())) {
    throw new WorkflowWorldError(`Stored event is corrupt: ${JSON.stringify(value)}`, {
      status: 500,
    });
  }
  return {
    ...base,
    runId,
    eventId,
    createdAt: date,
    ...(typeof resumeId === 'string' ? { resumeId } : {}),
  } as Event;
}

/**
 * Parse one run's stored events, in order.
 *
 * Deleting a finished run's data removes `eventData` from every event, and a
 * step write landing after the deletion is stored without it. Most event
 * types require `eventData`, so an event that fails the schema without it is
 * returned in its purged shape when `runExpired()` confirms the deletion.
 * Anything else that fails is corrupt and throws. Only a batch with such an
 * event pays the expiry read.
 */
export async function parseStoredEvents(
  values: readonly Record<string, unknown>[],
  runExpired: () => Promise<boolean>,
): Promise<Event[]> {
  let expired: boolean | undefined;
  const events: Event[] = [];
  for (const raw of values) {
    const value = compact(raw);
    const parsed = EventSchema.safeParse(value);
    if (parsed.success) {
      events.push(parsed.data);
      continue;
    }
    if (value.eventData !== undefined) {
      throw parsed.error;
    }
    expired ??= await runExpired();
    if (!expired) {
      throw parsed.error;
    }
    events.push(purgedEvent(value));
  }
  return events;
}

/**
 * `stripEventDataRefs` for every mode. The 5.4.1 helper accepts
 * 'skip-step-inputs' in its types but treats it as 'all'.
 */
export function resolveEventData(event: Event, mode: EventsResolveData): Event {
  if (mode !== 'skip-step-inputs') return stripEventDataRefs(event, mode);
  if (event.eventType === 'step_created') {
    // The key must be absent, not undefined. The schema types `input` as
    // required, so the stripped event needs the cast upstream's helper hides.
    const { input: _input, ...eventData } = event.eventData;
    return { ...event, eventData } as Event;
  }
  if (event.eventType === 'step_started' && event.eventData) {
    const { input: _input, ...eventData } = event.eventData;
    return { ...event, eventData };
  }
  return event;
}
