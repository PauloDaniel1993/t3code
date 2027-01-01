import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // status_at orders a status change against the messages that carry the item, message_id is
  // the message that holds it in Doing, and done_run_id is the run whose agent completed it.
  // carried_by has, as JSON, each message that carries the item: its thread, and whether it ever
  // held the item.
  yield* sql`CREATE TABLE IF NOT EXISTS project_todos (
    todo_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, text TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('todo', 'doing', 'done')), thread_id TEXT,
    message_id TEXT, created_at TEXT NOT NULL, status_at TEXT NOT NULL, done_run_id TEXT,
    carried_by TEXT NOT NULL DEFAULT '{}'
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_project ON project_todos(project_id, status, status_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_thread ON project_todos(thread_id) WHERE thread_id IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_message ON project_todos(message_id) WHERE message_id IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_done_run ON project_todos(done_run_id) WHERE done_run_id IS NOT NULL`;
});
