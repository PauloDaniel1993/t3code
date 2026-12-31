import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type Todo,
  TODO_COMPLETED_LIMIT_MAX,
  type TodoListResult,
  type TodoStatus,
} from "@t3tools/contracts/todo";

export type TodoRefusal = "other-project" | "other-thread" | "question";

/**
 * Why a task cannot go into a thread's message: it is on another project's list, another thread
 * is doing it and has to give it back first, or the composer holds an answer to an agent's
 * question, which carries no tasks.
 */
export function todoRefusal(
  todo: Pick<Todo, "projectId" | "status" | "threadId">,
  target: {
    readonly projectId: ProjectId | null;
    readonly threadId: ThreadId | null;
    readonly answeringQuestion: boolean;
  },
): TodoRefusal | null {
  if (todo.projectId !== target.projectId) return "other-project";
  if (todo.status === "doing" && todo.threadId !== undefined && todo.threadId !== target.threadId) {
    return "other-thread";
  }
  return target.answeringQuestion ? "question" : null;
}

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
    const rows = all.filter((todo, index) => index < shown.open || opened.has(todo.id));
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
