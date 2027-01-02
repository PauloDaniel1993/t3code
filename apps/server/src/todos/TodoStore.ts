import {
  type EnvironmentId,
  MessageId,
  type ProjectId,
  TodoId,
} from "@t3tools/contracts/baseSchemas";
import {
  Todo,
  TODO_OPEN_MAX,
  TodoError,
  type TodoListInput,
  type TodoListResult,
  type TodoRequest,
  todoRevision,
  TodoThread,
} from "@t3tools/contracts/todo";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

const COMPLETED_SHOWN = 100;

/** A thread that has an item, the message it got it with, and whether it has stopped for now. */
const Holder = Schema.Struct({
  ...TodoThread.fields,
  messageId: Schema.optional(MessageId),
  over: Schema.optional(Schema.Boolean),
});
type Holder = typeof Holder.Type;
const Holders = Schema.fromJsonString(Schema.Array(Holder));
const encodeHolders = Schema.encodeEffect(Holders);
const Row = Schema.Struct({
  id: TodoId,
  projectId: Todo.fields.projectId,
  text: Schema.String,
  status: Todo.fields.status,
  threads: Holders,
  titles: Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
  createdAt: Schema.String,
  statusAt: Schema.String,
});
type Row = typeof Row.Type;
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const isTodoError = Schema.is(TodoError);

/** An item with these threads: in Doing while one of them is at it, or else in To do. */
const withThreads = (row: Row, threads: ReadonlyArray<Holder>, at: string): Row => {
  const status = threads.some(({ over }) => !over) ? "doing" : "todo";
  return { ...row, threads, status, statusAt: status === row.status ? row.statusAt : at };
};
const without = (row: Row, threadId: string) =>
  row.threads.filter((thread) => thread.threadId !== threadId);

type Refusal = Pick<TodoError, "message" | "reason">;
const REWORDED: Refusal = {
  message: "This task was reworded in the meantime.",
  reason: "reworded",
};
const FULL: Refusal = {
  message: `This project already has ${TODO_OPEN_MAX} open tasks. Finish or delete one first.`,
  reason: "full",
};
const NO_PROJECT: Refusal = { message: "This project no longer exists.", reason: "no-project" };
const MISSING: Refusal = { message: "This task no longer exists.", reason: "missing" };
const HELD: Refusal = {
  message:
    "Another thread is working on this task. Leave it, and tell the user if its work is done.",
};
/** What an agent hears when the revision it changes a task with is not the task's. */
const unconfirmed = (text: string): Refusal => ({
  message: `This task does not read as that revision says: the user may have changed it since you got it. Its revision is now ${todoRevision(text)}, and it reads:\n${text}\nIf you were to finish it, check that all of it is done before you call this again.`,
});

/**
 * Project removal asks whether a project has any task, then deletes them. It also runs from the
 * CLI without a server, so both need the database and nothing else.
 */
export const hasAny = Effect.fn("TodoStore.hasAny")(function* (projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT 1 FROM project_todos WHERE project_id = ${projectId} LIMIT 1`;
  return rows.length > 0;
});

export const removeProject = Effect.fn("TodoStore.removeProject")(function* (projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM project_todos WHERE project_id = ${projectId}`;
});

