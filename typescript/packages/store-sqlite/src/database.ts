import type { ColumnType, Generated } from "kysely";

/**
 * projected's tables, as the queries see them: every column a query names is checked against
 * these at compile time. They describe what the migrations create — change both together.
 *
 * SQLite has no JSON, timestamp or bigint types of its own, so the columns are what it stores:
 * JSON as text (parsed when read), times as ISO-8601 text in UTC with milliseconds (which sorts
 * as it compares), and integers as 64-bit INTEGER, read as JS numbers — exact up to 2^53.
 */

/** JSON stored as text: written with `JSON.stringify`, parsed by the adapter when read. */
type JsonText<Write = string> = ColumnType<string, Write, Write>;
/** An ISO-8601 UTC time, `2024-03-01T10:00:00.000Z`, from the database's clock. */
type Time = string;

export interface CoreTables {
  migrations: { track: string; version: number; applied_at: Generated<string> };
  checkpoints: { name: string; position: number; updated_at: Generated<Time> };
  idempotency: {
    key: string;
    fingerprint: string;
    status: "in-progress" | "completed";
    result: ColumnType<string | null, string | null, string | null>;
    locked_until: Time;
    expires_at: Time;
  };
  documents: { collection: string; id: string; data: JsonText; updated_at: Generated<Time> };
}

/** An event as stored: in the event store's `events`, or the state store's `outbox`. */
export interface EventTable {
  /** INTEGER PRIMARY KEY AUTOINCREMENT: never reused, even after the outbox is pruned. */
  global_position: ColumnType<number, never, never>;
  event_id: string;
  stream: string;
  stream_version: number;
  type: string;
  schema_version: number;
  data: JsonText;
  metadata: JsonText;
  recorded_at: Generated<Time>;
}

export interface EventSourcedTables {
  streams: { stream: string; version: number };
  events: EventTable;
  snapshots: { stream: string; version: number; schema_version: number; state: JsonText; taken_at: Generated<Time> };
}

export interface StateBasedTables {
  states: {
    key: string;
    version: number;
    event_count: number;
    schema_version: number | null;
    data: ColumnType<string | null, string | null, string | null>;
    updated_at: Generated<Time>;
  };
  outbox: EventTable;
}

export type ProjectedDatabase = CoreTables & EventSourcedTables & StateBasedTables;
