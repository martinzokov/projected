import type { EventMetadata, NewEvent, RecordedEvent } from "@projected/application";
import type { Insertable, Selectable } from "kysely";
import type { EventTable } from "./database.js";
import { parse } from "./sql.js";

/** How the event store's `events` and the state store's `outbox` turn into recorded events and back. */

export const toRecorded = (row: Selectable<EventTable>): RecordedEvent => ({
  eventId: row.event_id,
  stream: row.stream,
  streamVersion: row.stream_version,
  globalPosition: row.global_position,
  type: row.type,
  schemaVersion: row.schema_version,
  data: parse(row.data),
  metadata: parse(row.metadata) as EventMetadata,
  recordedAt: row.recorded_at,
});

export const COLUMNS = ["global_position", "event_id", "stream", "stream_version", "type", "schema_version", "data", "metadata", "recorded_at"] as const;

/** An event as a row to insert, numbered after `after` in its stream; ids the caller left out are random UUIDs. */
export const eventRow =
  (stream: string, after: number) =>
  (event: NewEvent, index: number): Insertable<EventTable> => ({
    event_id: event.eventId ?? crypto.randomUUID(),
    stream,
    stream_version: after + index + 1,
    type: event.type,
    schema_version: event.schemaVersion,
    data: JSON.stringify(event.data),
    metadata: JSON.stringify(event.metadata ?? {}),
  });

/**
 * Rows per INSERT: 7 bound values each stays under 999, SQLite's oldest default limit on a
 * statement's parameters, so a save of thousands of events never fails on it.
 */
const ROWS_PER_INSERT = 140;

/** `rows` in slices that each fit one INSERT. */
export function inserts<T>(rows: readonly T[]): T[][] {
  const slices: T[][] = [];
  for (let start = 0; start < rows.length; start += ROWS_PER_INSERT) slices.push(rows.slice(start, start + ROWS_PER_INSERT));
  return slices;
}
