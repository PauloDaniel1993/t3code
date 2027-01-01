import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TodoContextRecord } from "@t3tools/contracts/composerContext";
import {
  type Todo,
  TODO_COMPLETED_LIMIT_MAX,
  type TodoListInput,
  type TodoListResult,
  type TodoStatus,
} from "@t3tools/contracts/todo";
import { todoContextRecord } from "@t3tools/shared/composerContextReferences";
import { threadIsAtWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentThreadShell } from "./state/models.ts";

export type TodoRefusal = "other-project" | "other-thread" | "queued" | "question";

/**
 * Whether a thread keeps the tasks it is doing: one that stopped gives them to the next message
 * that carries them. A list of threads that is `live` leaves out only threads that settled long
 * ago; before that, one that is missing may be at work.
 */
export const keepsTodos = (
  shell: Pick<EnvironmentThreadShell, "remoteWorking" | "source"> | null,
  live: boolean,
) => (shell === null ? !live : shell.remoteWorking === true || threadIsAtWork(shell.source));

/**
 * Why a task cannot go into a thread's message: it is on another project's list, another thread
 * is at work with it or has it in its queue, or the composer holds an answer to an agent's
 * question, which carries no tasks.
 */
export function todoRefusal(
  todo: Pick<Todo, "projectId" | "status" | "threadId" | "queuedIn">,
  target: {
    readonly projectId: ProjectId | null;
    readonly threadId: ThreadId | null;
    readonly answeringQuestion: boolean;
  },
  keeps: (threadId: ThreadId) => boolean,
): TodoRefusal | null {
  if (todo.projectId !== target.projectId) return "other-project";
  const kept = (holder: ThreadId | undefined) =>
    holder !== undefined && holder !== target.threadId && keeps(holder);
  if (todo.status === "doing" && kept(todo.threadId)) return "other-thread";
  if (kept(todo.queuedIn)) return "queued";
  return target.answeringQuestion ? "question" : null;
}

/** The ids of a message's tasks, each once and in one order, so two askers ask the same. */
export const sentTodoIds = (sent: ReadonlyArray<{ readonly todoId: Todo["id"] }>) =>
  [...new Set(sent.map((record) => record.todoId))].sort();

/** Asks for a message's tasks alone, as they are now, however long ago each was completed. */
export const sentTodosInput = (
  projectId: ProjectId,
  sent: ReadonlyArray<{ readonly todoId: Todo["id"] }>,
): TodoListInput => ({ projectId, todoIds: sentTodoIds(sent) });

export interface UnsendableTodo {
  readonly reason: "other-thread" | "queued" | "deleted" | "finished" | "reworded" | "unchecked";
  /** The task's words as they are now, or as they were sent for one that is gone or unread. */
  readonly text: string;
  /** The thread that is doing it or has it in its queue. */
  readonly holder?: ThreadId;
  /** For one that was finished since it was attached: the record that asks to redo it. */
  readonly redo?: TodoContextRecord;
}

/**
 * The first of a message's tasks that must not go as it is, or that got no answer in time.
 * `sentTo` has the threads this message already went to for other models: one may be doing it.
 * The thread a `sideChat` is opened from goes on with its tasks, so it keeps them when stopped.
 */
export function unsendableTodo(
  sent: ReadonlyArray<Pick<TodoContextRecord, "todoId" | "text" | "completedAt">>,
  threadId: ThreadId | null,
  tasks: {
    readonly read: () => TodoListResult | null;
    readonly wait: () => Promise<TodoListResult | null>;
  },
  keeps: (threadId: ThreadId) => boolean,
  {
    sentTo = new Set(),
    sideChat = false,
  }: { readonly sentTo?: ReadonlySet<ThreadId> | undefined; readonly sideChat?: boolean } = {},
): UnsendableTodo | null | Promise<UnsendableTodo | null> {
  const judge = (list: TodoListResult | null): UnsendableTodo | null => {
    // Sent unchecked, it could tell an agent to do deleted, reworded or taken work.
    if (list === null) return { reason: "unchecked", text: sent[0]!.text };
    for (const record of sent) {
      const todo = list.todos.find((candidate) => candidate.id === record.todoId);
      if (todo === undefined) return { reason: "deleted", text: record.text };
      const refusal = todoRefusal(
        todo,
        {
          projectId: todo.projectId,
          threadId: sideChat ? null : threadId,
          answeringQuestion: false,
        },
        (id) => id === threadId || (!sentTo.has(id) && keeps(id)),
      );
      if (refusal !== null) {
        const queued = refusal === "queued";
        const holder = queued ? todo.queuedIn : todo.threadId;
        return {
          reason: queued ? "queued" : "other-thread",
          text: todo.text,
          ...(holder === undefined ? {} : { holder }),
        };
      }
      // Nobody asked for finished work to be redone, unless the message says it knew.
      if (todo.status === "done" && todo.completedAt !== record.completedAt) {
        return { reason: "finished", text: todo.text, redo: todoContextRecord(todo) };
      }
      // The agent would be told to do words the list no longer has.
      if (todo.text !== record.text) return { reason: "reworded", text: todo.text };
    }
    return null;
  };
  if (sent.length === 0) return null;
  const now = tasks.read();
  return now === null ? tasks.wait().then(judge) : judge(now);
}

/**
 * A message's tasks as they are now, for `unsendableTodo`, from the subscription its draft
 * follows. A failed subscription keeps its last answer, which is no longer the list as it is: it
 * is asked again, and the wait ends without an answer if it fails again or takes `timeout`.
 */
