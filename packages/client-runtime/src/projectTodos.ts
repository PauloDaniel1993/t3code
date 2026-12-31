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
}

/**
 * The list as its three sections show it. Open tasks all arrive and are revealed a page at a
 * time; completed ones are asked for a page at a time. `editing` is the row the user is
 * rewording: it stays in the section it was opened in until the edit ends, even if the task has
 * moved or is no longer sent, so the text being typed is never dropped.
 */
export function todoSections(
  list: TodoListResult,
  shown: { readonly open: number; readonly completed: number },
  editing: Todo | null,
): Record<TodoStatus, TodoSection> {
  const held =
    editing && list.todos.find((todo) => todo.id === editing.id)?.status !== editing.status
      ? editing
      : null;
  const todos = held ? [held, ...list.todos.filter((todo) => todo.id !== held.id)] : list.todos;
  const open = (status: TodoStatus): TodoSection => {
    const all = todos.filter((todo) => todo.status === status);
    return {
      rows: all.slice(0, shown.open),
      count: all.length,
      more: Math.max(0, Math.min(TODO_PAGE, all.length - shown.open)),
    };
  };
  const done = todos.filter((todo) => todo.status === "done");
  return {
    todo: open("todo"),
    doing: open("doing"),
    done: {
      rows: done,
      count: Math.max(list.completedCount, done.length),
      more: Math.max(
        0,
        Math.min(
          TODO_PAGE,
          list.completedCount - done.length,
          TODO_COMPLETED_LIMIT_MAX - shown.completed,
        ),
      ),
    },
  };
}
