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

/** Every change sends the whole list, so both ends of it stay bounded. */
const MAX_OPEN_TODOS = 500;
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
    /** An agent passes its project, which keeps it out of every other project's list. */
    readonly update: (input: TodoUpdateInput, within?: ProjectId) => Effect.Effect<Todo, TodoError>;
    readonly delete: (
      id: TodoId,
      within?: ProjectId,
    ) => Effect.Effect<{ readonly id: TodoId }, TodoError>;
    /** Marks an item of the caller's project as done, unless another thread is working on it. */
    readonly complete: (id: TodoId, caller: TodoCaller) => Effect.Effect<Todo, TodoError>;
    /**
     * Moves the items a message carries to Doing, if they belong to the thread's project and no
     * other thread is doing them. A message moves an item once, so publishing it again never
     * undoes a later status change.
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
     * discarded before it ran, or those it no longer carries after an edit.
     */
    readonly releaseMessage: (
      messageId: MessageId,
      at: DateTime.Utc,
      stillCarried?: ReadonlyArray<TodoId>,
    ) => Effect.Effect<void, TodoError>;
    /** Returns a deleted thread's unfinished items to To do. */
    readonly releaseThread: (threadId: ThreadId) => Effect.Effect<void, TodoError>;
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

  const inProject = (within: ProjectId | undefined) =>
    within === undefined ? sql`1 = 1` : sql`project_id = ${within}`;
  const unknownTo = (id: TodoId) =>
    `This project has no to-do with id ${id}. Call list_todos for its current list.`;

  const update: ProjectTodos["Service"]["update"] = Effect.fn("ProjectTodos.update")(function* (
    { id, text, status },
    within,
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
          WHERE todo_id = ${id} AND ${inProject(within)}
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
        (row) => (within === undefined || row.projectId === within ? tooManyOpen : unknownTo(id)),
        within === undefined ? undefined : unknownTo(id),
      ))
    );
  });

  const remove: ProjectTodos["Service"]["delete"] = Effect.fn("ProjectTodos.delete")(
    function* (id, within) {
      const deleted = yield* write(
        "Could not delete the task.",
        sql`
          DELETE FROM project_todos WHERE todo_id = ${id} AND ${inProject(within)}
          RETURNING ${columns}
        `,
        id,
      );
      yield* one(deleted, id, within === undefined ? undefined : unknownTo(id));
      return { id };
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
          WHERE todo_id = ${id} AND project_id = ${caller.projectId}
            AND (status <> 'doing' OR thread_id = ${caller.threadId})
          RETURNING ${columns}
        `,
        id,
      );
      const unknown = unknownTo(id);
      return (
        completed[0] ??
        (yield* refused(
          id,
          (row) =>
            row.projectId === caller.projectId
              ? "Another thread is working on this to-do, so it is not yours to complete. Leave it, and tell the user if its work is done."
              : unknown,
          unknown,
        ))
      );
    },
  );

  const linkFromMessage: ProjectTodos["Service"]["linkFromMessage"] = Effect.fn(
    "ProjectTodos.linkFromMessage",
  )(function* ({ threadId, projectId, messageId, todoIds, at: sentAt }) {
    if (todoIds.length === 0) return;
    const at = DateTime.formatIso(sentAt);
    yield* write(
      "Could not link the task to its thread.",
      sql`
        UPDATE project_todos SET
          status = 'doing', thread_id = ${threadId}, message_id = ${messageId}, status_at = ${at}
        WHERE ${sql.in("todo_id", todoIds)} AND project_id = ${projectId}
          AND message_id IS NOT ${messageId} AND status_at <= ${at}
          AND (status <> 'doing' OR thread_id IS ${threadId})
          AND (status <> 'done' OR ${openCount(projectId)} < ${MAX_OPEN_TODOS})
        RETURNING ${columns}
      `,
    );
  });

  const releaseMessage: ProjectTodos["Service"]["releaseMessage"] = Effect.fn(
    "ProjectTodos.releaseMessage",
  )(function* (messageId, at, stillCarried = []) {
    const dropped =
      stillCarried.length === 0 ? sql`1 = 1` : sql`NOT ${sql.in("todo_id", stillCarried)}`;
    yield* write(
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
  )(function* (threadId) {
    const now = yield* nowIso;
    yield* write(
      "Could not release the thread's tasks.",
      sql`
        UPDATE project_todos SET
          thread_id = NULL,
          message_id = NULL,
          status_at = CASE WHEN status = 'doing' THEN ${now} ELSE status_at END,
          status = CASE WHEN status = 'doing' THEN 'todo' ELSE status END
        WHERE thread_id = ${threadId}
        RETURNING ${columns}
      `,
    );
  });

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
    deleteProject,
  });
});

export const layer = Layer.effect(ProjectTodos, make);
