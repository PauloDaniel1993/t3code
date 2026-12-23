// oxlint-disable effecttsgo/node-builtin-import -- Offline validation streams rows through node:sqlite.
import * as NodeCrypto from "node:crypto";
import type * as NodeSqlite from "node:sqlite";
import * as Schema from "effect/Schema";
import {
  indexedMessageConditionSql,
  indexedMessageTextSql,
} from "../orchestration-v2/messageSearchIndex.ts";
import { BUILD_MIGRATION_HEAD, checkMigrationHistory } from "./Migrations.ts";

const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
const Table = Schema.Struct({ name: Schema.String, type: Schema.String });
const Column = Schema.Struct({ name: Schema.String, pk: Schema.Number });
const decodeTables = Schema.decodeUnknownSync(Schema.Array(Table));
const decodeColumns = Schema.decodeUnknownSync(Schema.Array(Column));
const messageSearchTable = "orchestration_v2_message_search";
const messageCjkSearchTable = "orchestration_v2_message_cjk_search";
const decodeMigrations = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ id: Schema.Number, name: Schema.String })),
);

function derivedSearchTables(database: NodeSqlite.DatabaseSync): Set<string> {
  const definition = database.prepare(
    "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?",
  );
  const virtualTables: string[] = [messageSearchTable, messageCjkSearchTable].filter((table) => {
    const sql = definition.get(table)?.sql;
    return typeof sql === "string" && /\bUSING\s+fts5\s*\(/i.test(sql);
  });
  const shadows = new Set(
    virtualTables.flatMap((table) =>
      ["data", "idx", "content", "docsize", "config"].map((suffix) => `${table}_${suffix}`),
    ),
  );
  return new Set(
    decodeTables(database.prepare("PRAGMA main.table_list").all())
      .filter(
        (table) =>
          (table.type === "virtual" && virtualTables.includes(table.name)) ||
          (table.type === "shadow" && shadows.has(table.name)),
      )
      .map((table) => table.name),
  );
}

export function rebuildDatabaseMessageSearch(database: NodeSqlite.DatabaseSync): void {
  const indexes = derivedSearchTables(database);
  const hasTextIndex = indexes.has(messageSearchTable);
  const hasCjkIndex = indexes.has(messageCjkSearchTable);
  if (!hasTextIndex && !hasCjkIndex) return;
  const storedText = indexedMessageTextSql("messages.payload_json");
  const hasReadableText =
    database
      .prepare(
        "SELECT 1 FROM pragma_table_info('orchestration_v2_projection_messages') WHERE name = 'search_text'",
      )
      .get() !== undefined;
  const indexedText = hasReadableText
    ? `COALESCE(replace(replace(messages.search_text, '’', ''''), '‘', ''''), ${storedText})`
    : storedText;
  const condition = indexedMessageConditionSql();

  database.exec("BEGIN");
  try {
    if (hasTextIndex) {
      database.exec(`
        INSERT INTO ${messageSearchTable} (${messageSearchTable}) VALUES ('delete-all');
        INSERT INTO ${messageSearchTable} (rowid, text)
        SELECT messages.rowid, ${indexedText}
        FROM orchestration_v2_projection_messages AS messages
        WHERE ${condition} AND ${storedText} IS NOT NULL;
      `);
    }
    if (hasCjkIndex) {
      database.exec(`
        INSERT INTO ${messageCjkSearchTable} (${messageCjkSearchTable}) VALUES ('delete-all');
        INSERT INTO ${messageCjkSearchTable} (rowid, text)
        SELECT messages.rowid, messages.cjk_bigrams
        FROM orchestration_v2_projection_messages AS messages
        WHERE ${condition} AND messages.cjk_bigrams IS NOT NULL;
      `);
    }
    database.exec("COMMIT");
  } catch (cause) {
    database.exec("ROLLBACK");
    throw cause;
  }
}

function hashValue(hash: NodeCrypto.Hash, value: NodeSqlite.SQLOutputValue): void {
  if (value === null) {
    hash.update("null;");
  } else if (value instanceof Uint8Array) {
    hash.update(`blob:${value.byteLength}:`).update(value);
  } else {
    const text = String(value);
    hash.update(`${typeof value}:${Buffer.byteLength(text)}:`).update(text);
  }
}

function hashRows(database: NodeSqlite.DatabaseSync, query: string): string {
  const hash = NodeCrypto.createHash("sha256");
  const statement = database.prepare(query);
  statement.setReadBigInts(true);
  for (const row of statement.iterate()) {
    hash.update("row:");
    for (const [key, value] of Object.entries(row)) {
      hashValue(hash, key);
      hashValue(hash, value);
    }
  }
  return hash.digest("hex");
}

export function checkDatabaseIntegrity(database: NodeSqlite.DatabaseSync): void {
  const result = database.prepare("PRAGMA integrity_check").all();
  if (result.length !== 1 || result[0]?.integrity_check !== "ok") {
    throw new Error("Database failed integrity_check.");
  }
  if (database.prepare("PRAGMA foreign_key_check").get() !== undefined) {
    throw new Error("Database failed foreign_key_check.");
  }
}

/** Validate the V2 boundary without migrating, importing, or deleting any history. */
export function requireV2Database(database: NodeSqlite.DatabaseSync): void {
  const migration = database
    .prepare("SELECT name FROM effect_sql_migrations WHERE migration_id = 55")
    .get();
  if (migration?.name !== "OrchestrationV2") {
    throw new Error("Maintenance requires an already migrated orchestration v2 database.");
  }
  const history = decodeMigrations(
    database
      .prepare("SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id")
      .all(),
  );
  const checked = checkMigrationHistory(history);
  if (checked.reason !== undefined || checked.preview || checked.latest < 56) {
    throw new Error(
      checked.reason ??
        `Maintenance requires a supported V2 schema version (migrations 56–${BUILD_MIGRATION_HEAD}).`,
    );
  }
  for (const name of [
    "orchestration_events",
    "orchestration_command_receipts",
    "orchestration_v2_projection_threads",
    "orchestration_v2_projection_metadata",
    "orchestration_v2_effect_outbox",
    "orchestration_v2_legacy_imports",
    "scheduled_tasks",
  ]) {
    if (
      !database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name)
    ) {
      throw new Error(`Required V2 table is missing: ${name}.`);
    }
  }
  const derived = derivedSearchTables(database);
  for (const table of decodeTables(database.prepare("PRAGMA main.table_list").all())) {
    if (table.type !== "table" && table.type !== "view" && !derived.has(table.name)) {
      throw new Error(`Maintenance cannot validate ${table.type} table ${table.name}.`);
    }
  }
}

