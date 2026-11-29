import {
  ConcurrencyConflict,
  Result,
  type AppendResult,
  type DependencyUnavailable,
  type EventStore,
  type RecordedEvent,
} from "@projected/application/event-sourced";
import type { Selectable } from "kysely";
import type { EventTable } from "../database.js";
import { COLUMNS, eventRow, inserts, toRecorded } from "../event-rows.js";
import { attempt, type SqliteClient } from "../sql.js";

/** Raised inside the append transaction to roll it back; never escapes this module. */
class Conflict extends Error {
  readonly actual: number;
  constructor(actual: number) {
    super("conflict");
    this.actual = actual;
  }
}

/**
 * An {@link EventStore} on SQLite. Its tables come from `sqliteMigrator`.
 *
 * Concurrency: an append is one transaction that begins IMMEDIATE, taking SQLite's single write
 * lock before it reads the stream's version, so of two concurrent appends at the same expected
 * version exactly one wins — within a process, and across processes sharing the file.
 *
 * Ordering: SQLite has one writer at a time, and a transaction's positions are handed out and
 * committed under that one lock, so global positions become visible strictly in order with no
 * lock of the store's own. The price is the same as Postgres's ordering lock — one append
 * transaction at a time — without the network round trips.
 */
export function sqliteEventStore(db: SqliteClient): EventStore {
  const dependency = "sqlite event store";

  return {
    readStream: (stream, readOptions = {}) =>
      attempt(dependency, async () => {
        const after = readOptions.after ?? 0;
        if (after === 0) {
          const rows = await db.selectFrom("events").select(COLUMNS).where("stream", "=", stream).orderBy("stream_version").execute();
          return { version: rows[rows.length - 1]?.stream_version ?? 0, events: rows.map(toRecorded) };
        }
        // One statement, so that the version and the events after `after` are of the same moment.
        const rows = await db
          .selectFrom("streams")
          .leftJoin("events", (join) => join.onRef("events.stream", "=", "streams.stream").on("events.stream_version", ">", after))
          .select(["streams.version as head", ...COLUMNS.map((column) => `events.${column}` as const)])
          .where("streams.stream", "=", stream)
          .orderBy("events.stream_version")
          .execute();
        const events = rows.flatMap((row) => (row.event_id === null ? [] : [toRecorded(row as Selectable<EventTable>)]));
        return { version: rows[0]?.head ?? 0, events };
      }),

    appendToStream: async (stream, events, { expectedVersion }) => {
      const appended = await attempt(dependency, () =>
        db
          .transaction()
          .execute(async (tx): Promise<AppendResult> => {
            const row = await tx.selectFrom("streams").select("version").where("stream", "=", stream).executeTakeFirst();
            const actual = row?.version ?? 0;
            if (expectedVersion !== "any" && expectedVersion !== actual) throw new Conflict(actual);
            if (events.length === 0) return { version: actual, events: [] };

            const version = actual + events.length;
            await tx
              .insertInto("streams")
              .values({ stream, version })
              .onConflict((conflict) => conflict.column("stream").doUpdateSet({ version }))
              .execute();
            const recorded: RecordedEvent[] = [];
            for (const rows of inserts(events.map(eventRow(stream, actual)))) {
              recorded.push(...(await tx.insertInto("events").values(rows).returning(COLUMNS).execute()).map(toRecorded));
            }
            return { version, events: recorded.sort((a, b) => a.streamVersion - b.streamVersion) };
          })
          .catch((error: unknown) => (error instanceof Conflict ? error : Promise.reject(error))),
      );
      if (appended.isErr()) return Result.err(appended.error);
      const value = appended.value;
      if (value instanceof Conflict) {
        return Result.err(
          new ConcurrencyConflict({
            key: stream,
            expectedVersion,
            actualVersion: value.actual,
            message: `Stream ${stream} is at version ${value.actual}, expected ${expectedVersion}`,
          }),
        );
      }
      return Result.ok(value);
    },

    readAll: ({ after, limit }): Promise<Result<readonly RecordedEvent[], DependencyUnavailable>> =>
      attempt(dependency, async () => {
        const rows = await db.selectFrom("events").select(COLUMNS).where("global_position", ">", after).orderBy("global_position").limit(limit).execute();
        return rows.map(toRecorded);
      }),
  };
}
