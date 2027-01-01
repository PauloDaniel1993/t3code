import { type ProjectId, type RunId, type ThreadId, TodoId } from "@t3tools/contracts/baseSchemas";
import type { TodoContextRecord } from "@t3tools/contracts/composerContext";
import {
  Todo,
  TODO_OPEN_MAX,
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
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

const COMPLETED_SHOWN = 100;

/** The thread an agent calls from, which limits it to that project's list. */
export interface TodoCaller {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  /** The run its agent is in: rewinding that run reopens what it completed. */
  readonly runId?: RunId | null;
  /** A thread that is not at work, which therefore does not keep its items from the caller. */
  readonly idleHolder?: ThreadId | undefined;
}

/** The items of a message, for the run it belongs to. */
export interface TodoClaim {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  /** One with `completedAt` was finished when it was sent: that completion is asked for again. */
  readonly todos: ReadonlyArray<Pick<TodoContextRecord, "todoId" | "completedAt">>;
  /** Threads that do not keep their items from this one. */
  readonly idle?: ReadonlyArray<ThreadId>;
}

/** What a waiting message notes on its items, in place of the notes of a run that is `leaving`. */
export type TodoQueueNote = TodoClaim & { readonly leaving?: RunId };

export class ProjectTodos extends Context.Service<
  ProjectTodos,
  {
    readonly list: (input: TodoListInput) => Effect.Effect<TodoListResult, TodoError>;
    readonly subscribeList: (input: TodoListInput) => Stream.Stream<TodoListResult, TodoError>;
    /** One item of a project, however long ago it was completed. */
    readonly find: (projectId: ProjectId, id: TodoId) => Effect.Effect<Todo | null, TodoError>;
    readonly add: (input: TodoAddInput) => Effect.Effect<Todo, TodoError>;
    readonly update: (input: TodoUpdateInput) => Effect.Effect<Todo, TodoError>;
    /** With `words`, only while the item still has them: those are what the user confirmed. */
    readonly delete: (
      id: TodoId,
      words?: string,
    ) => Effect.Effect<{ readonly id: TodoId }, TodoError>;
    /**
     * Marks an item of the caller's project as done, unless another thread is working on it. A
     * `revision` other than the item's is refused with the item's current words and revision:
     * the caller worked from words the user has changed since.
     */
    readonly complete: (
      id: TodoId,
      caller: TodoCaller,
      revision: string,
    ) => Effect.Effect<Todo, TodoError>;
    /**
     * Puts the items of a message that a run's agent received at `at` in Doing, with that run. It
     * takes those of the thread's project that are in To do, with one of the `idle` threads, or
     * sent to be done again. One that was moved or finished since it was sent stays as it is, and
     * so does one that waits in the queue of a thread that is not `idle`.
     */
    readonly take: (
      input: TodoClaim & { readonly at: DateTime.Utc },
    ) => Effect.Effect<void, TodoError>;
    /**
     * Notes on the items of a queued run's message where they wait, until the run leaves the queue
     * or the item is finished. An item has one note, which a thread that is not `idle` keeps.
     */
    readonly queue: (input: TodoQueueNote) => Effect.Effect<void, TodoError>;
    readonly hasQueued: (runId: RunId) => Effect.Effect<boolean, TodoError>;
    /** Removes a run's notes: it left the queue, or its message no longer links an item. */
    readonly unqueue: (runId: RunId) => Effect.Effect<void, TodoError>;
    /**
     * Undoes what a rewound run did: what its agent completed is open again, with the run that had
     * it, and what the run itself had is in To do. One that another run or the user finished stays
     * finished. Returns the threads that have an item back.
     */
    readonly undo: (
      runId: RunId,
      at: DateTime.Utc,
    ) => Effect.Effect<ReadonlyArray<ThreadId>, TodoError>;
    /**
     * Puts what a thread is doing back in To do and removes its notes, or only for items that are
     * not of the project it `stays` in.
     */
    readonly release: (threadId: ThreadId, stays?: ProjectId) => Effect.Effect<void, TodoError>;
    /** The threads that have an item in Doing, and those with a queued run that will bring one. */
    readonly holders: Effect.Effect<
      ReadonlyArray<{ readonly threadId: ThreadId; readonly queuedRun: RunId | null }>,
      TodoError
    >;
  }
>()("t3/todos/ProjectTodos") {}

const Row = Schema.Struct({
  id: TodoId,
  projectId: Todo.fields.projectId,
  text: Schema.String,
  status: Todo.fields.status,
  threadId: Schema.NullOr(Schema.String),
  queuedIn: Schema.NullOr(Schema.String),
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
  ...(row.queuedIn === null ? {} : { queuedIn: row.queuedIn as ThreadId }),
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

/** What a thread hears when the revision it completes a task with is not the task's. */
const unconfirmed = (id: TodoId, text: string) =>
  `This to-do does not read as that revision says: the user may have changed it since you got it. It now reads:\n${text}\nCheck that all of it is done, and do what is missing. Once it is finished and checked, call complete_todo(${JSON.stringify({ todoId: id, revision: todoRevision(text) })}).`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.unbounded<ProjectId>();
  const columns = sql`todo_id AS "id", project_id AS "projectId", text, status,
    COALESCE(done_thread_id, thread_id) AS "threadId", queued_thread_id AS "queuedIn", created_at AS "createdAt", status_at AS "statusAt"`;

  const list = Effect.fn("ProjectTodos.list")(function* (input: TodoListInput) {
    const { projectId } = input;
    const completedShown = input.completedLimit ?? COMPLETED_SHOWN;
    return yield* Effect.gen(function* () {
      const named = input.todoIds;
      const open = yield* sql`
        SELECT ${columns} FROM project_todos
        WHERE project_id = ${projectId}
          AND ${named === undefined ? sql`status IN ('todo', 'doing')` : sql`todo_id IN ${sql.in(named)}`}
        ORDER BY created_at DESC, rowid DESC
      `.pipe(Effect.flatMap(decodeRows));
      const completed = yield* sql`
        SELECT ${columns} FROM project_todos
        WHERE project_id = ${projectId} AND status = 'done'
        ORDER BY status_at DESC, rowid DESC LIMIT ${named === undefined ? completedShown : 0}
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

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const openCount = (projectId: ProjectId | Statement.Fragment) => sql`
    (SELECT COUNT(*) FROM project_todos AS open
      WHERE open.project_id = ${projectId} AND open.status IN ('todo', 'doing'))`;

  /** Why a write that names one item changed nothing: it is gone, or the write was refused. */
  const refused = Effect.fn("ProjectTodos.refused")(function* (
    id: TodoId,
    explain: (row: typeof Row.Type) => Refusal,
    missing: Refusal = { message: "This task no longer exists.", reason: "missing" },
  ) {
    const rows = yield* sql`SELECT ${columns} FROM project_todos WHERE todo_id = ${id}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.orElseSucceed((): ReadonlyArray<typeof Row.Type> => []),
    );
    return yield* new TodoError({
      ...(rows[0] === undefined ? missing : explain(rows[0])),
      todoId: id,
    });
  });

  const add: ProjectTodos["Service"]["add"] = Effect.fn("ProjectTodos.add")(function* (input) {
    // In the write itself: a window may still show a project that is being removed in another.
    const project = sql`
      SELECT 1 FROM projection_projects
      WHERE project_id = ${input.projectId} AND deleted_at IS NULL`;
    const id = TodoId.make(`todo:${yield* random.uuidV4().pipe(Effect.orDie)}`);
    const now = yield* nowIso;
    const added = yield* write(
      "Could not add the task.",
      sql`
        INSERT INTO project_todos (todo_id, project_id, text, status, created_at, status_at)
        SELECT ${id}, ${input.projectId}, ${input.text}, 'todo', ${now}, ${now}
        WHERE EXISTS (${project}) AND ${openCount(input.projectId)} < ${TODO_OPEN_MAX}
        RETURNING ${columns}
      `,
    );
    if (added[0] !== undefined) return added[0];
    const exists = yield* project.pipe(Effect.orElseSucceed(() => [1]));
    return yield* new TodoError(exists.length > 0 ? FULL : NO_PROJECT);
  });

  /** What an agent may complete: its project's items, except one another thread is doing. */
  const allowed = (caller: TodoCaller) =>
    sql`project_id = ${caller.projectId}
      AND (status <> 'doing' OR thread_id IN (${caller.threadId}, ${caller.idleHolder ?? null}))`;
  const unknownTo = (id: TodoId) =>
    `This project has no to-do with id ${id}. Call list_todos for its current list.`;
  const heldElsewhere =
    "Another thread is working on this to-do, so it is not yours to complete. Leave it, and tell the user if its work is done.";
  /** Why an agent's completion was refused, for a row that exists. */
  const refusal = (id: TodoId, caller: TodoCaller) => (row: typeof Row.Type) => ({
    message: row.projectId !== caller.projectId ? unknownTo(id) : heldElsewhere,
  });

  const update: ProjectTodos["Service"]["update"] = Effect.fn("ProjectTodos.update")(function* ({
    id,
    text,
    replaces,
    status,
    reopen,
  }) {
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
            run_id = CASE WHEN ${next} = 'todo' THEN NULL ELSE run_id END,
            queued_thread_id = CASE WHEN ${next} = 'done' THEN NULL ELSE queued_thread_id END,
            queued_run_id = CASE WHEN ${next} = 'done' THEN NULL ELSE queued_run_id END,
            done_thread_id = CASE WHEN ${next} = 'todo' THEN NULL ELSE done_thread_id END,
            done_run_id = CASE WHEN ${next} = 'todo' THEN NULL ELSE done_run_id END,
            status_at = CASE WHEN ${next} IS NULL OR ${next} = status
              THEN status_at ELSE ${now} END,
            status = COALESCE(${next}, status)
          WHERE todo_id = ${id} AND text = COALESCE(${replaces ?? null}, text)
            AND (status <> 'done' OR COALESCE(${next}, 'done') = 'done'
              OR ${openCount(sql`project_todos.project_id`)} < ${TODO_OPEN_MAX})
          RETURNING ${columns}
        `,
      id,
    );
    return (
      updated[0] ??
      (yield* refused(id, (row) =>
        replaces !== undefined && row.text !== replaces ? REWORDED : FULL,
      ))
    );
  });

  const remove: ProjectTodos["Service"]["delete"] = Effect.fn("ProjectTodos.delete")(
    function* (id, words) {
      const deleted = yield* write(
        "Could not delete the task.",
        sql`
          DELETE FROM project_todos
          WHERE todo_id = ${id} AND text = COALESCE(${words ?? null}, text) RETURNING ${columns}
        `,
        id,
      );
      return deleted.length > 0 ? { id } : yield* refused(id, () => REWORDED);
    },
  );

  const complete: ProjectTodos["Service"]["complete"] = Effect.fn("ProjectTodos.complete")(
    function* (id, caller, revision) {
      const now = yield* nowIso;
      const [row] = yield* write(
        "Could not complete the task.",
        // One transaction, so the words cannot change between the check and the write.
        Effect.gen(function* () {
          const [open] = yield* sql<{ text: string }>`
            SELECT text FROM project_todos
            WHERE todo_id = ${id} AND ${allowed(caller)} AND status <> 'done'
          `;
          if (open !== undefined && todoRevision(open.text) !== revision) {
            return yield* new TodoError({ message: unconfirmed(id, open.text), todoId: id });
          }
          // Whoever finished a task keeps it when another turn completes it again, as one sent to
          // redo it may do before the follower has its message: that one then finds a newer
          // completion. The thread that was doing it stays on the row, for a rewind.
          return yield* sql`
            UPDATE project_todos SET
              queued_thread_id = CASE WHEN status = 'done' THEN queued_thread_id END,
              queued_run_id = CASE WHEN status = 'done' THEN queued_run_id END,
              done_thread_id = CASE WHEN status = 'done' THEN done_thread_id
                ELSE ${caller.threadId} END,
              done_run_id = CASE WHEN status = 'done' THEN done_run_id
                ELSE ${caller.runId ?? null} END,
              status_at = CASE WHEN status = 'done' AND done_run_id IS ${caller.runId ?? null}
                THEN status_at ELSE ${now} END,
              status = 'done'
            WHERE todo_id = ${id} AND ${allowed(caller)}
            RETURNING ${columns}
          `;
        }).pipe(sql.withTransaction),
        id,
      );
      return row ?? (yield* refused(id, refusal(id, caller), { message: unknownTo(id) }));
    },
  );

  /** A finished item is only claimed by a message that was sent to have that completion redone. */
  const claimed = ({ projectId, todos }: TodoClaim) => {
    const items = todos.map(
      ({ todoId, completedAt }) =>
        sql`(todo_id = ${todoId} AND (status <> 'done' OR status_at = ${completedAt ?? null}))`,
    );
    return sql`project_id = ${projectId} AND ${sql.or(items)}`;
  };

  const take: ProjectTodos["Service"]["take"] = Effect.fn("ProjectTodos.take")(function* (input) {
    const at = DateTime.formatIso(input.at);
    yield* write(
      "Could not link the task to its thread.",
      sql`
        UPDATE project_todos SET
          status = 'doing', thread_id = ${input.threadId}, run_id = ${input.runId},
          done_thread_id = NULL, done_run_id = NULL, status_at = ${at}
        WHERE ${claimed(input)} AND status_at <= ${at}
          AND (status <> 'doing' OR thread_id IN ${sql.in(input.idle ?? [])})
          AND (queued_run_id IS NULL
            OR queued_thread_id IN ${sql.in([input.threadId, ...(input.idle ?? [])])})
        RETURNING ${columns}
      `,
    );
  });

  const queue: ProjectTodos["Service"]["queue"] = Effect.fn("ProjectTodos.queue")(
    function* (input) {
      yield* write(
        "Could not link the task to its thread.",
        sql`
          UPDATE project_todos SET
            queued_thread_id = ${input.threadId}, queued_run_id = ${input.runId}
          WHERE ${claimed(input)}
            AND (queued_run_id IS NULL OR queued_run_id = ${input.leaving ?? null}
              OR queued_thread_id IN ${sql.in(input.idle ?? [])})
          RETURNING ${columns}
        `,
      );
    },
  );

  const hasQueued: ProjectTodos["Service"]["hasQueued"] = (runId) =>
    sql`SELECT 1 FROM project_todos WHERE queued_run_id = ${runId} LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
    );

  const unqueue: ProjectTodos["Service"]["unqueue"] = Effect.fn("ProjectTodos.unqueue")(
    function* (runId) {
      yield* write(
        "Could not release the thread's tasks.",
        sql`
          UPDATE project_todos SET queued_thread_id = NULL, queued_run_id = NULL
          WHERE queued_run_id = ${runId} RETURNING ${columns}
        `,
      );
    },
  );

  const undo: ProjectTodos["Service"]["undo"] = Effect.fn("ProjectTodos.undo")(
    function* (runId, at) {
      const now = DateTime.formatIso(at);
      const had = sql`run_id IS ${runId}`;
      const open = sql`(status <> 'done' OR done_run_id IS ${runId})`;
      const undone = yield* write(
        "Could not undo the turn's tasks.",
        sql`
          UPDATE project_todos SET
            status = CASE WHEN NOT ${open} THEN 'done'
              WHEN run_id IS NULL OR ${had} THEN 'todo' ELSE 'doing' END,
            status_at = CASE WHEN ${open} THEN ${now} ELSE status_at END,
            done_thread_id = CASE WHEN ${open} THEN NULL
              ELSE COALESCE(done_thread_id, thread_id) END,
            done_run_id = CASE WHEN ${open} THEN NULL ELSE done_run_id END,
            thread_id = CASE WHEN ${had} THEN NULL ELSE thread_id END,
            run_id = CASE WHEN ${had} THEN NULL ELSE run_id END
          WHERE run_id = ${runId} OR done_run_id = ${runId}
          RETURNING ${columns}
        `,
      );
      return undone.flatMap((todo) => (todo.status === "doing" ? (todo.threadId ?? []) : []));
    },
  );

  const release: ProjectTodos["Service"]["release"] = Effect.fn("ProjectTodos.release")(
    function* (threadId, stays) {
      const now = yield* nowIso;
      const doing = sql`(status = 'doing' AND thread_id = ${threadId})`;
      const queued = sql`queued_thread_id = ${threadId}`;
      yield* write(
        "Could not release the thread's tasks.",
        sql`
          UPDATE project_todos SET
            status = CASE WHEN ${doing} THEN 'todo' ELSE status END,
            status_at = CASE WHEN ${doing} THEN ${now} ELSE status_at END,
            thread_id = CASE WHEN ${doing} THEN NULL ELSE thread_id END,
            run_id = CASE WHEN ${doing} THEN NULL ELSE run_id END,
            queued_thread_id = CASE WHEN ${queued} THEN NULL ELSE queued_thread_id END,
            queued_run_id = CASE WHEN ${queued} THEN NULL ELSE queued_run_id END
          WHERE (${doing} OR ${queued}) AND project_id IS NOT ${stays ?? null}
          RETURNING ${columns}
        `,
      );
    },
  );

  const holders: ProjectTodos["Service"]["holders"] = sql<{
    threadId: ThreadId;
    queuedRun: RunId | null;
  }>`
    SELECT thread_id AS "threadId", NULL AS "queuedRun" FROM project_todos WHERE status = 'doing'
    UNION
    SELECT queued_thread_id, queued_run_id FROM project_todos WHERE queued_run_id IS NOT NULL
  `.pipe(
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
    take,
    queue,
    hasQueued,
    unqueue,
    undo,
    release,
    holders,
  });
});

export const layer = Layer.effect(ProjectTodos, make);