/**
 * Hash the schema and every stored column of every table, including future fork
 * tables, both ledgers, V1 import sources, outbox and SQLite's sequence counters.
 * Rows stream in key order; nullable/no-key tables use a complete binary ordering.
 * Hidden rowids are deliberately excluded: VACUUM may renumber those identifiers.
 */
export function fingerprintDatabase(database: NodeSqlite.DatabaseSync): string {
  // FTS is rebuilt from the fingerprinted messages; its rowids change with VACUUM.
  const derived = derivedSearchTables(database);
  const tables = decodeTables(database.prepare("PRAGMA main.table_list").all())
    .filter(({ name }) => name !== "sqlite_schema" && !derived.has(name))
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const hash = NodeCrypto.createHash("sha256");
  hash.update(
    hashRows(database, "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name"),
  );
  for (const pragma of ["user_version", "application_id", "encoding", "page_size", "auto_vacuum"]) {
    hash.update(hashRows(database, `PRAGMA ${pragma}`));
  }
  for (const table of tables) {
    if (table.type === "view") continue;
    if (table.type !== "table") {
      throw new Error(`Maintenance cannot validate ${table.type} table ${table.name}.`);
    }
    const columns = decodeColumns(
      database.prepare(`PRAGMA table_xinfo(${identifier(table.name)})`).all(),
    );
    const keys = columns.filter((column) => column.pk > 0).toSorted((a, b) => a.pk - b.pk);
    const hasNullKey =
      keys.length === 0 ||
      database
        .prepare(
          `SELECT 1 FROM ${identifier(table.name)} WHERE ${keys.map((key) => `${identifier(key.name)} IS NULL`).join(" OR ")} LIMIT 1`,
        )
        .get() !== undefined;
    const order = hasNullKey
      ? columns.flatMap(({ name }) => [
          `typeof(${identifier(name)})`,
          `${identifier(name)} COLLATE BINARY`,
        ])
      : keys.map(({ name }) => `${identifier(name)} COLLATE BINARY`);
    hashValue(hash, table.name);
    hash.update(
      hashRows(database, `SELECT * FROM ${identifier(table.name)} ORDER BY ${order.join(", ")}`),
    );
  }
  return hash.digest("hex");
}
