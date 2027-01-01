import { type ProjectId, type RunId, type ThreadId, TodoId } from "@t3tools/contracts/baseSchemas";
import { type ComposerContextRecord, TodoContextRecord } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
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
import {
  type DeliveredTodoRecord,
  goneTodo,
  todoContextRecord,
} from "@t3tools/shared/composerContextReferences";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { threadIsAtWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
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

import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";

const COMPLETED_SHOWN = 100;

/** The thread an agent calls from, which limits it to that project's list. */
export interface TodoCaller {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  /** The run its agent is in: rewinding that run reopens what it completed. */
  readonly runId?: RunId | null;
  /** A thread that is not at work, which therefore does not keep its items from the caller. */
  readonly idleHolder?: ThreadId | undefined;
  /** The completion that a message of this run was sent to have done again. */
  readonly redoes?: string | undefined;
}

/** The items a thread's messages link. */
export interface TodoClaim {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  /** One with `completedAt` was finished when it was sent: that completion is asked for again. */
  readonly todos: ReadonlyArray<Pick<TodoContextRecord, "todoId" | "completedAt">>;
  /** Threads that do not keep their items from this one. */
  readonly idle?: ReadonlyArray<ThreadId>;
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
     * Puts the items of a message that a run's agent received at `at` in Doing, with that run. It
     * takes those of the thread's project that are in To do, with one of the `idle` threads, or
     * sent to be done again. One that was moved or finished since it was sent stays as it is, and
     * so does an open one that waits in the queue of a thread that is not `idle`.
     */
    readonly take: (
      input: TodoClaim & { readonly runId: RunId; readonly at: DateTime.Utc },
    ) => Effect.Effect<void, TodoError>;
    /**
     * Notes on these items, and no others, that a message that links them waits in this thread.
     * An item has one note, which a thread that is not `idle` keeps. It is taken from a thread that
     * is `idle`, so what that thread does next does not keep it from this message. Finishing or
     * reopening the item leaves the note: the message still waits.
     */
    readonly queue: (input: TodoClaim) => Effect.Effect<void, TodoError>;
    readonly hasQueued: (threadId: ThreadId) => Effect.Effect<boolean, TodoError>;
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
    /** The threads that have an item in Doing or in their queue. */
    readonly holders: Effect.Effect<ReadonlyArray<ThreadId>, TodoError>;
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
const isTodoRecord = Schema.is(TodoContextRecord);
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));

