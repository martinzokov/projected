import { CompiledQuery, SqliteDialect, SqliteDriver, type DatabaseConnection, type Driver, type SqliteDatabase, type SqliteDialectConfig } from "kysely";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";

/**
 * The seam between the stores and a SQLite engine. The stores speak Kysely over projected's
 * tables and never touch a driver; what differs between engines lives here:
 *
 * - `node:sqlite` (`nodeSqlite`, the default: built into Node, no native build step),
 * - anything with better-sqlite3's synchronous shape (`sqliteDialect(new Database(path))`),
 * - a future Cloudflare D1 adapter, which needs more than a dialect — see the README.
 *
 * Every write transaction starts with `BEGIN IMMEDIATE`: it takes SQLite's single write lock up
 * front, so two processes reading a version and then writing can never both pass the check, and
 * a writer that has to wait does so in the busy handler (`busy_timeout`) instead of failing with
 * SQLITE_BUSY halfway through. Kysely already serializes a process's queries on its one
 * connection, so within a process a transaction also excludes every other query.
 */

/** Statements that return rows, for a `node:sqlite` too old to report a statement's columns. */
const READER = /^\s*(select|with|pragma|values|explain)\b|\breturning\b/i;

const parameter = (value: unknown): SQLInputValue => {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value as SQLInputValue;
};

/** Whether a statement returns rows: `columns()` where Node has it (22.16+), else its text. */
function reads(statement: StatementSync, text: string): boolean {
  const withColumns = statement as Partial<Pick<StatementSync, "columns">>;
  return typeof withColumns.columns === "function" ? withColumns.columns().length > 0 : READER.test(text);
}

/** A `node:sqlite` database in the synchronous shape Kysely's SQLite dialect drives. */
export function nodeSqlite(database: DatabaseSync): SqliteDatabase {
  return {
    close: () => database.close(),
    prepare: (text) => {
      const statement = database.prepare(text);
      const values = (parameters: ReadonlyArray<unknown>) => parameters.map(parameter);
      return {
        reader: reads(statement, text),
        all: (parameters) => statement.all(...values(parameters)),
        run: (parameters) => statement.run(...values(parameters)),
        iterate: (parameters) => statement.iterate(...values(parameters)),
      };
    },
  };
}

/** Kysely's SQLite driver, with write transactions that take the write lock when they begin. */
class ImmediateSqliteDriver extends SqliteDriver {
  override async beginTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("begin immediate"));
  }
}

class ImmediateSqliteDialect extends SqliteDialect {
  readonly #config: SqliteDialectConfig;
  constructor(config: SqliteDialectConfig) {
    super(config);
    this.#config = config;
  }
  override createDriver(): Driver {
    return new ImmediateSqliteDriver(this.#config);
  }
}

/** Kysely's SQLite dialect over a synchronous SQLite database (better-sqlite3, or `nodeSqlite(...)`), with `BEGIN IMMEDIATE`. */
export function sqliteDialect(database: SqliteDatabase): SqliteDialect {
  return new ImmediateSqliteDialect({ database });
}
