import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // status_at is when the status last changed, and threads the ones that have the item (JSON).
  yield* sql`CREATE TABLE IF NOT EXISTS project_todos (
    todo_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, text TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('todo', 'doing', 'done')),
    threads TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, status_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_project ON project_todos(project_id, status, status_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_held ON project_todos(project_id) WHERE status <> 'done' AND threads <> '[]'`;
  // For a machine whose lists are on another one: which, and what that one is still to be told.
  yield* sql`CREATE TABLE IF NOT EXISTS todo_home (
    environment_id TEXT PRIMARY KEY, label TEXT NOT NULL, session_id TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS todo_outbox (id TEXT PRIMARY KEY, request TEXT NOT NULL)`;
});
