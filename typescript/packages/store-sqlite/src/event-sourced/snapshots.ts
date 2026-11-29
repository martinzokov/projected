import type { SnapshotStore } from "@projected/application/event-sourced";
import { attempt, now, parse, type SqliteClient } from "../sql.js";

/**
 * A {@link SnapshotStore} on SQLite: the latest snapshot of each stream, one row per stream.
 * A save replaces the row only with a later version, so a slow writer never puts an older
 * snapshot back.
 */
export function sqliteSnapshotStore(db: SqliteClient): SnapshotStore {
  const dependency = "sqlite snapshots";
  return {
    load: (stream) =>
      attempt(dependency, async () => {
        const row = await db.selectFrom("snapshots").select(["version", "schema_version", "state"]).where("stream", "=", stream).executeTakeFirst();
        return row === undefined ? undefined : { version: row.version, schemaVersion: row.schema_version, state: parse(row.state) };
      }),
    save: (stream, snapshot) =>
      attempt(dependency, async () => {
        await db
          .insertInto("snapshots")
          .values({ stream, version: snapshot.version, schema_version: snapshot.schemaVersion, state: JSON.stringify(snapshot.state) })
          .onConflict((conflict) =>
            conflict
              .column("stream")
              .doUpdateSet((eb) => ({
                version: eb.ref("excluded.version"),
                schema_version: eb.ref("excluded.schema_version"),
                state: eb.ref("excluded.state"),
                taken_at: now,
              }))
              .where("snapshots.version", "<", (eb) => eb.ref("excluded.version")),
          )
          .execute();
      }),
  };
}