const toTodo = (row: typeof Row.Type): Todo => ({
  id: row.id,
  projectId: row.projectId,
  text: row.text,
  status: row.status,
  ...(row.threadId === null ? {} : { threadId: row.threadId as ThreadId }),
  // A message that waits with a finished item will leave it out, so it keeps it from nobody.
  ...(row.queuedIn === null || row.status === "done" ? {} : { queuedIn: row.queuedIn as ThreadId }),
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

/**
 * A message with its tasks as they are when it reaches an agent, which may be long after it was
 * sent: with their words of now, and marked if one is no longer to be done here. What can't be
 * read goes as it was sent.
 */
export const withCurrentTodos = Effect.fn("ProjectTodos.withCurrentTodos")(function* <
  Message extends Pick<OrchestrationV2ConversationMessage, "context" | "threadId">,
>(
  todos: Option.Option<ProjectTodos["Service"]>,
  threads: Pick<ProjectionStoreV2Shape, "getThreadShell">,
  message: Message,
) {
  const { context, threadId } = message;
  if (Option.isNone(todos) || !context?.records.some(isTodoRecord)) {
    return message;
  }
  const { find } = todos.value;
  const shellOf = (id: ThreadId) =>
    threads.getThreadShell(id).pipe(Effect.orElseSucceed(() => null));
  const projectId = (yield* shellOf(threadId))?.projectId;
  const current = Effect.fnUntraced(function* (record: TodoContextRecord) {
    if (record.projectId !== (projectId ?? record.projectId)) return { ...record, gone: "moved" };
    const todo = yield* find(record.projectId, record.todoId);
    const atWork = yield* Effect.filter(
      [todo?.threadId, todo?.queuedIn].filter((id) => id !== undefined && id !== threadId),
      (id) => Effect.map(shellOf(id!), (shell) => shell !== null && threadIsAtWork(shell)),
    );
    const gone = goneTodo(record, todo, threadId, (id) => atWork.includes(id));
    const { label, text } = todo === null ? record : todoContextRecord(todo);
    return { ...record, label, text, ...(gone === null ? {} : { gone }) };
  });
  const records = yield* Effect.forEach(
    context.records,
    (record): Effect.Effect<ComposerContextRecord | DeliveredTodoRecord> =>
      isTodoRecord(record)
        ? current(record).pipe(Effect.orElseSucceed(() => record))
        : Effect.succeed(record),
  );
  return { ...message, context: { ...context, records } };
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
      // Sent to be redone, and done before the follower put it in Doing: its late `take` then
      // finds another completion than the one it was sent for.
      const redone = sql`(status = 'done' AND status_at = ${caller.redoes ?? null})`;
      const open = sql`(status <> 'done' OR ${redone})`;
      const [row] = yield* write(
        "Could not complete the task.",
        // One transaction, so the words cannot change between the check and the write.
        Effect.gen(function* () {
          const [current] = yield* sql<{ text: string }>`
            SELECT text FROM project_todos WHERE todo_id = ${id} AND ${allowed(caller)} AND ${open}
          `;
          if (current !== undefined && todoRevision(current.text) !== revision) {
            return yield* new TodoError({ message: unconfirmed(id, current.text), todoId: id });
          }
          // Whoever finished a task keeps it when it is completed again. The thread that was doing
          // it stays on the row, for a rewind.
          return yield* sql`
            UPDATE project_todos SET
              thread_id = CASE WHEN ${redone} THEN ${caller.threadId} ELSE thread_id END,
              run_id = CASE WHEN ${redone} THEN ${caller.runId ?? null} ELSE run_id END,
              done_thread_id = CASE WHEN ${open} THEN ${caller.threadId} ELSE done_thread_id END,
              done_run_id = CASE WHEN ${open} THEN ${caller.runId ?? null} ELSE done_run_id END,
              status_at = CASE WHEN ${open} THEN ${now} ELSE status_at END,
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
        sql`(todo_id = ${todoId} AND (status <> 'done' OR status_at IS ${completedAt ?? null}))`,
    );
    return items.length === 0
      ? sql`(1 = 0)`
      : sql`(project_id = ${projectId} AND ${sql.or(items)})`;
  };
  /** Not in the queue of a thread that keeps it. */
  const unqueued = ({ threadId, idle = [] }: TodoClaim) =>
    sql`(queued_thread_id IS NULL OR queued_thread_id IN ${sql.in([threadId, ...idle])})`;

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
          AND (status = 'done' OR ${unqueued(input)})
        RETURNING ${columns}
      `,
    );
  });

  const queue: ProjectTodos["Service"]["queue"] = Effect.fn("ProjectTodos.queue")(
    function* (input) {
      const { projectId, todos } = input;
      const ids = todos.map(({ todoId }) => todoId);
      const waits = sql`(project_id = ${projectId} AND todo_id IN ${sql.in(ids)})`;
      const stopped = sql`(${waits} AND status = 'doing' AND thread_id IN ${sql.in(input.idle ?? [])})`;
      yield* write(
        "Could not link the task to its thread.",
        // Only rows that change, so the list is not sent again for the others.
        sql`
          UPDATE project_todos SET
            queued_thread_id = CASE WHEN ${waits} THEN ${input.threadId} END,
            status = CASE WHEN ${stopped} THEN 'todo' ELSE status END,
            thread_id = CASE WHEN ${stopped} THEN NULL ELSE thread_id END,
            run_id = CASE WHEN ${stopped} THEN NULL ELSE run_id END
          WHERE (queued_thread_id = ${input.threadId} AND NOT ${waits})
            OR (${waits} AND ${unqueued(input)}
              AND (queued_thread_id IS NOT ${input.threadId} OR ${stopped}))
          RETURNING ${columns}
        `,
      );
    },
  );

  const hasQueued: ProjectTodos["Service"]["hasQueued"] = (threadId) =>
    sql`SELECT 1 FROM project_todos WHERE queued_thread_id = ${threadId} LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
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
      const held = sql`(${doing} OR ${queued}) AND project_id IS NOT ${stays ?? null}`;
      // Asked at each change of any thread, nearly all of which hold nothing: those only read.
      const holds = yield* sql`SELECT 1 FROM project_todos WHERE ${held} LIMIT 1`.pipe(
        Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
      );
      if (holds.length === 0) return;
      yield* write(
        "Could not release the thread's tasks.",
        sql`
          UPDATE project_todos SET
            status = CASE WHEN ${doing} THEN 'todo' ELSE status END,
            status_at = CASE WHEN ${doing} THEN ${now} ELSE status_at END,
            thread_id = CASE WHEN ${doing} THEN NULL ELSE thread_id END,
            run_id = CASE WHEN ${doing} THEN NULL ELSE run_id END,
            queued_thread_id = CASE WHEN ${queued} THEN NULL ELSE queued_thread_id END
          WHERE ${held}
          RETURNING ${columns}
        `,
      );
    },
  );

  const holders: ProjectTodos["Service"]["holders"] = sql<{ threadId: ThreadId }>`
    SELECT thread_id AS "threadId" FROM project_todos WHERE status = 'doing'
    UNION
    SELECT queued_thread_id FROM project_todos WHERE queued_thread_id IS NOT NULL
  `.pipe(
    Effect.map((rows) => rows.map(({ threadId }) => threadId)),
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
    undo,
    release,
    holders,
  });
});

export const layer = Layer.effect(ProjectTodos, make);
