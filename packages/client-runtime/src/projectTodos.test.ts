import { ProjectId, ThreadId, TodoId } from "@t3tools/contracts/baseSchemas";
import type { Todo, TodoStatus } from "@t3tools/contracts/todo";
import { expect, it } from "vite-plus/test";

import { TODO_PAGE, todoRefusal, todoSections } from "./projectTodos.ts";

const app = ProjectId.make("project-app");
const here = ThreadId.make("thread-a");
const task = (id: string, status: TodoStatus, threadId?: ThreadId): Todo => ({
  id: TodoId.make(id),
  projectId: app,
  text: id,
  status,
  ...(threadId ? { threadId } : {}),
  createdAt: "2026-12-31T10:00:00.000Z",
});

it("refuses a task from another project, held by another thread, or in an answer", () => {
  const target = { projectId: app, threadId: here, answeringQuestion: false };
  expect(todoRefusal(task("a", "todo"), target)).toBeNull();
  expect(todoRefusal(task("a", "doing", here), target)).toBeNull();
  expect(todoRefusal(task("a", "doing", ThreadId.make("thread-b")), target)).toBe("other-thread");
  expect(todoRefusal(task("a", "todo"), { ...target, projectId: null })).toBe("other-project");
  expect(todoRefusal(task("a", "todo"), { ...target, answeringQuestion: true })).toBe("question");
});

it("pages the sections and keeps a row being edited where it was opened", () => {
  const open = Array.from({ length: TODO_PAGE + 5 }, (_, index) => task(`open-${index}`, "todo"));
  const doing = task("doing", "doing", here);
  const shown = { open: TODO_PAGE, completed: TODO_PAGE };
  const sections = todoSections({ todos: [...open, doing], completedCount: 150 }, shown, []);
  expect(sections.todo).toMatchObject({ count: TODO_PAGE + 5, more: 5 });
  expect(sections.todo.rows).toHaveLength(TODO_PAGE);
  expect(sections.doing.rows).toEqual([doing]);
  // Completed tasks were not asked for, but their count and the next page are known.
  expect(sections.done).toEqual({ rows: [], count: 150, more: TODO_PAGE, held: new Set() });

  // The agent finished the task while the user was rewording it, and Complete is closed.
  const finished = todoSections({ todos: open, completedCount: 151 }, shown, [doing]);
  expect(finished.doing.rows).toEqual([doing]);
  expect(finished.doing.held).toEqual(new Set([doing.id]));
  // It is counted once, where it is now, although the closed section's rows are not sent.
  expect([finished.doing.count, finished.done.count]).toEqual([0, 151]);
  // One deleted elsewhere during its edit is counted nowhere.
  const deleted = todoSections({ todos: open, completedCount: 150 }, shown, [doing]);
  expect(deleted.doing.rows).toEqual([doing]);
  expect([deleted.doing.count, deleted.done.count]).toEqual([0, 150]);
  // While the list still sends it, the live row is used, in the section the edit began in.
  const live = { ...doing, text: "reworded", status: "done" as const };
  const moved = todoSections({ todos: [live], completedCount: 1 }, shown, [doing]);
  expect(moved.doing.rows).toEqual([live]);
  // It is counted in Complete only.
  expect([moved.doing.count, moved.done.count]).toEqual([0, 1]);

  // Two rows are being edited, and a new task pushes the last one off the first page.
  const [first, last] = [open[0]!, open[TODO_PAGE - 1]!];
  const pushed = todoSections({ todos: [task("new", "todo"), ...open], completedCount: 0 }, shown, [
    first,
    last,
  ]);
  expect(pushed.todo.rows).toHaveLength(TODO_PAGE + 1);
  expect(pushed.todo.rows.at(-1)).toEqual(last);
  expect(pushed.todo.held).toEqual(new Set([last.id]));
});
