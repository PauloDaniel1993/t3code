import {
  type MessageId,
  type ProjectId,
  RunId,
  ThreadId,
  TodoId,
} from "@t3tools/contracts/baseSchemas";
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
  holdsTodos,
  sentTodoContexts,
  todoContextRecord,
  todoThreads,
} from "@t3tools/shared/composerContextReferences";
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

import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";

import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";

const COMPLETED_SHOWN = 100;

/** The thread an agent calls from, which limits it to that project's list. */
export interface TodoCaller {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  /** The run its agent is in: rewinding that run reopens what it completes now. */
  readonly runId?: RunId | null;
  /** Threads that are not at work, and so do not keep what they are doing from the caller. */
  readonly idle?: ReadonlyArray<ThreadId>;
  /**
   * The item as its last message that links it has it: with `completedAt` that completion is to be
   * redone, and with `shared` the first model of that send to finish ends it.
   */
  readonly sent?:
    | (Pick<TodoContextRecord, "completedAt" | "shared"> & {
        readonly messageId: MessageId;
        readonly runId: RunId | null;
      })
    | undefined;
}

/** The items a thread's messages link. */
export interface TodoClaim {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  /** One with `completedAt` was finished when it was sent: that completion is asked for again. */
  readonly todos: ReadonlyArray<Pick<TodoContextRecord, "todoId" | "completedAt" | "shared">>;
  /** Threads that are not at work, and so do not keep what they are doing from this one. */
  readonly idle?: ReadonlyArray<ThreadId>;
}

/** Where a thread is now. */
export interface ThreadPlace {
  readonly projectId: ProjectId;
  /** Archived, settled or continued on another machine: it does nothing here any more. */
  readonly over: boolean;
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
     * Marks an item of the caller's project as done, unless a thread is working on it that did not
     * get it in the same send. A `revision` other than the item's is refused with the item's
     * current words and revision: the caller worked from words the user has changed since.
     */
    readonly complete: (
      id: TodoId,
      caller: TodoCaller,
      revision: string,
    ) => Effect.Effect<Todo, TodoError>;
    /**
     * Puts the items of a message that a run's agent received at `at` in Doing, with that run: those
     * in To do, with `idle` threads only, or sent to be done again. It joins the threads that got
     * one from the same send. One that was moved or finished since, that this message's agent was
     * told to leave out, or that this run has given up, stays as it is.
     */
    readonly take: (
      input: TodoClaim & {
        readonly messageId: MessageId;
        readonly runId: RunId;
        readonly at: DateTime.Utc;
      },
    ) => Effect.Effect<void, TodoError>;
    /** Which of its items the agent of a message is told to leave out, each time it is delivered. */
    readonly leaveOut: (
      messageId: MessageId,
      items: ReadonlyArray<TodoId>,
      left: ReadonlyArray<TodoId>,
    ) => Effect.Effect<void, TodoError>;
    /**
     * Puts what a rewound run took or completed back in To do, unless another thread of its send is
     * doing it too. What a later run or the user did with it since stays.
     */
    readonly undo: (runId: RunId, at: DateTime.Utc) => Effect.Effect<void, TodoError>;
    /**
     * Puts a thread's items where it is now. One that is over gives back what it was doing, to the
     * next thread of its send or else to To do, still linked, and has the latter again once it goes
     * on, unless it was moved since. One that is deleted, or in another project, loses its links.
     */
    readonly reconcile: (
      threadId: ThreadId,
      place: ThreadPlace | null,
    ) => Effect.Effect<void, TodoError>;
    /**
     * The threads to ask about at start: those that have an open item, and those that a finished
     * one is linked to that are gone, or in another project by now.
     */
    readonly holders: Effect.Effect<ReadonlyArray<ThreadId>, TodoError>;
  }
>()("t3/todos/ProjectTodos") {}

