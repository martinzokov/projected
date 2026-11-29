import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  Result,
  aggregateRepository,
  catchUp,
  createApplication,
  defineAggregate,
  defineCommand,
  defineContracts,
  defineEvent,
  defineEventHandler,
  z,
  type CommandHandler,
} from "@projected/application/event-sourced";
import {
  checkpointStoreConformance,
  documentStoreConformance,
  eventStoreConformance,
  idempotencyStoreConformance,
  principal,
  sequentialIds,
  snapshotStoreConformance,
} from "@projected/testing/event-sourced";
import { fromDatabase, schemaMigrator, sqliteMigrator, sqliteReadiness, sqliteStores, type SqliteClient } from "@projected/store-sqlite/event-sourced";
import * as stateBased from "@projected/store-sqlite/state-based";
import { stateStoreConformance } from "@projected/testing/state-based";

/**
 * SQLite needs no server: every test gets a database of its own, in memory or, where several
 * connections or processes share it, in a file of its own.
 */
const directory = mkdtempSync(join(tmpdir(), "projected-sqlite-"));
let counter = 0;
const file = () => join(directory, `test-${++counter}.db`);

afterAll(() => rmSync(directory, { recursive: true, force: true }));

const memory = (): SqliteClient => fromDatabase(new DatabaseSync(":memory:"));

async function migrated(migrator: typeof sqliteMigrator = sqliteMigrator, db: SqliteClient = memory()): Promise<SqliteClient> {
  (await migrator(db).apply()).unwrap();
  return db;
}
const stores = async () => sqliteStores(await migrated());
const stateBasedStores = async () => stateBased.sqliteStores(await migrated(stateBased.sqliteMigrator));

