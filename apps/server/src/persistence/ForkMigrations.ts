// Keep fork migrations in a separate sequential ledger so upstream IDs never collide.
// They must be idempotent for databases predating the ledger. Reconcile before upstream, then run the fork ledger.

import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { prepareForkLegacyProjects } from "./ForkLegacyProjects.ts";
import Settled from "./Migrations/033_ProjectionThreadsSettled.ts";
import Snoozed from "./Migrations/034_ProjectionThreadsSnoozed.ts";
import DeferredSlashCommandIndex from "./Migrations/107_DeferredSlashCommandIndex.ts";

import ForkMigration0001 from "./ForkMigrations/001_AttachmentCleanupQueue.ts";
import ForkMigration0002 from "./ForkMigrations/002_ProjectionThreadSessionRecovery.ts";
import ForkMigration0003 from "./ForkMigrations/003_DatabaseCompactionJournal.ts";
import ForkMigration0004 from "./ForkMigrations/004_ProjectionThreadTasks.ts";
import ForkMigration0005 from "./ForkMigrations/005_ProjectionThreadMessageSource.ts";
import ForkMigration0006 from "./ForkMigrations/006_ProjectionThreadNativeAgents.ts";
import ForkMigration0007 from "./ForkMigrations/007_ResetProjectionThreadNativeAgents.ts";
import ForkMigration0008 from "./ForkMigrations/008_BackfillProjectionThreadNativeAgents.ts";
import ForkMigration0009 from "./ForkMigrations/009_ForkImportDiagnostics.ts";
import ForkMigration0010 from "./ForkMigrations/010_AttachmentReferenceIndex.ts";
import ForkMigration0011 from "./ForkMigrations/011_TaskDeliveryIndex.ts";
import ForkMigration0012 from "./ForkMigrations/012_ProjectionProjectsWorkspaceFile.ts";
import ForkMigration0013 from "./ForkMigrations/013_FlowRuns.ts";
import ForkMigration0014 from "./ForkMigrations/014_ScheduledTaskFlow.ts";
import GuardTaskDeliveryIndex from "./ForkMigrations/016_GuardTaskDeliveryIndex.ts";
import ForkMigration0017 from "./ForkMigrations/017_ProjectTodos.ts";

const FORK_MIGRATIONS_TABLE = "fork_sql_migrations";

const forkMigrationEntries = [
  [1, "AttachmentCleanupQueue", ForkMigration0001],
  [2, "ProjectionThreadSessionRecovery", ForkMigration0002],
  [3, "DatabaseCompactionJournal", ForkMigration0003],
  [4, "ProjectionThreadTasks", ForkMigration0004],
  [5, "ProjectionThreadMessageSource", ForkMigration0005],
  [6, "ProjectionThreadNativeAgents", ForkMigration0006],
  [7, "ResetProjectionThreadNativeAgents", ForkMigration0007],
  [8, "BackfillProjectionThreadNativeAgents", ForkMigration0008],
  [9, "ForkImportDiagnostics", ForkMigration0009],
  [10, "AttachmentReferenceIndex", ForkMigration0010],
  [11, "TaskDeliveryIndex", ForkMigration0011],
  [12, "ProjectionProjectsWorkspaceFile", ForkMigration0012],
  [13, "FlowRuns", ForkMigration0013],
  [14, "ScheduledTaskFlow", ForkMigration0014],
  // Preview databases may have built the original index without the JSON guard.
  [15, "GuardDeferredSlashCommandIndex", DeferredSlashCommandIndex],
  [16, "GuardTaskDeliveryIndex", GuardTaskDeliveryIndex],
  [17, "ProjectTodos", ForkMigration0017],
] as const;

export const latestForkMigrationId = Math.max(0, ...forkMigrationEntries.map(([id]) => id));

const makeForkMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      forkMigrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

const run = Migrator.make({});

export interface RunForkMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

// Remove only legacy fork ledger rows matching both ID and name, preserving reused upstream IDs and the table.
// Bring copied V1 history to migration 54 and sanitize projects before migration 55 publishes its baseline.
export const reconcileBaseMigrationLedger = Effect.fn("reconcileBaseMigrationLedger")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
      SELECT 1
      FROM sqlite_master
      WHERE type = 'table' AND name = 'effect_sql_migrations'
    `;
  if (ledger.length === 0) {
    return;
  }

  yield* sql.withTransaction(
    Effect.gen(function* () {
      const removed = yield* sql<{
        readonly migration_id: number;
        readonly name: string;
      }>`
      DELETE FROM effect_sql_migrations
      WHERE
        (migration_id = 33 AND name IN (
          'AttachmentCleanupQueue',
          'ProjectionThreadSessionRecovery'
        ))
        OR (migration_id = 34 AND name = 'DatabaseCompactionJournal')
      RETURNING migration_id, name
    `;
      if (removed.length > 0) {
        // A later recorded id makes the upstream migrator skip holes. Repair only
        // these known collisions, using upstream's idempotent column migrations.
        const latest = yield* sql<{ readonly id: number }>`
      SELECT COALESCE(MAX(migration_id), 0) AS id FROM effect_sql_migrations
    `;
        for (const { migration_id } of removed) {
          if ((latest[0]?.id ?? 0) < migration_id) continue;
          yield* migration_id === 33 ? Settled : Snoozed;
          const name =
            migration_id === 33 ? "ProjectionThreadsSettled" : "ProjectionThreadsSnoozed";
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${migration_id}, ${name})`;
        }
        yield* Effect.log("Removed legacy fork migrations from the base ledger").pipe(
          Effect.annotateLogs({
            migrations: removed.map(({ migration_id, name }) => `${migration_id}_${name}`),
          }),
        );
      }
    }),
  );
  yield* prepareForkLegacyProjects();
});

const assertLedger = Effect.fn("assertForkMigrationLedger")(function* (
  table: string,
  expected: ReadonlyArray<readonly [number, string]>,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${table}`;
  if (tables.length === 0) return;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM ${sql(table)} ORDER BY migration_id
  `;
  const latest = rows.at(-1)?.migration_id ?? 0;
  const recorded = new Map(rows.map((row) => [row.migration_id, row.name]));
  const mismatch = expected.find(([id, name]) => id <= latest && recorded.get(id) !== name);
  if (mismatch !== undefined || latest > (expected.at(-1)?.[0] ?? 0)) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `Cannot import fork data: ${table} has an unknown or incomplete migration history${mismatch ? ` at ${mismatch[0]}_${mismatch[1]}` : ""}.`,
    });
  }
});

/**
 * Run pending fork migrations against the separate fork ledger.
 * Must run after base migrations so fork DDL can build on the base schema.
 */
export const runForkMigrations = Effect.fn("runForkMigrations")(function* ({
  toMigrationInclusive,
}: RunForkMigrationsOptions = {}) {
  yield* assertLedger(
    FORK_MIGRATIONS_TABLE,
    forkMigrationEntries.map(([id, name]) => [id, name] as const),
  );
  yield* Effect.log(
    toMigrationInclusive === undefined
      ? "Running all fork migrations..."
      : `Running fork migrations 1 through ${toMigrationInclusive}...`,
  );
  const executedMigrations = yield* run({
    loader: makeForkMigrationLoader(toMigrationInclusive),
    table: FORK_MIGRATIONS_TABLE,
  });
  yield* Effect.log("Fork migrations ran successfully").pipe(
    Effect.annotateLogs({ migrations: executedMigrations.map(([id, name]) => `${id}_${name}`) }),
  );
  return executedMigrations;
});
