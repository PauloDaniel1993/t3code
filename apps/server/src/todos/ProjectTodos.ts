import {
  type MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
  TodoId,
} from "@t3tools/contracts/baseSchemas";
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

export interface TodoCarrier {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly todoIds: ReadonlyArray<TodoId>;
}

/** An item in Doing, with the message that holds it. */
export interface HeldTodo {
  readonly id: TodoId;
  readonly projectId: ProjectId;
  /**
   * For an item whose completion was rewound: null if it was in To do before, and the message of
   * the thread that was doing it if another thread completed it.
   */
  readonly messageId: MessageId | null;
}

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
     * Moves the items a message carries to Doing, if they are of the thread's project and in To
     * do, done, or with one of the `idle` threads. One finished or moved since the message first
     * carried it stays, except that one that `starts` takes what an idle thread has: its
     * agent is about to do it. A message that `waits` for the user only notes what it carries.
     */
    readonly linkFromMessage: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly messageId: MessageId;
      readonly todoIds: ReadonlyArray<TodoId>;
      readonly at: DateTime.Utc;
      readonly idle?: ReadonlyArray<ThreadId>;
      readonly starts?: boolean;
      readonly waits?: boolean;
    }) => Effect.Effect<void, TodoError>;
    /** Forgets that a message carried any items but these, for an edit that adds one again. */
    readonly keepCarried: (
      messageId: MessageId,
      todoIds: ReadonlyArray<TodoId>,
    ) => Effect.Effect<void, TodoError>;
    /** The items a message holds in Doing, without those it `stillCarries`. */
    readonly heldByMessage: (
      messageId: MessageId,
      stillCarries?: ReadonlyArray<TodoId>,
    ) => Effect.Effect<ReadonlyArray<HeldTodo>, TodoError>;
    /** The items a thread is doing, without those of the project it `stays` in. */
    readonly heldByThread: (
      threadId: ThreadId,
      stays?: ProjectId,
    ) => Effect.Effect<ReadonlyArray<HeldTodo>, TodoError>;
    /**
     * The messages by which a thread may keep what it is doing: the one that holds the item or,
     * for an item it completed for another thread, each of its own that carries it.
     */
    readonly keepers: (
      threadId: ThreadId,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly id: TodoId; readonly messageId: MessageId }>,
      TodoError
    >;
    /**
     * Takes `held` items from their messages. Each goes to the first of `heirs` that carries it,
     * and otherwise back to To do, in one write.
     */
    readonly release: (input: {
      readonly held: ReadonlyArray<HeldTodo>;
      readonly heirs: ReadonlyArray<TodoCarrier>;
      readonly at: DateTime.Utc;
    }) => Effect.Effect<void, TodoError>;
    /** Puts what a rewound run's agent completed back in Doing, with the message that holds it. */
    readonly reopenCompletedBy: (runId: RunId, at: DateTime.Utc) => Effect.Effect<void, TodoError>;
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
    thread_id AS "threadId", created_at AS "createdAt", status_at AS "statusAt"`;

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
            message_id = CASE WHEN ${next} = 'todo' THEN NULL ELSE message_id END,
            done_run_id = CASE WHEN ${next} IS NULL OR ${next} = status
              THEN done_run_id ELSE NULL END,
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

  /** Where `carried_by` keeps a message. */
  const carriedAt = (messageId: MessageId) => `$."${messageId}"`;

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
          // Whoever finished a task keeps it when another thread completes it again. The message
          // stays that of the thread that was doing it: a rewind asks for it (see `keepers`).
          return yield* sql`
            UPDATE project_todos SET
              thread_id = CASE WHEN status = 'done' THEN thread_id ELSE ${caller.threadId} END,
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
      return row ?? (yield* refused(id, refusal(id, caller), { message: unknownTo(id) }));
    },
  );

  const linkFromMessage: ProjectTodos["Service"]["linkFromMessage"] = Effect.fn(
    "ProjectTodos.linkFromMessage",
  )(function* ({
    threadId,
    projectId,
    messageId,
    todoIds,
    at: sentAt,
    idle = [],
    starts = false,
    waits = false,
  }) {
    if (todoIds.length === 0) return;
    const at = DateTime.formatIso(sentAt);
    const mine = sql`todo_id IN ${sql.in(todoIds)} AND project_id = ${projectId}`;
    const key = carriedAt(messageId);
    const stood = sql`status_at < carried_by -> ${key} ->> 'since'`;
    yield* write(
      "Could not link the task to its thread.",
      Effect.gen(function* () {
        yield* sql`
          UPDATE project_todos SET carried_by = json_insert(carried_by, ${key},
            json_object('thread', ${threadId}, 'since', ${at}))
          WHERE ${mine}
        `;
        if (waits) return [];
        // A finished item reopens past the limit too: its thread is told to do it either way.
        return yield* sql`
          UPDATE project_todos SET
            status = 'doing', thread_id = ${threadId}, message_id = ${messageId},
            status_at = ${at}, done_run_id = NULL
          WHERE ${mine} AND status_at <= ${at} AND (status = 'todo'
            OR (status = 'done' AND ${stood})
            OR (status = 'doing' AND thread_id IN ${sql.in(idle)}
              AND (${starts ? 1 : 0} = 1 OR ${stood})))
          RETURNING ${columns}
        `;
      }).pipe(sql.withTransaction),
    );
  });

  const keepCarried: ProjectTodos["Service"]["keepCarried"] = Effect.fn("ProjectTodos.keepCarried")(
    function* (messageId, todoIds) {
      const key = carriedAt(messageId);
      yield* sql`
        UPDATE project_todos SET carried_by = json_remove(carried_by, ${key})
        WHERE carried_by -> ${key} IS NOT NULL AND todo_id NOT IN ${sql.in(todoIds)}
      `.pipe(
        Effect.mapError(
          (cause) => new TodoError({ message: "Could not update the message's tasks.", cause }),
        ),
      );
    },
  );

  const heldWhere = (condition: Statement.Fragment) =>
    sql<HeldTodo>`
      SELECT todo_id AS "id", project_id AS "projectId", message_id AS "messageId"
      FROM project_todos WHERE ${condition}
    `.pipe(
      Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
    );

  const heldByMessage: ProjectTodos["Service"]["heldByMessage"] = Effect.fn(
    "ProjectTodos.heldByMessage",
  )(function* (messageId, stillCarries = []) {
    const rows = yield* heldWhere(sql`message_id = ${messageId} AND status = 'doing'`);
    return rows.filter((row) => !stillCarries.includes(row.id));
  });

  const heldByThread: ProjectTodos["Service"]["heldByThread"] = Effect.fn(
    "ProjectTodos.heldByThread",
  )((threadId, stays) =>
    heldWhere(
      sql`thread_id = ${threadId} AND status = 'doing' AND project_id IS NOT ${stays ?? null}`,
    ),
  );

  const keepers: ProjectTodos["Service"]["keepers"] = Effect.fn("ProjectTodos.keepers")(
    (threadId) =>
      sql<{ readonly id: TodoId; readonly messageId: MessageId }>`
        SELECT todo_id AS "id", sent.key AS "messageId"
        FROM project_todos JOIN json_each(carried_by) AS sent
        WHERE thread_id = ${threadId} AND status = 'doing' AND sent.value ->> 'thread' = ${threadId}
          AND (sent.key = message_id OR (message_id IS NOT NULL
            AND carried_by -> ('$."' || message_id || '"') ->> 'thread' IS NOT ${threadId}))
      `.pipe(
        Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
      ),
  );

  const release: ProjectTodos["Service"]["release"] = Effect.fn("ProjectTodos.release")(function* ({
    held,
    heirs,
    at,
  }) {
    const now = DateTime.formatIso(at);
    yield* write(
      "Could not release the tasks.",
      Effect.forEach(held, ({ id, messageId }) => {
        const heir = heirs.find((carrier) => carrier.todoIds.includes(id));
        const mine = sql`todo_id = ${id} AND message_id IS ${messageId} AND status = 'doing'`;
        return heir === undefined
          ? sql`
              UPDATE project_todos SET
                status = 'todo', thread_id = NULL, message_id = NULL, status_at = ${now}
              WHERE ${mine} RETURNING ${columns}
            `
          : sql`
              UPDATE project_todos SET
                thread_id = ${heir.threadId}, message_id = ${heir.messageId},
                carried_by = json_insert(carried_by, ${carriedAt(heir.messageId)},
                  json_object('thread', ${heir.threadId}, 'since', ${now}))
              WHERE ${mine} RETURNING ${columns}
            `;
      }).pipe(
        Effect.map((rows) => rows.flat()),
        sql.withTransaction,
      ),
    );
  });

  const reopenCompletedBy: ProjectTodos["Service"]["reopenCompletedBy"] = Effect.fn(
    "ProjectTodos.reopenCompletedBy",
  )(function* (runId, at) {
    const now = DateTime.formatIso(at);
    yield* write(
      "Could not reopen the rewound turn's tasks.",
      sql`
        UPDATE project_todos SET status = 'doing', done_run_id = NULL, status_at = ${now}
        WHERE done_run_id = ${runId} AND status = 'done'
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
    keepCarried,
    heldByMessage,
    heldByThread,
    keepers,
    release,
    reopenCompletedBy,
    heldThreads,
  });
});

export const layer = Layer.effect(ProjectTodos, make);
