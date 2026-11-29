import { DependencyUnavailable, Result, panic } from "@projected/application";
import { Kysely, sql, type Dialect, type RawBuilder } from "kysely";
import type { DatabaseSync } from "node:sqlite";
import type { ProjectedDatabase } from "./database.js";
import { nodeSqlite, sqliteDialect } from "./driver.js";

/**
 * The adapters' connection: a Kysely instance over projected's tables, so every query is built
 * from typed table and column names rather than SQL strings. `fromDatabase` covers `node:sqlite`;
 * `fromDialect` any other Kysely dialect for SQLite (better-sqlite3 through `sqliteDialect`).
 */
export type SqliteClient = Kysely<ProjectedDatabase>;

export interface SqliteDatabaseOptions {
  /**
   * How long a write waits for another connection's write lock before it fails as unavailable.
   * SQLite has one writer at a time, across every process on the file. Defaults to 5 s.
   */
  readonly busyTimeoutMs?: number;
}

/**
 * A {@link SqliteClient} over a `node:sqlite` database. Destroying the client closes the
 * database; otherwise closing it is the caller's. For a file shared by several processes, open
 * it in WAL mode (`PRAGMA journal_mode = WAL`) so readers never wait for the writer.
 */
export function fromDatabase(database: DatabaseSync, options: SqliteDatabaseOptions = {}): SqliteClient {
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) panic(`busyTimeoutMs must be a whole number of milliseconds (got ${busyTimeoutMs})`);
  database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  return fromDialect(sqliteDialect(nodeSqlite(database)));
}

/** A {@link SqliteClient} over any Kysely dialect for SQLite. Its transactions should begin `IMMEDIATE`, as `sqliteDialect`'s do. */
export function fromDialect(dialect: Dialect): SqliteClient {
  return new Kysely<ProjectedDatabase>({ dialect });
}

const ISO = "%Y-%m-%dT%H:%M:%fZ";

/** The database's clock, as ISO-8601 UTC text with milliseconds — the format every time column holds. */
export const now: RawBuilder<string> = sql<string>`strftime(${ISO}, 'now')`;

/** {@link now} plus `ms` milliseconds. */
export const inMs = (ms: number): RawBuilder<string> => sql<string>`strftime(${ISO}, 'now', ${`+${ms / 1000} seconds`})`;

/** Run a query, turning any driver failure into a `DependencyUnavailable` that names the cause. */
export async function attempt<T>(dependency: string, work: () => Promise<T>): Promise<Result<T, DependencyUnavailable>> {
  try {
    return Result.ok(await work());
  } catch (cause) {
    const message = (cause as Error).message ?? String(cause);
    const hint = /no such table/i.test(message) ? " (tables missing — run `projected migrate`)" : "";
    return Result.err(new DependencyUnavailable({ dependency, message: `${dependency}: ${message}${hint}`, cause }));
  }
}

/** JSON text from the database, parsed. */
export const parse = (text: string): unknown => JSON.parse(text);
