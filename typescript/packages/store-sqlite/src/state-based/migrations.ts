import { sql } from "kysely";
import { NOW_DEFAULT, type Migration } from "../migrate.js";

/**
 * The state store's tables: one row per aggregate, and the outbox written in the same
 * transaction. Names match store-postgres's.
 */
export const STATE_BASED_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    up: async (db) => {
      await db.schema
        .createTable("states")
        .addColumn("key", "text", (c) => c.primaryKey())
        .addColumn("version", "integer", (c) => c.notNull())
        .addColumn("event_count", "integer", (c) => c.notNull())
        .addColumn("schema_version", "integer")
        .addColumn("data", "text")
        .addColumn("updated_at", "text", (c) => c.notNull().defaultTo(NOW_DEFAULT))
        .addCheckConstraint("states_check", sql`(schema_version IS NULL) = (data IS NULL)`)
        .execute();
      await db.schema
        .createTable("outbox")
        // AUTOINCREMENT, not a bare rowid: pruned positions are never handed out again.
        .addColumn("global_position", "integer", (c) => c.primaryKey().autoIncrement())
        .addColumn("event_id", "text", (c) => c.notNull().unique())
        .addColumn("stream", "text", (c) => c.notNull())
        .addColumn("stream_version", "integer", (c) => c.notNull())
        .addColumn("type", "text", (c) => c.notNull())
        .addColumn("schema_version", "integer", (c) => c.notNull())
        .addColumn("data", "text", (c) => c.notNull())
        .addColumn("metadata", "text", (c) => c.notNull().defaultTo(sql.raw("'{}'")))
        .addColumn("recorded_at", "text", (c) => c.notNull().defaultTo(NOW_DEFAULT))
        .addUniqueConstraint("outbox_stream_stream_version_key", ["stream", "stream_version"])
        .execute();
    },
  },
];