const Row = Schema.Struct({
  id: TodoId,
  projectId: Todo.fields.projectId,
  text: Schema.String,
  status: Todo.fields.status,
  threadId: Schema.NullOr(Schema.String),
  threadTitle: Schema.NullOr(Schema.String),
  byThread: Schema.Number,
  shared: Schema.NullOr(Schema.String),
  others: Schema.NullOr(
    Schema.fromJsonString(Schema.Array(Schema.Struct({ threadId: ThreadId, runId: RunId }))),
  ),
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
  ...(row.threadTitle === null ? {} : { threadTitle: row.threadTitle }),
  ...(row.byThread === 1 ? { byThread: true } : {}),
  ...(row.shared === null ? {} : { shared: row.shared }),
  ...(row.others === null ? {} : { otherThreadIds: row.others.map(({ threadId }) => threadId) }),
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
 * A message with its tasks as they are when it reaches an agent, in their words of now and marked
 * if one is not to be done here. A task that can't be read goes as it was sent, but never without
 * knowing the thread's project. The message that began `runId` also takes what another thread
 * stopped doing or gave back while this one's workspace was prepared.
 */
export const withCurrentTodos = Effect.fn("ProjectTodos.withCurrentTodos")(function* <
  Message extends Pick<OrchestrationV2ConversationMessage, "context" | "text" | "threadId">,
>(
  todos: Option.Option<ProjectTodos["Service"]>,
  threads: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "getThreadShell">,
  session: Pick<ProviderAdapterSessionRuntime, "providerSession">,
  message: Message,
  { messageId, runId }: { readonly messageId: MessageId; readonly runId?: RunId },
) {
  const { context, threadId } = message;
  // Only a record the text links reaches the agent: an edit may have made the message a command.
  const sent = sentTodoContexts(message.text, context?.records ?? []);
  if (Option.isNone(todos) || context === undefined || sent.length === 0) return message;
  const { find, leaveOut, take } = todos.value;
  const { thread } = yield* threads.getThreadRecords(threadId, []);
  const { supportsMcpTools } = session.providerSession.capabilities.tools;
  const idle = new Set<ThreadId>();
  const wanted: Array<TodoContextRecord> = [];
  const current = Effect.fnUntraced(function* (record: TodoContextRecord) {
    // Before any read, which could fail. The words it has by now are not for this thread's agent.
    if (record.projectId !== thread.projectId) return { ...record, gone: "moved" as const };
    const todo = yield* find(record.projectId, record.todoId);
    const working = new Set<ThreadId>();
    for (const holder of todoThreads(todo).filter((id) => id !== threadId)) {
      // One that cannot be read may be at work: its task is asked for, and stays where it is.
      const shell = yield* threads.getThreadShell(holder).pipe(Effect.option);
      if (Option.isSome(shell)) (holdsTodos(shell.value) ? working : idle).add(holder);
    }
    const gone = goneTodo(record, todo, thread, (holder) => working.has(holder));
    // What no thread had was taken as the message was received, and is the user's to move since.
    if (gone === null && todo?.byThread && todo.status !== "done") wanted.push(record);
    const { label, text } = todo === null ? record : todoContextRecord(todo);
    return { ...record, label, text, ...(gone === null ? {} : { gone }) };
  });
  const records = yield* Effect.forEach(
    context.records,
    (record): Effect.Effect<ComposerContextRecord | DeliveredTodoRecord> =>
      isTodoRecord(record) && sent.includes(record)
        ? current(record).pipe(
            Effect.orElseSucceed(() => record),
            Effect.map((now) => (supportsMcpTools ? now : { ...now, toolless: true as const })),
          )
        : Effect.succeed(record),
  );
  const gone = records.flatMap((record) => ("gone" in record ? [record.todoId] : []));
  const items = sent.map((record) => record.todoId);
  yield* leaveOut(messageId, items, gone).pipe(
    Effect.andThen(
      runId === undefined || wanted.length === 0 || !thread.projectId
        ? Effect.void
        : Effect.flatMap(DateTime.now, (at) =>
            take({
              threadId,
              projectId: thread.projectId!,
              messageId,
              runId,
              todos: wanted,
              idle: [...idle],
              at,
            }),
          ),
    ),
    // The list is behind then. The message goes out all the same.
    Effect.catch((cause) => Effect.logWarning("linking a message's tasks failed", { cause })),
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
  `This task does not read as that revision says: the user may have changed it since you got it. It now reads:\n${text}\nCheck that all of it is done, and do what is missing. Once it is finished and checked, call complete_todo(${JSON.stringify({ todoId: id, revision: todoRevision(text) })}).`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.unbounded<ProjectId>();
  const columns = sql`todo_id AS "id", project_id AS "projectId", text, status,
    thread_id AS "threadId", created_at AS "createdAt", status_at AS "statusAt",
    (SELECT title FROM orchestration_v2_projection_threads AS thread
      WHERE thread.thread_id = project_todos.thread_id) AS "threadTitle",
    run_id IS NOT NULL AS "byThread", shared, others`;
  /** This run has given the item up: its message, read again after a restart, does not take it. */
  const noted = (run: Statement.Fragment) =>
    sql`left_out = json_insert(COALESCE(left_out, '[]'), '$[#]', ${run})`;
  /** Neither this message's agent was told to leave the item out, nor did this run give it up. */
  const free = (messageId?: MessageId, runId?: RunId | null) => sql`NOT EXISTS (
    SELECT 1 FROM json_each(left_out) WHERE value IN (${messageId ?? null}, ${runId ?? null}))`;
  /** Back in To do. It keeps the run that had it, which tells it from one that the user moved. */
  const reopened = (at: string) => sql`
    status = 'todo', status_at = ${at}, ${noted(sql`run_id`)}, shared = NULL`;
  /** One of its other threads is such a one. */
  const amongOthers = (one: Statement.Fragment) =>
    sql`EXISTS (SELECT 1 FROM json_each(others) WHERE ${one})`;
  /** This thread is one of those that are doing it. */
  const heldBy = (threadId: ThreadId) =>
    sql`(thread_id = ${threadId} OR ${amongOthers(sql`value ->> 'threadId' = ${threadId}`)})`;
  /** In Doing, and none of the threads that are doing it is at work. */
  const abandoned = (idle: ReadonlyArray<ThreadId> = []) => sql`(
    thread_id IN ${sql.in(idle)}
      AND NOT ${amongOthers(sql`value ->> 'threadId' NOT IN ${sql.in(idle)}`)})`;

  const list = Effect.fn("ProjectTodos.list")(function* (input: TodoListInput) {
    const { projectId } = input;
    const completedShown = input.completedLimit ?? COMPLETED_SHOWN;
    return yield* Effect.gen(function* () {
      const named = input.todoIds;
      const open = yield* sql`
        SELECT ${columns} FROM project_todos
        WHERE project_id = ${projectId}
          AND ${named === undefined ? sql`status IN ('todo', 'doing')` : sql`todo_id IN ${sql.in(named)}`}
        ORDER BY status_at DESC, rowid DESC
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

  /** What an agent may complete: its project's items, except one only another thread is to do. */
  const allowed = ({ projectId, threadId, idle, sent }: TodoCaller) =>
    sql`project_id = ${projectId}
      AND (status <> 'doing' OR ${heldBy(threadId)} OR ${abandoned(idle)}
        OR (shared = ${sent?.shared ?? null} AND ${free(sent?.messageId, sent?.runId)}))`;
  const unknownTo = (id: TodoId) =>
    `This project has no task with id ${id}. Call list_todos for its current list.`;
  const heldElsewhere =
    "Another thread is working on this task, so it is not yours to complete. Leave it, and tell the user if its work is done.";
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
            run_id = CASE WHEN ${next} IS NULL THEN run_id END,
            shared = CASE WHEN ${next} IS NULL THEN shared END,
            others = CASE WHEN ${next} IS NULL THEN others END,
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
      const redone = sql`(status = 'done' AND status_at IS ${caller.sent?.completedAt ?? null})`;
      const open = sql`(status <> 'done' OR ${redone})`;
      const [row] = yield* write(
        "Could not complete the task.",
        // One transaction, so the words cannot change between the check and the write.
        Effect.gen(function* () {
          const [current] = yield* sql<{ text: string }>`
            SELECT text FROM project_todos WHERE todo_id = ${id} AND ${allowed(caller)} AND ${open}
          `;
          if (current === undefined) return [];
          if (todoRevision(current.text) !== revision) {
            return yield* new TodoError({ message: unconfirmed(id, current.text), todoId: id });
          }
          return yield* sql`
            UPDATE project_todos SET
              shared = CASE WHEN status = 'doing' AND ${heldBy(caller.threadId)}
                THEN shared ELSE ${caller.sent?.shared ?? null} END,
              thread_id = ${caller.threadId}, run_id = ${caller.runId ?? null}, others = NULL,
              status_at = ${now}, status = 'done'
            WHERE todo_id = ${id}
            RETURNING ${columns}
          `;
        }).pipe(sql.withTransaction),
        id,
      );
      if (row !== undefined) return row;
      // Whoever finished a task keeps it when it is completed again: nothing changes.
      const finished = yield* find(caller.projectId, id);
      return finished?.status === "done"
        ? finished
        : yield* refused(id, refusal(id, caller), { message: unknownTo(id) });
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

  const take: ProjectTodos["Service"]["take"] = Effect.fn("ProjectTodos.take")(function* (input) {
    const at = DateTime.formatIso(input.at);
    const sends = input.todos.map(
      ({ todoId, shared }) => sql`WHEN todo_id = ${todoId} THEN ${shared ?? null}`,
    );
    const send = sql`CASE ${sql.join(" ", false, "WHEN 0 THEN NULL")(sends)} END`;
    const mayTake = free(input.messageId, input.runId);
    const me = sql`json_object('threadId', ${input.threadId}, 'runId', ${input.runId})`;
    yield* write(
      "Could not link the task to its thread.",
      Effect.gen(function* () {
        // First, so that one of the same send is not taken from the others: this thread has it then.
        const joined = yield* sql`
          UPDATE project_todos SET others = json_insert(COALESCE(others, '[]'), '$[#]', ${me})
          WHERE ${claimed(input)} AND status = 'doing' AND shared = ${send}
            AND ${mayTake} AND NOT ${heldBy(input.threadId)}
          RETURNING ${columns}
        `;
        const taken = yield* sql`
          UPDATE project_todos SET
            status = 'doing', thread_id = ${input.threadId}, run_id = ${input.runId},
            status_at = ${at}, shared = ${send}, others = NULL
          WHERE ${claimed(input)} AND status_at <= ${at} AND ${mayTake}
            AND (status <> 'doing' OR ${abandoned(input.idle)})
          RETURNING ${columns}
        `;
        return [...joined, ...taken];
      }).pipe(sql.withTransaction),
    );
  });

  // Nothing of it shows in a list, so no subscriber is told.
  const leaveOut: ProjectTodos["Service"]["leaveOut"] = Effect.fn("ProjectTodos.leaveOut")(
    function* (messageId, items, left) {
      const isLeft = sql`todo_id IN ${sql.in(left)}`;
      const others = sql`(SELECT json_group_array(value) FROM json_each(left_out) WHERE value <> ${messageId})`;
      yield* sql`
        UPDATE project_todos SET left_out = CASE WHEN ${isLeft}
          THEN json_insert(${others}, '$[#]', ${messageId}) ELSE NULLIF(${others}, '[]') END
        WHERE todo_id IN ${sql.in(items)} AND (${isLeft} OR left_out IS NOT NULL)
      `.pipe(
        Effect.mapError((cause) => new TodoError({ message: "Could not save the tasks.", cause })),
      );
    },
  );

  /**
   * Takes one thread, or one run, off the items it is doing: `held` finds those it has, and `joined`
   * it among their other threads. The first of those has such an item then.
   */
  const leave = Effect.fnUntraced(function* (held: Statement.Fragment, joined: Statement.Fragment) {
    const left = yield* sql`
      UPDATE project_todos SET
        ${noted(sql`(SELECT value ->> 'runId' FROM json_each(others) WHERE ${joined})`)},
        others = NULLIF((SELECT json_group_array(json(value))
        FROM json_each(others) WHERE NOT (${joined})), '[]')
      WHERE others IS NOT NULL AND ${amongOthers(joined)}
      RETURNING ${columns}
    `;
    const passedOn = yield* sql`
      UPDATE project_todos SET ${noted(sql`run_id`)}, thread_id = others ->> '$[0].threadId',
        run_id = others ->> '$[0].runId', others = NULLIF(json_remove(others, '$[0]'), '[]')
      WHERE others IS NOT NULL AND ${held}
      RETURNING ${columns}
    `;
    return [...left, ...passedOn];
  });

  const undo: ProjectTodos["Service"]["undo"] = Effect.fn("ProjectTodos.undo")(
    function* (runId, at) {
      const held = sql`run_id = ${runId}`;
      yield* write(
        "Could not undo the turn's tasks.",
        Effect.gen(function* () {
          const left = yield* leave(held, sql`value ->> 'runId' = ${runId}`);
          const undone = yield* sql`
            UPDATE project_todos SET ${reopened(DateTime.formatIso(at))}, thread_id = NULL
            WHERE ${held} AND (status <> 'todo' OR thread_id IS NOT NULL)
            RETURNING ${columns}
          `;
          return [...left, ...undone];
        }).pipe(sql.withTransaction),
      );
    },
  );

  const reconcile: ProjectTodos["Service"]["reconcile"] = Effect.fn("ProjectTodos.reconcile")(
    function* (threadId, place) {
      const now = yield* nowIso;
      const all = sql`(1 = 1)`;
      const foreign = place === null ? all : sql`project_id <> ${place.projectId}`;
      const left = place?.over ? all : foreign;
      const linked = sql`thread_id = ${threadId}`;
      const joined = sql`value ->> 'threadId' = ${threadId} AND ${left}`;
      const gaveBack = sql`(status = 'todo' AND run_id IS NOT NULL AND NOT (${left}))`;
      // Asked at each change of any thread, nearly all of which hold nothing: those only read.
      const moves = yield* sql`
        SELECT 1 FROM project_todos
        WHERE ${linked} AND (${foreign} OR (status = 'doing' AND ${left}) OR ${gaveBack})
        UNION ALL SELECT 1 FROM project_todos WHERE others IS NOT NULL AND ${amongOthers(joined)}
        LIMIT 1
      `.pipe(
        Effect.mapError((cause) => new TodoError({ message: "Could not read the tasks.", cause })),
      );
      if (moves.length === 0) return;
      yield* write(
        "Could not move the thread's tasks.",
        Effect.gen(function* () {
          const passedOn = yield* leave(sql`${linked} AND ${left}`, joined);
          const released = yield* sql`
            UPDATE project_todos SET ${reopened(now)} WHERE status = 'doing' AND ${linked} AND ${left}
            RETURNING ${columns}
          `;
          const unlinked = yield* sql`
            UPDATE project_todos SET thread_id = NULL WHERE ${linked} AND ${foreign}
            RETURNING ${columns}
          `;
          const resumed = yield* sql`
            UPDATE project_todos SET status = 'doing', status_at = ${now}
            WHERE ${linked} AND ${gaveBack}
            RETURNING ${columns}
          `;
          return [...passedOn, ...released, ...unlinked, ...resumed];
        }).pipe(sql.withTransaction),
      );
    },
  );

  const holders: ProjectTodos["Service"]["holders"] = sql<{ threadId: ThreadId }>`
    SELECT todo.thread_id AS "threadId" FROM project_todos AS todo
    LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = todo.thread_id
    WHERE todo.thread_id IS NOT NULL AND (todo.status <> 'done' OR thread.thread_id IS NULL
      OR thread.deleted_at IS NOT NULL OR thread.project_id <> todo.project_id)
    UNION SELECT value ->> 'threadId' FROM project_todos, json_each(others)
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
    undo,
    reconcile,
    leaveOut,
    holders,
  });
});

export const layer = Layer.effect(ProjectTodos, make);
