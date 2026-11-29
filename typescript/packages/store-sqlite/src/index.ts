/**
 * @projected/store-sqlite — SQLite adapters for every storage port. Infrastructure-only:
 * import it from `src/infrastructure/config`.
 *
 * This entry point holds what both flavours share: the client — Kysely over projected's typed
 * tables — and the checkpoint, idempotency and document stores. The tables' migrator and the
 * aggregate store come from the project's flavour, which also re-exports all of this:
 *
 * ```ts
 * import { DatabaseSync } from "node:sqlite";
 * import { fromDatabase, sqliteMigrator, sqliteStores } from "@projected/store-sqlite/event-sourced";
 * import { prepareSchema } from "@projected/runtime";
 *
 * const db = fromDatabase(new DatabaseSync(process.env.DATABASE_PATH ?? "service.db"));
 * const schema = await prepareSchema([sqliteMigrator(db)]); // or `projected migrate`, before rollout
 * if (schema.isErr()) throw schema.error;
 * const { eventStore, checkpoints, idempotency, documents } = sqliteStores(db);
 * ```
 */
export { fromDatabase, fromDialect, type SqliteClient, type SqliteDatabaseOptions } from "./sql.js";
export { nodeSqlite, sqliteDialect } from "./driver.js";
export type { CoreTables, EventSourcedTables, EventTable, ProjectedDatabase, StateBasedTables } from "./database.js";
export { schemaMigrator, type Migration, type MigrationTracks, type SchemaMigratorOptions } from "./migrate.js";
export { sqliteCheckpointStore, sqliteDocumentStore, sqliteIdempotencyStore } from "./stores.js";
export { sqliteReadiness, type SqliteReadinessOptions } from "./readiness.js";
