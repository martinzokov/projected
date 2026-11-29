/** SQLite stores for state-based projects: the state store and its outbox, plus every shared store. */
import type { SchemaMigrator } from "@projected/application";
import { CORE_MIGRATIONS, tracksMigrator } from "../migrate.js";
import type { SqliteClient } from "../sql.js";
import { sqliteCheckpointStore, sqliteDocumentStore, sqliteIdempotencyStore } from "../stores.js";
import { sqliteStateStore } from "./state-store.js";
import { STATE_BASED_MIGRATIONS } from "./migrations.js";

export * from "../index.js";
export { sqliteStateStore } from "./state-store.js";

/**
 * Every table a state-based project needs, as one {@link SchemaMigrator} named `projected`.
 * List it in the service's migrations module, which `projected migrate` applies before a rollout
 * and the service checks (or applies) at start. Safe from several processes at once.
 */
export function sqliteMigrator(db: SqliteClient): SchemaMigrator {
  return tracksMigrator(db, { name: "projected", tracks: { core: CORE_MIGRATIONS, "state-based": STATE_BASED_MIGRATIONS } });
}

/** Every SQLite-backed port, sharing one client. */
export function sqliteStores(db: SqliteClient) {
  return {
    stateStore: sqliteStateStore(db),
    checkpoints: sqliteCheckpointStore(db),
    idempotency: sqliteIdempotencyStore(db),
    documents: sqliteDocumentStore(db),
  };
}
