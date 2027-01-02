import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { TodoContextRecord } from "@t3tools/contracts/composerContext";
import {
  type Todo,
  TODO_COMPLETED_LIMIT_MAX,
  type TodoListInput,
  type TodoListResult,
  type TodoStatus,
  type TodoThread,
} from "@t3tools/contracts/todo";
import { todoContextRecord } from "@t3tools/shared/composerContextReferences";
import { threadIsAtWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentThreadShell } from "./state/models.ts";
import {
  resolveThreadListRowStatus,
  resolveThreadListStatus,
  type ThreadListStatus,
} from "./state/threadStatus.ts";

/** What a list says of its rows, without the count of the open ones, which are all sent. */
export type TodoRows = Omit<TodoListResult, "openCount" | "awayOn">;

export type TodoRefusal = "other-project" | "question";

/** What a task's thread is at, in the order in which one of several speaks for them all. */
const STATES = ["approval", "input", "action", "working", "failed", "limited", "idle"] as const;
export type TodoThreadState = (typeof STATES)[number];
export const todoAsksUser = (
  state: TodoThreadState | ThreadListStatus | null | undefined,
): state is "approval" | "input" | "action" =>
  state === "approval" || state === "input" || state === "action";

export interface TodoActivity {
  readonly threads: ReadonlyArray<TodoThread & { readonly state: TodoThreadState }>;
  /** For them all: that one waits for the user, or else that one is at work, or else that one failed. */
  readonly state: TodoThreadState;
}

/**
 * What the threads that are doing a task are at. They have it until it is completed or given back,
 * so Doing alone does not say that one is at work.
 */
export function todoActivity(
  todo: Pick<Todo, "status" | "threads">,
  shellOf: (thread: TodoThread) => EnvironmentThreadShell | null,
): TodoActivity | null {
  if (todo.status !== "doing" || todo.threads.length === 0) return null;
  const threads = todo.threads.map((thread) => {
    const shell = shellOf(thread);
    // This client may not be connected to its machine, and only Doing is known of it then.
    if (shell === null) return { ...thread, state: "working" as const };
    // As the thread's own row in the list, but a failure stays one once it was read: the task is
    // still there.
    const row = resolveThreadListRowStatus(shell);
    const status = row === "ready" ? resolveThreadListStatus(shell) : row;
    const state: TodoThreadState =
      todoAsksUser(status) || status === "failed" || status === "limited"
        ? status
        : threadIsAtWork(shell.source) || shell.remoteWorking === true
          ? "working"
          : "idle";
    return { ...thread, state };
  });
  return {
    threads,
    state: STATES.find((state) => threads.some((one) => one.state === state)) ?? "idle",
  };
}

/**
 * Why a task cannot go into a thread's message: it is on another project's list, or the composer
 * holds an answer to an agent's question, which carries no tasks.
 */
export function todoRefusal(
  todo: Pick<Todo, "projectId">,
  target: { readonly projectId: ProjectId | null; readonly answeringQuestion: boolean },
): TodoRefusal | null {
  if (todo.projectId !== target.projectId) return "other-project";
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

/**
 * The records of the tasks a draft holds, in the words those tasks have now. Which completion a
 * message asks to redo is the user's choice, so that stays as it was attached until the task is open.
 */
export const heldTodoRecords = (list: TodoRows, held: ReadonlyArray<TodoContextRecord>) =>
  list.todos.flatMap((todo) => {
    const record = held.find(({ todoId }) => todoId === todo.id);
    const completedAt = todo.status === "done" ? record?.completedAt : undefined;
    return record === undefined ? [] : [todoContextRecord({ ...todo, completedAt })];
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

/** How many rows a section opens with, so the rest of the card stays near, and "Show more" adds. */
export const TODO_FIRST_PAGE = 5;
export const TODO_PAGE = 100;
/** How many each section of a list shows, kept while the user goes from thread to thread. */
export const todoLimitsAtom = Atom.family((_listKey: string) =>
  Atom.make<Readonly<Record<TodoStatus, number>>>({
    todo: TODO_FIRST_PAGE,
    doing: TODO_FIRST_PAGE,
    done: TODO_FIRST_PAGE,
  }).pipe(Atom.keepAlive),
);

export interface TodoSection {
  readonly rows: ReadonlyArray<Todo>;
  readonly count: number;
  /** Rows the next "Show more" adds; 0 when there is nothing more to show. */
  readonly more: number;
  /** "Show less" would take rows away. */
  readonly less: boolean;
  /** Rows on screen only for their edit: they leave this section when it ends. */
  readonly held: ReadonlySet<Todo["id"]>;
}

/**
 * The list a page at a time. A row in `editing`, as it was when its edit began, stays where it was
 * opened until the edit ends, also once its task has moved or is no longer sent: it is extra there,
 * and counted only where it is now. Tasks in `waiting`, for the user, are on screen past their page.
 */
export function todoSections(
  list: TodoRows,
  shown: Readonly<Record<TodoStatus, number>>,
  editing: ReadonlyArray<Todo>,
  waiting: ReadonlyArray<Todo["id"]>,
): Record<TodoStatus, TodoSection> {
  const opened = new Map(editing.map((todo) => [todo.id, todo.status]));
  const sent = new Set(list.todos.map((todo) => todo.id));
  const unsent = editing.filter((todo) => !sent.has(todo.id));
  const section = (status: TodoStatus): TodoSection => {
    const own = list.todos.filter((todo) => todo.status === status);
    const all = [...unsent, ...list.todos].filter(
      (todo) => (opened.get(todo.id) ?? todo.status) === status,
    );
    const count = status === "done" ? Math.max(list.completedCount, own.length) : own.length;
    // Being edited, and among the completed ones that are yet to be sent: on screen already. One
    // that is not sent for another reason was deleted.
    const oldest = own.at(-1)?.completedAt ?? "";
    const early = unsent.filter((todo) => todo.status === "done" && todo.completedAt! <= oldest);
    /** The page is the list's own; a row kept for its edit is added to it, not counted in it. */
    const pageOf = (limit: number) => {
      const page = own.filter(
        (todo, index) => index < limit || (status === "doing" && waiting.includes(todo.id)),
      );
      return new Set(page.map((todo) => todo.id));
    };
    const rowsOf = (page: ReadonlySet<Todo["id"]>) =>
      all.filter(({ id }) => opened.has(id) || page.has(id));
    const size = (limit: number) => {
      // Only the latest completed ones are sent, and none while their section is closed.
      const coming = Math.min(limit, count, TODO_COMPLETED_LIMIT_MAX) - Math.min(limit, own.length);
      return rowsOf(pageOf(limit)).length + Math.max(0, coming - early.length);
    };
    const limit = shown[status];
    const page = pageOf(limit);
    const rows = rowsOf(page);
    return {
      rows,
      count,
      more: Math.max(0, size(limit + TODO_PAGE) - size(limit)),
      less: size(limit) > size(TODO_FIRST_PAGE),
      held: new Set(rows.flatMap(({ id }) => (page.has(id) ? [] : [id]))),
    };
  };
  return { todo: section("todo"), doing: section("doing"), done: section("done") };
}
