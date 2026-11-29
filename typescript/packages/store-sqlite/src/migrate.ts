import { panic, type SchemaMigrator } from "@projected/application";
import { sql, type Kysely } from "kysely";
import { attempt, type SqliteClient } from "./sql.js";

/**
 * One schema change. Never edit a published entry: add a new one. `up` gets the database and
 * builds its change with Kysely's schema builder (`db.schema.createTable(...)`), or `sql` for
 * what the builder cannot say. SQLite has no schemas: the database file is the project's.
 */
export interface Migration {
  readonly version: number;
  readonly up: (db: Kysely<unknown>) => Promise<void>;
}

/**
 * Independent, ordered lists of migrations, keyed by track. Each flavour's tables are their own
 * track next to the shared `core` one, so the two flavours can never collide on a version number;
 * a service's own tables are a track of their own (any name but `core` and the flavours').
 */
export type MigrationTracks = Readonly<Record<string, readonly Migration[]>>;

/** A column default of the database's clock, in the format every time column holds. DDL takes no parameters. */
export const NOW_DEFAULT = sql.raw(`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`);

/** Tables both flavours need: checkpoints, idempotency records and documents. Names match store-postgres's. */
export const CORE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    up: async (db) => {
      await db.schema
        .createTable("checkpoints")
        .addColumn("name", "text", (c) => c.primaryKey())
        .addColumn("position", "integer", (c) => c.notNull())
        .addColumn("updated_at", "text", (c) => c.notNull().defaultTo(NOW_DEFAULT))
        .execute();
      await db.schema
        .createTable("idempotency")
        .addColumn("key", "text", (c) => c.primaryKey())
        .addColumn("fingerprint", "text", (c) => c.notNull())
        .addColumn("status", "text", (c) => c.notNull().check(sql`status IN ('in-progress', 'completed')`))
        .addColumn("result", "text")
        .addColumn("locked_until", "text", (c) => c.notNull())
        .addColumn("expires_at", "text", (c) => c.notNull())
        .execute();
      await db.schema.createIndex("idempotency_expires_at").on("idempotency").column("expires_at").execute();
      await db.schema
        .createTable("documents")
        .addColumn("collection", "text", (c) => c.notNull())
        .addColumn("id", "text", (c) => c.notNull())
        .addColumn("data", "text", (c) => c.notNull().check(sql`json_valid(data)`))
        .addColumn("updated_at", "text", (c) => c.notNull().defaultTo(NOW_DEFAULT))
        .addPrimaryKeyConstraint("documents_pkey", ["collection", "id"])
        .execute();
    },
  },
];

const id = (track: string, migration: Migration) => `${track}@${migration.version}`;

/** The migrations already applied, as `track@version`; none before the first run. */
async function applied(db: SqliteClient): Promise<ReadonlySet<string>> {
  const table = await sql<{ found: number }>`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'migrations'`.execute(db);
  if (table.rows.length === 0) return new Set();
  const rows = await db.selectFrom("migrations").select(["track", "version"]).execute();
  return new Set(rows.map((row) => `${row.track}@${row.version}`));
}

/** What {@link runMigrations} would apply, changing nothing (not even creating the migrations table). */
async function pendingMigrations(db: SqliteClient, tracks: MigrationTracks): Promise<string[]> {
  const done = await applied(db);
  return Object.entries(tracks).flatMap(([track, migrations]) => migrations.map((migration) => id(track, migration)).filter((m) => !done.has(m)));
}

/**
 * Create or upgrade the tables of the given tracks, returning what was applied. Each migration
 * runs once, in order, recorded in `migrations`, all in one transaction — SQLite's DDL is
 * transactional. Safe from several processes at once: the transaction begins IMMEDIATE, so
 * concurrent migrators take the write lock in turn and each sees what the last one applied.
 */
async function runMigrations(db: SqliteClient, tracks: MigrationTracks): Promise<string[]> {
  return db.transaction().execute(async (tx) => {
    await tx.schema
      .createTable("migrations")
      .ifNotExists()
      .addColumn("track", "text", (c) => c.notNull())
      .addColumn("version", "integer", (c) => c.notNull())
      .addColumn("applied_at", "text", (c) => c.notNull().defaultTo(NOW_DEFAULT))
      .addPrimaryKeyConstraint("migrations_pkey", ["track", "version"])
      .execute();
    const done = await applied(tx);
    const appliedNow: string[] = [];
    for (const [track, migrations] of Object.entries(tracks)) {
      for (const migration of migrations.filter((m) => !done.has(id(track, m)))) {
        await migration.up(tx as unknown as Kysely<unknown>);
        await tx.insertInto("migrations").values({ track, version: migration.version }).execute();
        appliedNow.push(id(track, migration));
      }
    }
    return appliedNow;
  });
}

export interface SchemaMigratorOptions {
  /** Names the tables in reports and errors: `projected`, or the adapter that owns them. */
  readonly name: string;
  readonly tracks: MigrationTracks;
}

/** projected's own tracks: a service's tables taking one of these names would skip or clash with its migrations. */
const PROJECTED_TRACKS = ["core", "event-sourced", "state-based"];

/** A {@link SchemaMigrator} over migration tracks in the database. */
export function tracksMigrator(db: SqliteClient, options: SchemaMigratorOptions): SchemaMigrator {
  const dependency = `sqlite ${options.name} tables`;
  return {
    name: options.name,
    pending: () => attempt(dependency, () => pendingMigrations(db, options.tracks)),
    apply: () => attempt(dependency, () => runMigrations(db, options.tracks)),
  };
}

/**
 * A {@link SchemaMigrator} for a service's own tables — an adapter of its own that needs one —
 * kept in the same database and applied by `projected migrate` with projected's.
 */
export function schemaMigrator(db: SqliteClient, options: SchemaMigratorOptions): SchemaMigrator {
  const taken = Object.keys(options.tracks).filter((track) => PROJECTED_TRACKS.includes(track));
  if (taken.length > 0) panic(`Migration track "${taken[0]}" is projected's own: name the track after the tables it creates`);
  return tracksMigrator(db, options);
}
