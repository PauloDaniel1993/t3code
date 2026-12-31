import {
  type MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
  TodoId,
} from "@t3tools/contracts/baseSchemas";
import {
  Todo,
  type TodoAddInput,
  TodoError,
  type TodoListInput,
  type TodoListResult,
  todoRevision,
  type TodoUpdateInput,
} from "@t3tools/contracts/todo";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
  /** The run its agent is in: rewinding that run reopens what it completed. */
  readonly runId?: RunId | null;
}

export interface TodoCarrier {
  readonly messageId: MessageId;
  readonly todoIds: ReadonlyArray<TodoId>;
}

export class ProjectTodos extends Context.Service<
  ProjectTodos,
  {
    readonly list: (input: TodoListInput) => Effect.Effect<TodoListResult, TodoError>;
    readonly subscribeList: (input: TodoListInput) => Stream.Stream<TodoListResult, TodoError>;
    /** One item of a project, however long ago it was completed. */
    readonly find: (projectId: ProjectId, id: TodoId) => Effect.Effect<Todo | null, TodoError>;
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
    /**
     * Marks an item of the caller's project as done, unless another thread is working on it. A
     * `revision` other than the item's is refused with the item's current words and revision:
     * the caller worked from words the user has changed since. An item sent to the caller needs one.
     */
    readonly complete: (
      id: TodoId,
      caller: TodoCaller,
      revision?: string,
    ) => Effect.Effect<Todo, TodoError>;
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
     * The unfinished items a message holds in Doing, without those it `stillCarries`. With
     * `undone`, for a turn that was rewound, also the ones an agent finished since: that was in
     * this turn or a later one, and a rewind takes those back too. One ticked by hand stays.
     */
    readonly heldByMessage: (
      messageId: MessageId,
      stillCarries?: ReadonlyArray<TodoId>,
      undone?: boolean,
    ) => Effect.Effect<ReadonlyArray<TodoId>, TodoError>;
    /**
     * Takes `held` items from a message that was discarded or no longer carries them. Each goes
     * to the first of `heirs` that carries it, and otherwise back to To do, in one write.
     */
    readonly releaseMessage: (input: {
      readonly messageId: MessageId;
      readonly held: ReadonlyArray<TodoId>;
      readonly heirs: ReadonlyArray<TodoCarrier>;
      readonly at: DateTime.Utc;
      readonly undone?: boolean;
    }) => Effect.Effect<void, TodoError>;
    /**
     * Reopens what a rewound run's agent completed: back to Doing for an item a message holds,
     * which the rewind then releases if that message is part of it, and otherwise to To do.
     */
    readonly reopenCompletedBy: (runId: RunId, at: DateTime.Utc) => Effect.Effect<void, TodoError>;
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
 * Project removal asks whether a project has any task, then deletes them. It also runs from the
 * CLI without a server, so both need the database and nothing else.
 */
export const hasAny = Effect.fn("ProjectTodos.hasAny")(function* (projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT 1 FROM project_todos WHERE project_id = ${projectId} LIMIT 1`;
  return rows.length > 0;
});

export const removeProject = Effect.fn("ProjectTodos.removeProject")(function* (
  projectId: ProjectId,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM project_todos WHERE project_id = ${projectId}`;
});

/** An add from a client, whose window may still show a project that was removed in another. */
export const inProject = <P, PE, PR, A, E, R>(
  project: Effect.Effect<Option.Option<P>, PE, PR>,
  add: Effect.Effect<A, E, R>,
) =>
  project.pipe(
    Effect.mapError((cause) => new TodoError({ message: "Could not add the task.", cause })),
    Effect.filterOrFail(
      Option.isSome,
      () => new TodoError({ message: "This project no longer exists." }),
    ),
    Effect.andThen(add),
  );

/**
 * What a thread hears when it completes a task it was sent from words the user has `changed`
 * since, or without saying which words it worked from.
 */
const unconfirmed = (id: TodoId, text: string, changed: boolean) =>
  `${
    changed
      ? "The user changed this to-do after it was sent to you. It now reads:"
      : "This to-do was sent to you with a revision, and completing it needs one. It reads:"
  }\n${text}\n${changed ? "Do what it says now." : "Make sure that is what you did."} Once that is finished and checked, call complete_todo(${JSON.stringify({ todoId: id, revision: todoRevision(text) })}).`;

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
      // One snapshot, so a completion between the reads cannot show a task twice or not at all.
      sql.withTransaction,
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
    );
  });

  const find: ProjectTodos["Service"]["find"] = Effect.fn("ProjectTodos.find")(
    function* (projectId, id) {
      const rows = yield* sql`
        SELECT ${columns} FROM project_todos WHERE todo_id = ${id} AND project_id = ${projectId}
      `.pipe(
        Effect.flatMap(decodeRows),
        Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
      );
      return rows[0] === undefined ? null : toTodo(rows[0]);
    },
  );

  const subscribeList: ProjectTodos["Service"]["subscribeList"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(list(input)),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((changed) => changed === input.projectId),
            // A burst of changes is one newer list to a subscriber that is still on the last.
            Stream.buffer({ capacity: 1, strategy: "sliding" }),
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
  /** A rewind reopens against the same limit as adding, so what it could not reopen is logged. */
  const leftComplete = (kept: number) =>
    kept > 0
      ? Effect.logWarning("a rewound turn's finished to-dos stay complete: their list is full", {
          kept,
        })
      : Effect.void;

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
    { id, text, status, reopen },
    caller,
  ) {
    const now = yield* nowIso;
    // Decided in the write itself, from the row as it is then: a completion may land just before.
    const next = sql`COALESCE(${status ?? null},
      CASE WHEN ${reopen === true ? 1 : 0} = 1 AND status = 'done' THEN 'todo' END)`;
    // Reopening counts against the same limit as adding.
    const updated = yield* write(
      "Could not save the task.",
      sql`
          UPDATE project_todos SET
            text = COALESCE(${text ?? null}, text),
            thread_id = CASE WHEN ${next} = 'todo' THEN NULL ELSE thread_id END,
            message_id = CASE WHEN ${next} = 'todo' THEN NULL ELSE message_id END,
            done_run_id = CASE WHEN ${next} IS NULL OR ${next} = status
              THEN done_run_id ELSE NULL END,
            status_at = CASE WHEN ${next} IS NULL OR ${next} = status
              THEN status_at ELSE ${now} END,
            status = COALESCE(${next}, status)
          WHERE todo_id = ${id} AND ${allowed(caller)}
            AND (status <> 'done' OR COALESCE(${next}, 'done') = 'done'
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
    function* (id, caller, revision) {
      const now = yield* nowIso;
      const [row] = yield* write(
        "Could not complete the task.",
        // One transaction, so the words cannot change between the check and the write.
        Effect.gen(function* () {
          const [open] = yield* sql<{ text: string; sent: number }>`
            SELECT text, (status = 'doing' AND message_id IS NOT NULL) AS "sent"
            FROM project_todos
            WHERE todo_id = ${id} AND ${allowed(caller)} AND status <> 'done'
          `;
          // A task the thread was sent needs its revision; any other is checked if one is given.
          const changed = revision !== undefined && todoRevision(open?.text ?? "") !== revision;
          if (open !== undefined && (changed || (revision === undefined && open.sent === 1))) {
            return yield* new TodoError({
              message: unconfirmed(id, open.text, changed),
              todoId: id,
            });
          }
          // Whoever finished a task keeps it when another thread completes it again.
          return yield* sql`
            UPDATE project_todos SET
              thread_id = CASE WHEN status = 'done' THEN thread_id
                ELSE COALESCE(thread_id, ${caller.threadId}) END,
              done_run_id = CASE WHEN status = 'done' THEN done_run_id
                ELSE ${caller.runId ?? null} END,
              status_at = CASE WHEN status = 'done' THEN status_at ELSE ${now} END,
              status = 'done'
            WHERE todo_id = ${id} AND ${allowed(caller)}
            RETURNING ${columns}
          `;
        }).pipe(sql.withTransaction),
        id,
      );
      return row ?? (yield* refused(id, refusal(id, caller), unknownTo(id)));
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
            status = 'doing', thread_id = ${threadId}, message_id = ${messageId}, status_at = ${at},
            done_run_id = NULL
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

  const heldByMessage: ProjectTodos["Service"]["heldByMessage"] = Effect.fn(
    "ProjectTodos.heldByMessage",
  )(function* (messageId, stillCarries = [], undone = false) {
    const rows = yield* sql<{ id: TodoId }>`
      SELECT todo_id AS "id" FROM project_todos
      WHERE message_id = ${messageId} AND (status = 'doing'
        OR (${undone ? 1 : 0} = 1 AND status = 'done' AND done_run_id IS NOT NULL))
    `.pipe(
      Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
    );
    return rows.map((row) => row.id).filter((id) => !stillCarries.includes(id));
  });

  const releaseMessage: ProjectTodos["Service"]["releaseMessage"] = Effect.fn(
    "ProjectTodos.releaseMessage",
  )(function* ({ messageId, held, heirs, at, undone = false }) {
    const now = DateTime.formatIso(at);
    const released = yield* write(
      "Could not release the message's tasks.",
      // One statement per item, so each reopened one counts against the limit for the next.
      Effect.forEach(held, (id) => {
        const heir = heirs.find((carrier) => carrier.todoIds.includes(id));
        const mine = sql`todo_id = ${id} AND message_id = ${messageId}
          AND (status = 'doing' OR (${undone ? 1 : 0} = 1 AND status = 'done'
            AND done_run_id IS NOT NULL
            AND ${openCount(sql`project_todos.project_id`)} < ${MAX_OPEN_TODOS}))`;
        return heir === undefined
          ? sql`
              UPDATE project_todos SET
                status = 'todo', thread_id = NULL, message_id = NULL, done_run_id = NULL,
                status_at = ${now}
              WHERE ${mine} RETURNING ${columns}
            `
          : sql`
              UPDATE project_todos SET
                message_id = ${heir.messageId}, status = 'doing', done_run_id = NULL,
                status_at = CASE WHEN status = 'done' THEN ${now} ELSE status_at END
              WHERE ${mine} RETURNING ${columns}
            `;
      }).pipe(
        Effect.map((rows) => rows.flat()),
        sql.withTransaction,
      ),
    );
    if (undone) yield* leftComplete(held.length - released.length);
  });

  const reopenCompletedBy: ProjectTodos["Service"]["reopenCompletedBy"] = Effect.fn(
    "ProjectTodos.reopenCompletedBy",
  )(function* (runId, at) {
    const now = DateTime.formatIso(at);
    const completed = yield* sql<{ id: TodoId }>`
      SELECT todo_id AS "id" FROM project_todos WHERE done_run_id = ${runId} AND status = 'done'
    `.pipe(
      Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
    );
    const reopened = yield* write(
      "Could not reopen the rewound turn's tasks.",
      // One statement per item, so each reopened one counts against the limit for the next.
      Effect.forEach(
        completed,
        ({ id }) => sql`
          UPDATE project_todos SET
            status = CASE WHEN message_id IS NULL THEN 'todo' ELSE 'doing' END,
            thread_id = CASE WHEN message_id IS NULL THEN NULL ELSE thread_id END,
            done_run_id = NULL, status_at = ${now}
          WHERE todo_id = ${id} AND done_run_id = ${runId} AND status = 'done'
            AND ${openCount(sql`project_todos.project_id`)} < ${MAX_OPEN_TODOS}
          RETURNING ${columns}
        `,
      ).pipe(
        Effect.map((rows) => rows.flat()),
        sql.withTransaction,
      ),
    );
    yield* leftComplete(completed.length - reopened.length);
  });

  const releaseThread: ProjectTodos["Service"]["releaseThread"] = Effect.fn(
    "ProjectTodos.releaseThread",
  )(function* (threadId, stays) {
    const now = yield* nowIso;
    yield* write(
      "Could not release the thread's tasks.",
      sql`
        UPDATE project_todos SET
          status = 'todo', thread_id = NULL, message_id = NULL, done_run_id = NULL,
          status_at = ${now}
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

  return ProjectTodos.of({
    list,
    subscribeList,
    find,
    add,
    update,
    delete: remove,
    complete,
    linkFromMessage,
    heldByMessage,
    releaseMessage,
    reopenCompletedBy,
    releaseThread,
    heldThreads,
  });
});

export const layer = Layer.effect(ProjectTodos, make);
