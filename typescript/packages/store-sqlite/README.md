# @projected/store-sqlite

projected's stores on a SQLite file, for both flavours. It has the same ports, conformance
suites and guarantees as `@projected/store-postgres`, with no database server to run.

- **Event-sourced** (`@projected/store-sqlite/event-sourced`): event store with optimistic
  concurrency and a global order, snapshots, checkpoints, idempotency, documents, migrations
  and readiness.
- **State-based** (`@projected/store-sqlite/state-based`): state store with its outbox, and the
  same shared stores.

```ts
import { DatabaseSync } from "node:sqlite";
import { prepareSchema } from "@projected/runtime";
import { fromDatabase, sqliteMigrator, sqliteReadiness, sqliteStores } from "@projected/store-sqlite/event-sourced";

const database = new DatabaseSync(process.env.DATABASE_PATH ?? "service.db");
database.exec("PRAGMA journal_mode = WAL"); // readers don't wait for the writer
const db = fromDatabase(database); // once per process
const schema = await prepareSchema([sqliteMigrator(db)]); // or `projected migrate` before the rollout
if (schema.isErr()) throw schema.error;
const { eventStore, snapshots, checkpoints, idempotency, documents } = sqliteStores(db);
const readiness = sqliteReadiness(db);
```

`projected new service <dir> --flavour <flavour> --aggregate <name> --store sqlite` scaffolds
this wiring. It covers better-auth too, which gets the same client
(`database: { db, type: "sqlite" }`).

## The driver: `node:sqlite`

`fromDatabase` takes Node's built-in `DatabaseSync` (Node 22.13+; on Node 22 it prints an
`ExperimentalWarning`). It was picked over better-sqlite3 for these reasons:

- **Nothing to build.** better-sqlite3 is a native addon: every install compiles or downloads a
  binary, and pnpm 10+ blocks its install script until the project allows it (`allowBuilds`).
  A scaffolded service would fail its first `pnpm install` on a machine without a toolchain.
- **Same semantics.** Both are synchronous, one connection per handle, and run the same SQLite.
  Kysely's `SqliteDialect` drives either, and better-auth supports both.
- **Still swappable.** `fromDialect(sqliteDialect(db))` takes anything with better-sqlite3's
  shape, better-sqlite3 included. `fromDialect` also takes any other Kysely SQLite dialect.

The package imports only `node:sqlite`'s types, so better-sqlite3 users don't load it.

## How it replaces what only PostgreSQL has

| PostgreSQL | SQLite |
|---|---|
| `SELECT … FOR UPDATE` on the stream or state row | Writing transactions begin `IMMEDIATE`: the file's write lock is taken before the version is read, so the check-then-write runs with no other writer in between, from any process |
| Advisory lock so `bigserial` positions become visible in order | Not needed: positions (`INTEGER PRIMARY KEY AUTOINCREMENT`) are allocated under the write lock, and the next writer can't allocate before this one commits. `AUTOINCREMENT` also never reuses a pruned outbox position |
| Advisory lock around migrations | The migrations run in one `IMMEDIATE` transaction. SQLite's DDL is transactional |
| `jsonb`, GIN index, `@>` | JSON as text with a `json_valid` check. `find` compares `data -> field = json(?)`, ordering uses `data ->> field` |
| `timestamptz`, `now()` | ISO-8601 UTC text with milliseconds (`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`), which sorts as it compares. Times still come from the database's clock |
| `bigint` read as a string | `INTEGER` read as a JS number |
| A schema per service (`schema` option) | None: the file is the namespace, so the factories take only the client |