/** The lists that are on this machine. `changed` hears of each one that a request changed. */
export const make = Effect.fn("TodoStore.make")(function* (
  environmentId: EnvironmentId,
  changed: (projectId: ProjectId) => Effect.Effect<unknown>,
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const columns = sql`todo_id AS id, project_id AS "projectId", text, status, threads,
    created_at AS "createdAt", status_at AS "statusAt",
    (SELECT json_group_object(thread_id, title) FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL AND thread_id IN (
        SELECT value ->> 'threadId' FROM json_each(project_todos.threads))) AS titles`;

  const toTodo = ({ threads, titles, statusAt, ...row }: Row): Todo => ({
    ...row,
    threads: threads.flatMap(({ messageId: _, over, ...thread }) => {
      if (over && row.status === "doing") return [];
      if (thread.environmentId !== environmentId) return [thread];
      const title = titles[thread.threadId];
      return title === undefined ? [] : [{ ...thread, title }];
    }),
    ...(row.status === "done" ? { completedAt: statusAt } : {}),
  });

  const list = Effect.fn("TodoStore.list")(
    function* ({ projectId, completedLimit = COMPLETED_SHOWN, todoIds }: TodoListInput) {
      const open = yield* sql`
        SELECT ${columns} FROM project_todos
        WHERE project_id = ${projectId}
          AND ${todoIds === undefined ? sql`status <> 'done'` : sql`todo_id IN ${sql.in(todoIds)}`}
        ORDER BY status_at DESC, rowid DESC
      `.pipe(Effect.flatMap(decodeRows));
      const completed = yield* sql`
        SELECT ${columns} FROM project_todos
        WHERE project_id = ${projectId} AND status = 'done'
        ORDER BY status_at DESC, rowid DESC LIMIT ${todoIds === undefined ? completedLimit : 0}
      `.pipe(Effect.flatMap(decodeRows));
      const [counts] = yield* sql<{ open: number; completed: number }>`
        SELECT COUNT(*) FILTER (WHERE status <> 'done') AS "open",
          COUNT(*) FILTER (WHERE status = 'done') AS "completed"
        FROM project_todos WHERE project_id = ${projectId}
      `;
      return {
        todos: [...open, ...completed].map(toTodo),
        openCount: counts?.open ?? 0,
        completedCount: counts?.completed ?? 0,
      };
    },
    // One snapshot, so a completion between the reads cannot show a task twice or not at all.
    sql.withTransaction,
    NodeSqliteClient.readOnly,
    Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
  );

  /** Makes a change to the rows that `where` selects, decided and written in one transaction. */
  const change = Effect.fnUntraced(function* <E, R>(
    where: Statement.Fragment,
    next: (rows: ReadonlyArray<Row>) => Effect.Effect<ReadonlyArray<Row>, E, R>,
  ) {
    const rows = yield* sql`SELECT ${columns} FROM project_todos WHERE ${where}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.flatMap(next),
      Effect.tap(
        Effect.forEach(
          Effect.fnUntraced(function* (row) {
            yield* sql`
              UPDATE project_todos SET text = ${row.text}, status = ${row.status},
                status_at = ${row.statusAt}, threads = ${yield* encodeHolders(row.threads)}
              WHERE todo_id = ${row.id}`;
          }),
        ),
      ),
      sql.withTransaction,
    );
    yield* Effect.forEach(new Set(rows.map(({ projectId }) => projectId)), changed);
    return { todos: rows.map(toTodo), openCount: 0, completedCount: 0 };
  });

  const isFull = (projectId: ProjectId) =>
    Effect.map(
      sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM project_todos
        WHERE project_id = ${projectId} AND status <> 'done'`,
      ([row]) => (row?.count ?? 0) >= TODO_OPEN_MAX,
    );

  type Asked<Type extends TodoRequest["type"]> = Extract<TodoRequest, { type: Type }>;

  const add = Effect.fnUntraced(function* ({ projectId, text, id: given }: Asked<"add">) {
    const id = given ?? TodoId.make(`todo:${yield* random.uuidV4()}`);
    const now = DateTime.formatIso(yield* DateTime.now);
    return yield* change(
      sql`todo_id = ${id}`,
      Effect.fnUntraced(function* (rows) {
        // It was asked for twice, as its first answer got lost.
        if (rows.length > 0) return [];
        // A window may still show a project that is being removed in another.
        const project = yield* sql`
          SELECT 1 FROM projection_projects WHERE project_id = ${projectId} AND deleted_at IS NULL`;
        if (project.length === 0) return yield* new TodoError(NO_PROJECT);
        if (yield* isFull(projectId)) return yield* new TodoError(FULL);
        yield* sql`
          INSERT INTO project_todos (todo_id, project_id, text, status, created_at, status_at)
          VALUES (${id}, ${projectId}, ${text}, 'todo', ${now}, ${now})`;
        return yield* sql`SELECT ${columns} FROM project_todos WHERE todo_id = ${id}`.pipe(
          Effect.flatMap(decodeRows),
        );
      }),
    );
  });

  const update = Effect.fnUntraced(function* (input: Asked<"update">) {
    const { id, thread } = input;
    const now = DateTime.formatIso(yield* DateTime.now);
    return yield* change(
      sql`todo_id = ${id}`,
      Effect.fnUntraced(function* ([row]) {
        const refuse = (refusal: Refusal) => new TodoError({ ...refusal, todoId: id });
        if (row === undefined || row.projectId !== (input.projectId ?? row.projectId))
          return yield* refuse(MISSING);
        const done = row.status === "done";
        // Whoever finished it keeps it when an agent finishes it again.
        if (thread !== undefined && done && input.status === "done") return [row];
        if (thread !== undefined && input.status !== undefined && input.status !== "todo") {
          const at = row.threads.filter(({ over }) => !over);
          const held = row.status === "doing" && at.length > 0;
          if (held && at.every(({ threadId }) => threadId !== thread.threadId))
            return yield* refuse(HELD);
        }
        if (input.revision !== undefined && input.revision !== todoRevision(row.text))
          return yield* refuse(unconfirmed(row.text));
        if (input.replaces !== undefined && input.replaces !== row.text)
          return yield* refuse(REWORDED);
        const reworded = { ...row, text: input.text ?? row.text };
        const status = input.status ?? (input.reopen && done ? "todo" : undefined);
        if (status === undefined) return [reworded];
        if (status === "done") {
          const threads = thread === undefined ? row.threads : [thread];
          return [{ ...reworded, status, threads, statusAt: done ? row.statusAt : now }];
        }
        // Reopening counts against the same limit as adding.
        if (done && (yield* isFull(row.projectId))) return yield* refuse(FULL);
        if (thread === undefined) return [withThreads(reworded, [], now)];
        const others = done ? [] : without(row, thread.threadId);
        return [withThreads(reworded, status === "doing" ? [...others, thread] : others, now)];
      }),
    );
  });

  const remove = Effect.fnUntraced(function* ({ id, text }: Asked<"delete">) {
    return yield* change(
      sql`todo_id = ${id}`,
      Effect.fnUntraced(function* ([row]) {
        if (row === undefined) return yield* new TodoError({ ...MISSING, todoId: id });
        if (row.text !== (text ?? row.text))
          return yield* new TodoError({ ...REWORDED, todoId: id });
        yield* sql`DELETE FROM project_todos WHERE todo_id = ${id}`;
        return [row];
      }),
    );
  });

  /** An open item that a thread, or the message it got it with, has. */
  const holds = (key: "threadId" | "messageId", id: string) => sql`(
    status <> 'done' AND threads <> '[]' AND EXISTS (
      SELECT 1 FROM json_each(threads) WHERE value ->> ${key} = ${id}))`;

  const message = ({ thread, messageId, todos, at }: Asked<"message">) =>
    change(
      sql`${holds("messageId", messageId)} OR todo_id IN ${sql.in(todos.map(({ id }) => id))}`,
      (rows) =>
        Effect.succeed(
          rows.flatMap((row) => {
            const sent = todos.find(({ id }) => id === row.id);
            if (sent === undefined) {
              const left = row.threads.filter((holder) => holder.messageId !== messageId);
              return [withThreads(row, left, at)];
            }
            const done = row.status === "done";
            // One that was finished or moved since the message was sent stays there.
            const moved = done
              ? row.statusAt !== sent.completedAt
              : row.threads.length === 0 && row.statusAt > at;
            const others = done ? [] : without(row, thread.threadId);
            return moved ? [] : [withThreads(row, [...others, { ...thread, messageId }], at)];
          }),
        ),
    );

  const thread = ({ threadId, state, at }: Asked<"thread">) =>
    change(holds("threadId", threadId), (rows) =>
      Effect.succeed(
        rows.map((row) =>
          withThreads(
            row,
            state === "gone"
              ? without(row, threadId)
              : row.threads.map((holder) =>
                  holder.threadId === threadId ? { ...holder, over: state === "over" } : holder,
                ),
            at,
          ),
        ),
      ),
    );

  const run = (request: TodoRequest) => {
    switch (request.type) {
      case "list":
        return list(request);
      case "add":
        return add(request);
      case "update":
        return update(request);
      case "delete":
        return remove(request);
      case "message":
        return message(request);
      case "thread":
        return thread(request);
    }
  };
  return (request: TodoRequest): Effect.Effect<TodoListResult, TodoError> =>
    run(request).pipe(
      Effect.mapError((cause) =>
        isTodoError(cause) ? cause : new TodoError({ message: "Could not save the task.", cause }),
      ),
      // A cancelled request must not commit without telling those who show the list.
      Effect.uninterruptible,
    );
});
