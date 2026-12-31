import {
  type MessageId,
  type ProjectId,
  type ThreadId,
  TodoId,
} from "@t3tools/contracts/baseSchemas";
import {
  Todo,
  type TodoAddInput,
  TodoError,
  type TodoListInput,
  type TodoListResult,
  type TodoUpdateInput,
} from "@t3tools/contracts/todo";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

/**
 * Every change sends the whole list, so both ends of it stay bounded: with the text limit, the
 * open tasks of a full list come to about 400 KB.
 */
const MAX_OPEN_TODOS = 200;
const COMPLETED_SHOWN = 100;

/** The thread an agent calls from, which limits it to that project's list. */
export interface TodoCaller {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
}

export class ProjectTodos extends Context.Service<
  ProjectTodos,
  {
    readonly list: (input: TodoListInput) => Effect.Effect<TodoListResult, TodoError>;
    readonly subscribeList: (input: TodoListInput) => Stream.Stream<TodoListResult, TodoError>;
    readonly add: (input: TodoAddInput) => Effect.Effect<Todo, TodoError>;
    /**
     * An agent passes itself as the caller, which keeps it out of every other project's list and
     * away from an item another thread is doing.
     */
    readonly update: (
      input: TodoUpdateInput,
      caller?: TodoCaller,
    ) => Effect.Effect<Todo, TodoError>;
    readonly delete: (
      id: TodoId,
      caller?: TodoCaller,
    ) => Effect.Effect<{ readonly id: TodoId }, TodoError>;
    /** Marks an item of the caller's project as done, unless another thread is working on it. */
    readonly complete: (id: TodoId, caller: TodoCaller) => Effect.Effect<Todo, TodoError>;
    /**
     * Moves the items a message carries to Doing, if they belong to the thread's project. An item
     * that is already being done stays with the message that started it. A message moves an item
     * once, so publishing it again never undoes a later status change.
     */
    readonly linkFromMessage: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly messageId: MessageId;
      readonly todoIds: ReadonlyArray<TodoId>;
      readonly at: DateTime.Utc;
    }) => Effect.Effect<void, TodoError>;
    /**
     * Returns to To do the unfinished items a message put in Doing: all of them when it was
     * discarded before it ran, or those it no longer carries after an edit. Answers with the
     * items it returned.
     */
    readonly releaseMessage: (
      messageId: MessageId,
      at: DateTime.Utc,
      stillCarried?: ReadonlyArray<TodoId>,
    ) => Effect.Effect<ReadonlyArray<Todo>, TodoError>;
    /**
     * Returns to To do the items a thread is doing: all of them when it was deleted or archived,
     * or those of other projects when it moved to `stays`.
     */
    readonly releaseThread: (
      threadId: ThreadId,
      stays?: ProjectId,
    ) => Effect.Effect<void, TodoError>;
    /** The threads that have an item in Doing. */
    readonly heldThreads: Effect.Effect<ReadonlyArray<ThreadId>, TodoError>;
    readonly deleteProject: (projectId: ProjectId) => Effect.Effect<void, TodoError>;
  }
>()("t3/todos/ProjectTodos") {}

const Row = Schema.Struct({
  id: TodoId,
  projectId: Todo.fields.projectId,
  text: Schema.String,
  status: Todo.fields.status,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  statusAt: Schema.String,
});
const isTodoError = Schema.is(TodoError);
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));

const toTodo = (row: typeof Row.Type): Todo => ({
  id: row.id,
  projectId: row.projectId,
  text: row.text,
  status: row.status,
  ...(row.threadId === null ? {} : { threadId: row.threadId as ThreadId }),
  createdAt: row.createdAt,
  ...(row.status === "done" ? { completedAt: row.statusAt } : {}),
});

/**
 * Whether a project has any task. Project removal asks this, and it also runs from the CLI
 * without a server, so it needs the database and nothing else.
 */