export const liveTodos = (
  registry: AtomRegistry.AtomRegistry,
  tasks: Atom.Atom<AsyncResult.AsyncResult<TodoListResult, unknown>>,
  timeout: Duration.Input = "3 seconds",
) => ({
  read: () => {
    const now = registry.get(tasks);
    return AsyncResult.isSuccess(now) ? now.value : null;
  },
  wait: () =>
    Effect.runPromise(
      Effect.callback<TodoListResult | null>((resume) => {
        if (AsyncResult.isFailure(registry.get(tasks))) registry.refresh(tasks);
        let stopped = false;
        let stop = () => {
          stopped = true;
        };
        const cancel = registry.subscribe(
          tasks,
          (now) => {
            // A failure that is still waiting is the subscription being asked again.
            const settled =
              AsyncResult.isSuccess(now) || (AsyncResult.isFailure(now) && !now.waiting);
            if (stopped || !settled) return;
            stop();
            resume(Effect.succeed(AsyncResult.isSuccess(now) ? now.value : null));
          },
          { immediate: true },
        );
        // The first value comes during `subscribe`, before there is anything to cancel.
        if (stopped) cancel();
        stop = () => {
          stopped = true;
          cancel();
        };
        return Effect.sync(() => stop());
      }).pipe(
        Effect.timeout(timeout),
        Effect.orElseSucceed(() => null),
      ),
    ),
});

/**
 * The records of the tasks a draft holds, in the words those tasks have now. Which completion a
 * message asks to redo is the user's choice, so that stays as it was attached until the task is open.
 */
export const heldTodoRecords = (list: TodoListResult, held: ReadonlyArray<TodoContextRecord>) =>
  list.todos.flatMap((todo) => {
    const record = held.find(({ todoId }) => todoId === todo.id);
    const completedAt = todo.status === "done" ? record?.completedAt : undefined;
    return record ? [todoContextRecord({ ...todo, completedAt })] : [];
  });

/**
 * Unsaved work in a task list, kept outside any component so it survives the list leaving the
 * screen and a row moving between sections: each field's text and its save by its owner key,
 * and each list's rows that are being edited, as they were when the edit began.
 */
export const todoFieldAtom = Atom.family((_ownerKey: string) =>
  Atom.make<{ readonly text: string | null; readonly saving: boolean }>({
    text: null,
    saving: false,
  }).pipe(Atom.keepAlive),
);
export const todoEditingRowsAtom = Atom.family((_listKey: string) =>
  Atom.make<ReadonlyArray<Todo>>([]).pipe(Atom.keepAlive),
);

/** How many more rows one "Show more" brings in. */
export const TODO_PAGE = 100;

export interface TodoSection {
  readonly rows: ReadonlyArray<Todo>;
  readonly count: number;
  /** Rows the next "Show more" adds; 0 when there is nothing more to show. */
  readonly more: number;
  /** Rows on screen only for their edit: they leave this section when it ends. */
  readonly held: ReadonlySet<Todo["id"]>;
}

/**
 * The list as its three sections show it, a page at a time. `editing` holds the rows being
 * reworded, as they were when each edit began: such a row stays on screen where it was opened
 * until its edit ends, even if the task has moved, left the page or is no longer sent. It is
 * extra there: every count is the list's own, so a task is counted once, where it is now.
 */
export function todoSections(
  list: TodoListResult,
  shown: { readonly open: number; readonly completed: number },
  editing: ReadonlyArray<Todo>,
): Record<TodoStatus, TodoSection> {
  const opened = new Map(editing.map((todo) => [todo.id, todo.status]));
  const sent = new Set(list.todos.map((todo) => todo.id));
  const todos = [...editing.filter((todo) => !sent.has(todo.id)), ...list.todos];
  const inSection = (status: TodoStatus) =>
    todos.filter((todo) => (opened.get(todo.id) ?? todo.status) === status);
  // What each section shows with no edit open: a row missing from it is there for its edit only.
  const settled = editing.length === 0 ? null : todoSections(list, shown, []);
  const held = (status: TodoStatus, rows: ReadonlyArray<Todo>) =>
    new Set(
      settled === null
        ? []
        : rows.flatMap(({ id }) => (settled[status].rows.some((row) => row.id === id) ? [] : [id])),
    );
  const open = (status: TodoStatus): TodoSection => {
    const all = inSection(status);
    // The page is the list's own; a row kept for its edit is added to it, not counted in it.
    const rows = all.filter((todo, index) =>
      settled === null
        ? index < shown.open
        : opened.has(todo.id) || settled[status].rows.some((row) => row.id === todo.id),
    );
    return {
      rows,
      count: settled?.[status].count ?? all.length,
      more: settled?.[status].more ?? Math.max(0, Math.min(TODO_PAGE, all.length - shown.open)),
      held: held(status, rows),
    };
  };
  const done = inSection("done");
  const completed = list.completedCount;
  return {
    todo: open("todo"),
    doing: open("doing"),
    done: {
      rows: done,
      count: settled?.done.count ?? Math.max(completed, done.length),
      more:
        settled?.done.more ??
        Math.max(
          0,
          Math.min(TODO_PAGE, completed - done.length, TODO_COMPLETED_LIMIT_MAX - shown.completed),
        ),
      held: held("done", done),
    },
  };
}
