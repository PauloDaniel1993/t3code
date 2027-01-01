import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // status_at is when the status last changed. thread_id is the thread that has the item or
  // finished it, run_id the turn that took or completed it, which a rewind undoes, shared the send to
  // several models it came with, others the rest of those models' threads and turns while they do it
  // (JSON), and left_out the messages whose agents were told to skip it and the turns that lost it.
  yield* sql`CREATE TABLE IF NOT EXISTS project_todos (
    todo_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, text TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('todo', 'doing', 'done')), thread_id TEXT, run_id TEXT,
    shared TEXT, others TEXT, left_out TEXT, created_at TEXT NOT NULL, status_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_project ON project_todos(project_id, status, status_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_thread ON project_todos(thread_id) WHERE thread_id IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_others ON project_todos(project_id) WHERE others IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS project_todos_run ON project_todos(run_id) WHERE run_id IS NOT NULL`;
});