Failures map as they do for Postgres. A locked file past its busy timeout, a closed database or
a missing table becomes `DependencyUnavailable`; the missing-table case adds "run `projected
migrate`" to the message. A stale version becomes `ConcurrencyConflict` with the actual version.
Undecodable data becomes `DependencyFailure`. Nothing throws.

## Where it differs from PostgreSQL

- **One client per process.** SQLite has one writer per file. Within a process, the Kysely
  client queues every query on its one connection. A second `DatabaseSync` on the same file in
  the same thread can deadlock: its synchronous busy wait blocks the event loop while the first
  connection's transaction is waiting on an `await`. Share the client, better-auth included, as
  the scaffold does. Other processes on the same file are fine: they wait up to `busyTimeoutMs`
  (5 s by default) for the lock, then get `DependencyUnavailable`.
- **Throughput.** All writes to the file are serialized, which is thousands of small
  transactions a second on a local disk. Reads run in parallel across processes under WAL, but
  queue behind the writer within one process.
- **Local disk only.** Several processes can share the file only on one machine's disk. SQLite's
  locking is unreliable on network filesystems. Horizontal scaling across machines needs
  PostgreSQL (or a replicated SQLite such as LiteFS, which this package hasn't been tested on).
- **Integers** are exact up to 2^53 (positions, versions, counts). Postgres hands these back as
  strings and the adapter converts them to numbers too, so in practice this matches.
- **Document filters** compare JSON exactly, so a nested object matches only with its keys in
  the same order as the stored one. Primitive and array values behave as on Postgres. No index
  serves the filters: a hot read model wants an expression index (`schemaMigrator`).
- **Readiness** can't interrupt a running statement: `node:sqlite` is synchronous, so a check
  waits behind the process's current query, bounded by its timeout once that query returns.

## Cloudflare D1

D1 isn't built. The schema, the SQL and the stores' logic are shared with what a D1 adapter
would need, and the seam is the client: every store takes a `Kysely<ProjectedDatabase>`, and
only three operations call `db.transaction()`.

### What a D1 adapter needs

1. **A Kysely dialect over the D1 binding** that maps `prepare().bind().all()`. Community ones
   exist. None can offer interactive transactions, because D1 has none: no `BEGIN` over
   several round trips, only `batch()`, which runs a fixed list of statements atomically
   (all commit, or all roll back).
2. **Batch versions of the three transactional operations** (below), behind the same ports.
   Everything else is already one statement.
3. **Smaller statements.** D1 allows 100 bound parameters per statement. The inserts here chunk
   at 140 rows of 7 parameters (SQLite's 999 limit), so D1 would need 14 rows per statement, or
   one parameter per batch: `INSERT INTO events (…) SELECT … FROM json_each(?)` with every row as
   one JSON array. Statements also have a size limit, so a save or append past it must come back
   as an error instead of being split across batches. Splitting would break atomicity.
4. **Errors mapped the same way.** D1's "overloaded" and network errors become
   `DependencyUnavailable`, and a unique-constraint failure on `(stream, stream_version)` becomes
   `ConcurrencyConflict`.
5. **The primary, not a replica.** With D1 read replication, reads after a write need the
   Sessions API's bookmarks, or a `readStream` may miss an event that was just appended and the
   next append will conflict.

### What relies on interactive transactions today

| Operation | Why it is a transaction now | Batch-safe on D1 |
|---|---|---|
| `EventStore.appendToStream` | Read the stream's version, check it in JS, upsert `streams`, insert events | Yes. See below |
| `StateStore.save` (state + outbox) | Read the state's version, check it, upsert the state, insert the outbox rows | Yes, with one extra column |
| Migrations (`apply`) | Read what is applied, then run each pending `up` and record it | projected's own: yes. Arbitrary `up` functions: no |
| Idempotency claim, complete, release | Already one statement each (`INSERT … ON CONFLICT … DO UPDATE … WHERE`) | Yes, as is |
| Snapshots, checkpoints, documents, `pruneOutbox`, reads | Single statements | Yes, as is |

**Appending events, batch-safe.** Let the database check the version, not JS:

- Exact `expectedVersion: N`: `batch([upsert streams SET version = N + k WHERE version = N,
  INSERT events … stream_version N+1 … N+k RETURNING global_position])`. If another writer got
  there first, its events already hold version N+1, so the insert breaks
  `UNIQUE(stream, stream_version)` and the whole batch rolls back. The adapter maps that to
  `ConcurrencyConflict` and reads the actual version for the error. `expectedVersion: 0`
  inserts the `streams` row instead of updating it, so the primary key guards it the same way.
- `expectedVersion: "any"`: compute the versions in SQL,
  `INSERT INTO events … SELECT (SELECT version FROM streams WHERE stream = ?) + n, … FROM json_each(?)`,
  in the same batch as the `streams` update. D1 runs one batch at a time on a single-writer
  database, so nothing can come in between.
- Global order holds for the same reason it holds here: one writer, positions allocated in it.

**Saving state with its outbox, batch-safe.** A version guard alone isn't enough. If the
expected version is 3 and the stored one is already 4, a guarded upsert changes nothing, but
`version = expected + 1` is true, so a guarded outbox insert would still go in. Guard it with a
token instead. Add a `save_id` column to `states`, and in one batch:

1. Upsert the state with `save_id = <new uuid>`, guarded `WHERE states.version = <expected>`,
   `RETURNING version`.
2. `INSERT INTO outbox … SELECT … FROM json_each(?) WHERE EXISTS (SELECT 1 FROM states WHERE key = ? AND save_id = <that uuid>)`.

If step 1 returned no row, it was a conflict: step 2 inserted nothing, and the adapter reports
`ConcurrencyConflict`. `"any"` drops the `WHERE`. Relying on `changes()` across statements would
also work, but it depends on D1 running a batch on one connection, which isn't documented.

**Migrations.** projected's own migrations are fixed lists of DDL. Each can be one batch that
ends with `INSERT INTO migrations (track, version) …`. Two concurrent migrators conflict on the
primary key, one batch rolls back, and that migrator reads the table again and finds nothing
pending. Running them through `wrangler d1 migrations` instead also works.

### What can't be made safe on D1

- **Read-decide-write in application code.** `Migration.up(db)` takes a Kysely handle and may
  read, compute in JS and write. A batch can't do that atomically, so data migrations written
  that way (projected's or a service's own) have no safe D1 equivalent. On D1, migrations have
  to be plain SQL lists.
- **Any other `db.transaction()` against the client**, such as a service adapter that takes the
  client and opens its own transaction. better-auth also runs on D1 without transactions.
- **Saves and appends larger than one batch's limits.** These can't be split and stay atomic,
  so they must fail. Locally the 5,001-event save in this package's tests is one transaction.
  On D1 it would be refused.
- **Running the service where D1 is.** The binding exists only inside a Cloudflare Worker (the
  REST API is for administration, not request traffic). A projected service today is a Node
  process (`@hono/node-server`, `node:crypto`, OpenTelemetry for Node). Moving it to Workers is
  separate work this package doesn't cover.

### Verdict: recommend VPS-hosted SQLite

**I recommend a plain SQLite file on the VPS, behind the app.** D1 is workable for the stores
themselves: every operation projected's ports need is either one statement or a fixed list
that can run as one atomic batch, guarded by the unique constraint or the `save_id` token. None
needs a decision in JS between its read and its write. But D1 is workable only with these
caveats:

- It needs a second implementation of the append, the save and the migrator.
- It needs a schema change (`save_id`).
- Statements have to be rewritten for the 100-parameter limit.
- Very large saves are refused.
- Data migrations must be SQL-only.
- Replicas must be off, or bookmarked.
- The service must be ported to Workers, which is the largest and least known of these.

The VPS path needs none of that. This package runs there today with the guarantees its tests
prove, including across processes on the same file. Back the file up (for example
`sqlite3 service.db ".backup …"`, or Litestream) and run one machine. Revisit D1 only if the
service is moving to Workers anyway.
