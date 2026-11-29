import {
  ConcurrencyConflict,
  Result,
  type DependencyUnavailable,
  type RecordedEvent,
  type SaveResult,
  type StateStore,
  type StoredState,
} from "@projected/application/state-based";
import { COLUMNS, eventRow, inserts, toRecorded } from "../event-rows.js";
import { attempt, now, parse, type SqliteClient } from "../sql.js";

/** Rows deleted per statement when pruning, so that no statement holds the write lock for long. */
const PRUNE_BATCH = 5_000;

/** Raised inside the save transaction to roll it back; never escapes this module. */
class Conflict extends Error {
  readonly actual: number;
  constructor(actual: number) {
    super("conflict");
    this.actual = actual;
  }
}

/**
 * A {@link StateStore} on SQLite: one `states` row per aggregate, and an `outbox` table written
 * in the same transaction. Its tables come from `sqliteMigrator`.
 *
 * Concurrency: a save is one transaction that begins IMMEDIATE, taking SQLite's single write
 * lock before it reads the aggregate's version, so of two concurrent saves at the same expected
 * version exactly one wins. A removed aggregate keeps its row, with no data, so its version
 * keeps counting.
 *
 * Ordering: one writer at a time, so outbox positions are handed out and become visible
 * strictly in order, with no lock of the store's own.
 */
export function sqliteStateStore(db: SqliteClient): StateStore {
  const dependency = "sqlite state store";

  return {
    load: (key): Promise<Result<StoredState, DependencyUnavailable>> =>
      attempt(dependency, async () => {
        const row = await db.selectFrom("states").select(["version", "schema_version", "data"]).where("key", "=", key).executeTakeFirst();
        if (row === undefined) return { version: 0, state: undefined };
        return {
          version: row.version,
          state: row.schema_version === null || row.data === null ? undefined : { schemaVersion: row.schema_version, data: parse(row.data) },
        };
      }),

    save: async (key, write, { expectedVersion }) => {
      const saved = await attempt(dependency, () =>
        db
          .transaction()
          .execute(async (tx): Promise<SaveResult> => {
            const row = await tx.selectFrom("states").select(["version", "event_count"]).where("key", "=", key).executeTakeFirst();
            const actual = row?.version ?? 0;
            const emitted = row?.event_count ?? 0;
            if (expectedVersion !== "any" && expectedVersion !== actual) throw new Conflict(actual);

            const version = actual + 1;
            const columns = {
              version,
              event_count: emitted + write.events.length,
              schema_version: write.state?.schemaVersion ?? null,
              data: write.state === null ? null : JSON.stringify(write.state.data),
            };
            await tx
              .insertInto("states")
              .values({ key, ...columns })
              .onConflict((conflict) => conflict.column("key").doUpdateSet({ ...columns, updated_at: now }))
              .execute();
            const recorded: RecordedEvent[] = [];
            for (const rows of inserts(write.events.map(eventRow(key, emitted)))) {
              recorded.push(...(await tx.insertInto("outbox").values(rows).returning(COLUMNS).execute()).map(toRecorded));
            }
            return { version, events: recorded.sort((a, b) => a.streamVersion - b.streamVersion) };
          })
          .catch((error: unknown) => (error instanceof Conflict ? error : Promise.reject(error))),
      );
      if (saved.isErr()) return Result.err(saved.error);
      const value = saved.value;
      if (value instanceof Conflict) {
        return Result.err(
          new ConcurrencyConflict({
            key,
            expectedVersion,
            actualVersion: value.actual,
            message: `${key} is at version ${value.actual}, expected ${expectedVersion}`,
          }),
        );
      }
      return Result.ok(value);
    },

    readAll: ({ after, limit }): Promise<Result<readonly RecordedEvent[], DependencyUnavailable>> =>
      attempt(dependency, async () => {
        const rows = await db.selectFrom("outbox").select(COLUMNS).where("global_position", ">", after).orderBy("global_position").limit(limit).execute();
        return rows.map(toRecorded);
      }),

    pruneOutbox: ({ upTo, recordedBefore }) =>
      attempt(dependency, async () => {
        // Times are stored as ISO-8601 UTC text, which compares as it sorts.
        const before = new Date(recordedBefore).toISOString();
        let pruned = 0;
        for (;;) {
          const deleted = await db
            .deleteFrom("outbox")
            .where("global_position", "in", (eb) =>
              eb
                .selectFrom("outbox")
                .select("global_position")
                .where("global_position", "<=", upTo)
                .where("recorded_at", "<", before)
                .orderBy("global_position")
                .limit(PRUNE_BATCH),
            )
            .executeTakeFirst();
          const count = Number(deleted.numDeletedRows);
          pruned += count;
          if (count < PRUNE_BATCH) return pruned;
        }
      }),
  };
}