export const hasAny = Effect.fn("ProjectTodos.hasAny")(function* (projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT 1 FROM project_todos WHERE project_id = ${projectId} LIMIT 1`;
  return rows.length > 0;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.unbounded<ProjectId>();
  const columns = sql`todo_id AS "id", project_id AS "projectId", text, status,
    thread_id AS "threadId", created_at AS "createdAt", status_at AS "statusAt"`;

  const list = Effect.fn("ProjectTodos.list")(function* (input: TodoListInput) {
    const { projectId } = input;
    const completedShown = input.completedLimit ?? COMPLETED_SHOWN;
    return yield* Effect.gen(function* () {
      const open = yield* sql`
        SELECT ${columns} FROM project_todos
        WHERE project_id = ${projectId} AND status IN ('todo', 'doing')
        ORDER BY created_at DESC, rowid DESC
      `.pipe(Effect.flatMap(decodeRows));
      const completed = yield* sql`
        SELECT ${columns} FROM project_todos
        WHERE project_id = ${projectId} AND status = 'done'
        ORDER BY status_at DESC, rowid DESC LIMIT ${completedShown}
      `.pipe(Effect.flatMap(decodeRows));
      const counted = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS "count" FROM project_todos
        WHERE project_id = ${projectId} AND status = 'done'
      `;
      return {
        todos: [...open, ...completed].map(toTodo),
        completedCount: counted[0]?.count ?? 0,
      };
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
    );
  });

  const subscribeList: ProjectTodos["Service"]["subscribeList"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(list(input)),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((changed) => changed === input.projectId),
            Stream.mapEffect(() => list(input)),
          ),
        );
      }),
    );

  /** Runs a write that returns the changed rows, then tells those projects' subscribers. */
  const write = <E, R>(
    message: string,
    statement: Effect.Effect<ReadonlyArray<unknown>, E, R>,
    todoId?: TodoId,
  ) =>
    statement.pipe(
      Effect.flatMap(decodeRows),
      Effect.mapError((cause) =>
        isTodoError(cause) ? cause : new TodoError({ message, todoId, cause }),
      ),
      Effect.tap((rows) => PubSub.publishAll(changes, new Set(rows.map((row) => row.projectId)))),
      // A cancelled request must not commit without telling subscribers.
      Effect.uninterruptible,
      Effect.map((rows) => rows.map(toTodo)),
    );

  const one = (todos: ReadonlyArray<Todo>, id: TodoId, message = "This task no longer exists.") =>
    todos[0] === undefined
      ? Effect.fail(new TodoError({ message, todoId: id }))
      : Effect.succeed(todos[0]);

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const openCount = (projectId: ProjectId | Statement.Fragment) => sql`
    (SELECT COUNT(*) FROM project_todos AS open
      WHERE open.project_id = ${projectId} AND open.status IN ('todo', 'doing'))`;
  const tooManyOpen = `This project already has ${MAX_OPEN_TODOS} open tasks. Finish or delete one first.`;

  /** Why a write that names one item changed nothing: it is gone, or the write was refused. */
  const refused = Effect.fn("ProjectTodos.refused")(function* (
    id: TodoId,
    explain: (row: typeof Row.Type) => string,
    missing = "This task no longer exists.",
  ) {
    const rows = yield* sql`SELECT ${columns} FROM project_todos WHERE todo_id = ${id}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.orElseSucceed((): ReadonlyArray<typeof Row.Type> => []),
    );
    return yield* new TodoError({
      message: rows[0] === undefined ? missing : explain(rows[0]),
      todoId: id,
    });
  });

  const add: ProjectTodos["Service"]["add"] = Effect.fn("ProjectTodos.add")(function* (input) {
    const id = TodoId.make(`todo:${yield* random.uuidV4().pipe(Effect.orDie)}`);
    const now = yield* nowIso;
    const added = yield* write(
      "Could not add the task.",
      sql`
        INSERT INTO project_todos (todo_id, project_id, text, status, created_at, status_at)
        SELECT ${id}, ${input.projectId}, ${input.text}, 'todo', ${now}, ${now}
        WHERE ${openCount(input.projectId)} < ${MAX_OPEN_TODOS}
        RETURNING ${columns}
      `,
    );
    return yield* one(added, id, tooManyOpen);
  });

  /** What an agent may change: its project's items, except one another thread is doing. */
  const allowed = (caller: TodoCaller | undefined) =>
    caller === undefined
      ? sql`1 = 1`
      : sql`project_id = ${caller.projectId}
          AND (status <> 'doing' OR thread_id = ${caller.threadId})`;
  const unknownTo = (id: TodoId) =>
    `This project has no to-do with id ${id}. Call list_todos for its current list.`;
  const heldElsewhere =
    "Another thread is working on this to-do, so it is not yours to change or complete. Leave it, and tell the user if its work is done.";
  /** Why an agent's write was refused, for a row that exists. */
  const refusal =
    (id: TodoId, caller: TodoCaller, otherwise = heldElsewhere) =>
    (row: typeof Row.Type) =>
      row.projectId !== caller.projectId
        ? unknownTo(id)
        : row.status === "doing" && row.threadId !== caller.threadId
          ? heldElsewhere
          : otherwise;

  const update: ProjectTodos["Service"]["update"] = Effect.fn("ProjectTodos.update")(function* (
    { id, text, status },
    caller,
  ) {
    const now = yield* nowIso;
    // Reopening counts against the same limit as adding.
    const updated = yield* write(
      "Could not save the task.",
      sql`
          UPDATE project_todos SET
            text = COALESCE(${text ?? null}, text),
            thread_id = CASE WHEN ${status ?? null} = 'todo' THEN NULL ELSE thread_id END,
            message_id = CASE WHEN ${status ?? null} = 'todo' THEN NULL ELSE message_id END,
            status_at = CASE WHEN ${status ?? null} IS NULL OR ${status ?? null} = status
              THEN status_at ELSE ${now} END,
            status = COALESCE(${status ?? null}, status)
          WHERE todo_id = ${id} AND ${allowed(caller)}
            AND (status <> 'done' OR COALESCE(${status ?? null}, 'done') = 'done'
              OR ${openCount(sql`project_todos.project_id`)} < ${MAX_OPEN_TODOS})
          RETURNING ${columns}
        `,
      id,
    );
    return (
      updated[0] ??
      (yield* refused(
        id,
        caller === undefined ? () => tooManyOpen : refusal(id, caller, tooManyOpen),
        caller === undefined ? undefined : unknownTo(id),
      ))
    );
  });

  const remove: ProjectTodos["Service"]["delete"] = Effect.fn("ProjectTodos.delete")(
    function* (id, caller) {
      const deleted = yield* write(
        "Could not delete the task.",
        sql`
          DELETE FROM project_todos WHERE todo_id = ${id} AND ${allowed(caller)}
          RETURNING ${columns}
        `,
        id,
      );
      if (deleted.length > 0) return { id };
      if (caller === undefined) return yield* one(deleted, id).pipe(Effect.as({ id }));
      return yield* refused(id, refusal(id, caller), unknownTo(id));
    },
  );

  const complete: ProjectTodos["Service"]["complete"] = Effect.fn("ProjectTodos.complete")(
    function* (id, caller) {
      const now = yield* nowIso;
      const completed = yield* write(
        "Could not complete the task.",
        sql`
          UPDATE project_todos SET
            thread_id = COALESCE(thread_id, ${caller.threadId}),
            status_at = CASE WHEN status = 'done' THEN status_at ELSE ${now} END,
            status = 'done'
          WHERE todo_id = ${id} AND ${allowed(caller)}
          RETURNING ${columns}
        `,
        id,
      );
      return completed[0] ?? (yield* refused(id, refusal(id, caller), unknownTo(id)));
    },
  );

  const linkFromMessage: ProjectTodos["Service"]["linkFromMessage"] = Effect.fn(
    "ProjectTodos.linkFromMessage",
  )(function* ({ threadId, projectId, messageId, todoIds, at: sentAt }) {
    if (todoIds.length === 0) return;
    const at = DateTime.formatIso(sentAt);
    yield* write(
      "Could not link the task to its thread.",
      // One statement per item, so each reopened one counts against the limit for the next.
      Effect.forEach(
        todoIds,
        (todoId) => sql`
          UPDATE project_todos SET
            status = 'doing', thread_id = ${threadId}, message_id = ${messageId}, status_at = ${at}
          WHERE todo_id = ${todoId} AND project_id = ${projectId}
            AND message_id IS NOT ${messageId} AND status_at <= ${at} AND status <> 'doing'
            AND (status <> 'done' OR ${openCount(projectId)} < ${MAX_OPEN_TODOS})
          RETURNING ${columns}
        `,
      ).pipe(
        Effect.map((rows) => rows.flat()),
        sql.withTransaction,
      ),
    );
  });

  const releaseMessage: ProjectTodos["Service"]["releaseMessage"] = Effect.fn(
    "ProjectTodos.releaseMessage",
  )(function* (messageId, at, stillCarried = []) {
    const dropped =
      stillCarried.length === 0 ? sql`1 = 1` : sql`NOT ${sql.in("todo_id", stillCarried)}`;
    return yield* write(
      "Could not release the message's tasks.",
      sql`
        UPDATE project_todos SET
          status = 'todo', thread_id = NULL, message_id = NULL,
          status_at = ${DateTime.formatIso(at)}
        WHERE message_id = ${messageId} AND status = 'doing' AND ${dropped}
        RETURNING ${columns}
      `,
    );
  });

  const releaseThread: ProjectTodos["Service"]["releaseThread"] = Effect.fn(
    "ProjectTodos.releaseThread",
  )(function* (threadId, stays) {
    const now = yield* nowIso;
    yield* write(
      "Could not release the thread's tasks.",
      sql`
        UPDATE project_todos SET
          status = 'todo', thread_id = NULL, message_id = NULL, status_at = ${now}
        WHERE thread_id = ${threadId} AND status = 'doing' AND project_id IS NOT ${stays ?? null}
        RETURNING ${columns}
      `,
    );
  });

  const heldThreads: ProjectTodos["Service"]["heldThreads"] = sql<{ threadId: ThreadId }>`
    SELECT DISTINCT thread_id AS "threadId" FROM project_todos
    WHERE status = 'doing' AND thread_id IS NOT NULL
  `.pipe(
    Effect.map((rows) => rows.map((row) => row.threadId)),
    Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
  );

  const deleteProject: ProjectTodos["Service"]["deleteProject"] = Effect.fn(
    "ProjectTodos.deleteProject",
  )(function* (projectId) {
    yield* write(
      "Could not delete the project's tasks.",
      sql`DELETE FROM project_todos WHERE project_id = ${projectId} RETURNING ${columns}`,
    );
  });

  return ProjectTodos.of({
    list,
    subscribeList,
    add,
    update,
    delete: remove,
    complete,
    linkFromMessage,
    releaseMessage,
    releaseThread,
    heldThreads,
    deleteProject,
  });
});

export const layer = Layer.effect(ProjectTodos, make);
