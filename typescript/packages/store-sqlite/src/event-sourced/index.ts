/** SQLite stores for event-sourced projects: the event store, plus every shared store. */
import type { SchemaMigrator } from "@projected/application";
import { CORE_MIGRATIONS, tracksMigrator } from "../migrate.js";
import type { SqliteClient } from "../sql.js";
import { sqliteCheckpointStore, sqliteDocumentStore, sqliteIdempotencyStore } from "../stores.js";
import { sqliteEventStore } from "./event-store.js";
import { EVENT_SOURCED_MIGRATIONS } from "./migrations.js";
import { sqliteSnapshotStore } from "./snapshots.js";

export * from "../index.js";
export { sqliteEventStore } from "./event-store.js";
export { sqliteSnapshotStore } from "./snapshots.js";

/**
 * Every table an event-sourced project needs, as one {@link SchemaMigrator} named `projected`.
 * List it in the service's migrations module, which `projected migrate` applies before a rollout
 * and the service checks (or applies) at start. Safe from several processes at once.
 */
export function sqliteMigrator(db: SqliteClient): SchemaMigrator {
  return tracksMigrator(db, { name: "projected", tracks: { core: CORE_MIGRATIONS, "event-sourced": EVENT_SOURCED_MIGRATIONS } });
}

/** Every SQLite-backed port, sharing one client. */
export function sqliteStores(db: SqliteClient) {
  return {
    eventStore: sqliteEventStore(db),
    snapshots: sqliteSnapshotStore(db),
    checkpoints: sqliteCheckpointStore(db),
    idempotency: sqliteIdempotencyStore(db),
    documents: sqliteDocumentStore(db),
  };
}
