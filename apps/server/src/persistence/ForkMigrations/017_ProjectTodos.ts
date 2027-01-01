import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // status_at is when the status last changed. thread_id and run_id are the thread and turn that
  // have the item, done_thread_id and done_run_id those whose agent completed it, and
  // queued_thread_id and queued_run_id those with a waiting message that links it.
  yield* sql`CREATE TABLE IF NOT EXISTS project_todos (
    todo_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, text TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('todo', 'doing', 'done')), thread_id TEXT, run_id TEXT,
    done_thread_id TEXT, done_run_id TEXT, queued_thread_id TEXT, queued_run_id TEXT, created_at TEXT NOT NULL, status_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_project ON project_todos(project_id, status, status_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_thread ON project_todos(thread_id) WHERE thread_id IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_run ON project_todos(run_id) WHERE run_id IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_done_run ON project_todos(done_run_id) WHERE done_run_id IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_queued_thread ON project_todos(queued_thread_id) WHERE queued_thread_id IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_queued_run ON project_todos(queued_run_id) WHERE queued_run_id IS NOT NULL`;
});