/** Another process holding the file's write lock for `ms`, as a second instance of the service would. */
function lockFromAnotherProcess(path: string, ms: number): Promise<void> {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN IMMEDIATE");
    db.exec("UPDATE streams SET version = version + 1 WHERE stream = 'order-1'");
    process.stdout.write("locked\\n");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, Number(process.argv[2]));
  `;
  const child = spawn(process.execPath, ["--no-warnings", "-e", script, path, String(ms)], { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? undefined : reject(new Error(`lock holder exited with ${code}`))));
  });
}

describe("sqlite", () => {
  it("is ready while the database answers", async () => {
    const checked = await sqliteReadiness(memory()).check();

    expect(checked.isOk()).toBe(true);
  });

  it("is not ready once the database is closed, and says so", async () => {
    const database = new DatabaseSync(":memory:");
    const db = fromDatabase(database);
    database.close();

    const checked = await sqliteReadiness(db).check();

    expect(checked.isErr() && checked.error).toMatchObject({ _tag: "DependencyUnavailable", dependency: "sqlite" });
  });

  eventStoreConformance("sqlite", async () => (await stores()).eventStore);
  stateStoreConformance("sqlite", async () => (await stateBasedStores()).stateStore);
  checkpointStoreConformance("sqlite", async () => (await stores()).checkpoints);
  idempotencyStoreConformance("sqlite", async () => (await stores()).idempotency);
  documentStoreConformance("sqlite", async () => (await stores()).documents);
  snapshotStoreConformance("sqlite", async () => (await stores()).snapshots);

  describe("migrations", () => {
    it("list what is pending without changing anything, then nothing once applied", async () => {
      const db = memory();
      const migrator = stateBased.sqliteMigrator(db);

      const before = (await migrator.pending()).unwrap();
      const tables = (await db.introspection.getTables()).length;
      (await migrator.apply()).unwrap();
      const after = (await migrator.pending()).unwrap();

      expect(before).toEqual(["core@1", "state-based@1"]);
      expect(tables).toBe(0);
      expect(after).toEqual([]);
    });

    // Across processes, migrators take the write lock in turn (BEGIN IMMEDIATE, as the
    // several-process tests below show for appends); within one, they share its one client.
    it("apply each migration exactly once, however many migrators run at the same time", async () => {
      const db = memory();

      const runs = await Promise.all([1, 2, 3].map(() => sqliteMigrator(db).apply()));

      expect(runs.flatMap((run) => run.unwrap()).sort()).toEqual(["core@1", "event-sourced@1", "event-sourced@2"]);
    });

    it("keep each flavour's tables on its own track, so one database can hold both", async () => {
      const db = await migrated();

      const applied = await stateBased.sqliteMigrator(db).apply();

      expect(applied.unwrap()).toEqual(["state-based@1"]);
    });

    it("give a service's own tables a track of their own in the same database", async () => {
      const db = await migrated();
      const invoices = schemaMigrator(db, {
        name: "billing",
        tracks: { invoices: [{ version: 1, up: (scoped) => scoped.schema.createTable("invoices").addColumn("id", "text", (c) => c.primaryKey()).execute() }] },
      });

      const applied = await invoices.apply();
      const tables = (await db.introspection.getTables()).map((table) => table.name);

      expect(applied.unwrap()).toEqual(["invoices@1"]);
      expect(tables).toContain("invoices");
      expect((await sqliteMigrator(db).pending()).unwrap()).toEqual([]);
    });

    it("keep projected's migration tracks to projected", () => {
      expect(() => schemaMigrator(memory(), { name: "billing", tracks: { core: [] } })).toThrow(/track "core" is projected's own/);
    });

    it("report missing tables as an unavailable dependency that names the command to run", async () => {
      const { eventStore } = sqliteStores(memory());

      const read = await eventStore.readStream("x-1");

      expect(read.isErr() && read.error.message).toMatch(/run `projected migrate`/);
    });
  });

  describe("shared by several processes", () => {
    it("waits for another process's write, then sees it: a stale append conflicts instead of overwriting", async () => {
      const path = file();
      const { eventStore } = sqliteStores(await migrated(sqliteMigrator, fromDatabase(new DatabaseSync(path))));
      (await eventStore.appendToStream("order-1", [{ type: "A", schemaVersion: 1, data: {} }], { expectedVersion: 0 })).unwrap();
      await lockFromAnotherProcess(path, 300);

      const stale = await eventStore.appendToStream("order-1", [{ type: "B", schemaVersion: 1, data: {} }], { expectedVersion: 1 });

      expect(stale.isErr() && stale.error).toMatchObject({ _tag: "ConcurrencyConflict", actualVersion: 2 });
    });

    it("reports a write lock held past its busy timeout as unavailable, never throwing", async () => {
      const path = file();
      await migrated(sqliteMigrator, fromDatabase(new DatabaseSync(path)));
      const impatient = sqliteStores(fromDatabase(new DatabaseSync(path), { busyTimeoutMs: 50 }));
      await lockFromAnotherProcess(path, 1_000);

      const append = await impatient.eventStore.appendToStream("order-2", [{ type: "A", schemaVersion: 1, data: {} }], { expectedVersion: 0 });

      expect(append.isErr() && append.error).toMatchObject({ _tag: "DependencyUnavailable", dependency: "sqlite event store" });
    });
  });

  it("saves and prunes an outbox larger than one statement's parameters and one delete batch", async () => {
    const { stateStore } = await stateBasedStores();
    const events = Array.from({ length: 5_001 }, (_, index) => ({ type: "Counted", schemaVersion: 1, data: { index } }));
    const saved = (await stateStore.save("counter-1", { state: { schemaVersion: 1, data: {} }, events }, { expectedVersion: 0 })).unwrap();

    const pruned = await stateStore.pruneOutbox({ upTo: saved.events.at(-1)?.globalPosition ?? 0, recordedBefore: new Date(Date.now() + 60_000).toISOString() });

    expect(saved.events.map((event) => event.streamVersion)).toEqual(events.map((_, index) => index + 1));
    expect(pruned.unwrap()).toBe(5_001);
    expect((await stateStore.readAll({ after: 0, limit: 1 })).unwrap()).toEqual([]);
  });

  describe("a whole application", () => {
    const Deposited = defineEvent("Deposited", { schema: z.object({ amount: z.number() }) });
    const Account = defineAggregate({
      name: "account",
      initialState: (): number => 0,
      events: [Deposited],
      evolve: { Deposited: (balance, { amount }) => balance + amount },
    });
    const Deposit = defineCommand({
      type: "deposit-money",
      input: z.object({ accountId: z.string(), amount: z.number().positive() }),
      output: z.object({ balance: z.number() }),
    });
    const Balance = z.object({ accountId: z.string(), balance: z.number() });

    it("persists events, projects them and protects against duplicates", async () => {
      const { eventStore, checkpoints, idempotency, documents } = await stores();
      const accounts = aggregateRepository(Account, eventStore);
      const balances = documents.collection("balances", Balance);
      const deposit: CommandHandler<typeof Deposit> = async ({ accountId, amount }, context) =>
        (await accounts.execute(accountId, () => Result.ok([Deposited({ amount })]), context)).map(({ state }) => ({ balance: state }));
      const projection = defineEventHandler({
        name: "balances",
        events: [Deposited],
        handle: {
          Deposited: async ({ stream }) => {
            const accountId = stream.slice("account-".length);
            const loaded = await accounts.load(accountId);
            if (loaded.isErr()) return Result.err(loaded.error);
            return balances.put(accountId, { accountId, balance: loaded.value.state });
          },
        },
      });
      const app = createApplication(defineContracts({ name: "bank", access: "authenticated", commands: [Deposit] }), {
        ids: sequentialIds(),
        commands: { "deposit-money@1": deposit },
        idempotency: { store: idempotency },
        eventHandling: { handlers: [projection], store: eventStore, checkpoints },
      });
      const teller = principal("u-teller");

      await app.execute(Deposit, { accountId: "a-1", amount: 10 }, { principal: teller, idempotencyKey: "dep-1" });
      await app.execute(Deposit, { accountId: "a-1", amount: 10 }, { principal: teller, idempotencyKey: "dep-1" });
      await app.execute(Deposit, { accountId: "a-1", amount: 5 }, { principal: teller, idempotencyKey: "dep-2" });

      expect((await balances.get("a-1")).unwrap()).toEqual({ accountId: "a-1", balance: 15 });
      expect((await eventStore.readStream("account-a-1")).unwrap().events.map((event) => event.metadata.principalId)).toEqual([
        "u-teller",
        "u-teller",
      ]);
      expect((await catchUp(projection, eventStore, checkpoints)).unwrap().handled).toBe(0);
    });
  });
});
