import { sql } from "kysely";
import { NOW_DEFAULT, type Migration } from "../migrate.js";

/**
 * The event store's tables: one row per stream for concurrency, and the events themselves; then
 * the latest snapshot of each stream. Names match store-postgres's.
 */
export const EVENT_SOURCED_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    up: async (db) => {
      await db.schema
        .createTable("streams")
        .addColumn("stream", "text", (c) => c.primaryKey())
        .addColumn("version", "integer", (c) => c.notNull())
        .execute();
      await db.schema
        .createTable("events")
        // AUTOINCREMENT, not a bare rowid: positions are never reused, whatever is deleted.
        .addColumn("global_position", "integer", (c) => c.primaryKey().autoIncrement())
        .addColumn("event_id", "text", (c) => c.notNull().unique())
        .addColumn("stream", "text", (c) => c.notNull())
        .addColumn("stream_version", "integer", (c) => c.notNull())
        .addColumn("type", "text", (c) => c.notNull())
        .addColumn("schema_version", "integer", (c) => c.notNull())
        .addColumn("data", "text", (c) => c.notNull())
        .addColumn("metadata", "text", (c) => c.notNull().defaultTo(sql.raw("'{}'")))
        .addColumn("recorded_at", "text", (c) => c.notNull().defaultTo(NOW_DEFAULT))
        .addUniqueConstraint("events_stream_stream_version_key", ["stream", "stream_version"])
        .execute();
    },
  },
  {
    version: 2,
    up: async (db) => {
      await db.schema
        .createTable("snapshots")
        .addColumn("stream", "text", (c) => c.primaryKey())
        .addColumn("version", "integer", (c) => c.notNull())
        .addColumn("schema_version", "integer", (c) => c.notNull())
        .addColumn("state", "text", (c) => c.notNull())
        .addColumn("taken_at", "text", (c) => c.notNull().defaultTo(NOW_DEFAULT))
        .execute();
    },
  },
];
