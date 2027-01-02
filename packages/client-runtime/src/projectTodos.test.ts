import { EnvironmentId, ProjectId, ThreadId, TodoId } from "@t3tools/contracts/baseSchemas";
import {
  type Todo,
  TODO_COMPLETED_LIMIT_MAX,
  type TodoStatus,
  type TodoThread,
} from "@t3tools/contracts/todo";
import { todoContextRecord } from "@t3tools/shared/composerContextReferences";
import { expect, it } from "vite-plus/test";

import {
  heldTodoRecords,
  sentTodosInput,
  TODO_PAGE,
  todoActivity,
  todoRefusal,
  todoSections,
} from "./projectTodos.ts";

const app = ProjectId.make("project-app");
const [a, b, c] = ["a", "b", "c"].map((id) => ({
  environmentId: EnvironmentId.make(`machine-${id}`),
  threadId: ThreadId.make(`thread-${id}`),
})) as [TodoThread, TodoThread, TodoThread];
const task = (id: string, status: TodoStatus, ...threads: ReadonlyArray<TodoThread>): Todo => ({
  id: TodoId.make(id),
  projectId: app,
  text: id,
  status,
  threads,
  createdAt: "2026-12-31T10:00:00.000Z",
});

it("refuses a task from another project, or in an answer", () => {
  const target = { projectId: app, answeringQuestion: false };
  expect(todoRefusal({ projectId: app }, target)).toBeNull();
  expect(todoRefusal({ projectId: app }, { ...target, projectId: null })).toBe("other-project");
  expect(todoRefusal({ projectId: app }, { ...target, answeringQuestion: true })).toBe("question");
});

it("says of a task in several threads what the busiest of them is at", () => {
  const doing = task("a", "doing", a, b, c);
  const stopped = { runtime: null, source: { status: "completed" } };
  const running = { runtime: null, source: { status: "running", activityRunStatus: "running" } };
  const asks = { ...running, hasPendingUserInput: true };
  const at = (...shells: ReadonlyArray<object | null>) => {
    const activity = todoActivity(
      doing,
      (thread) => shells[doing.threads.indexOf(thread)] as never,
    )!;
    expect(activity.threads.map(({ threadId }) => threadId)).toEqual(
      doing.threads.map(({ threadId }) => threadId),
    );
    return [...activity.threads.map(({ state }) => state), activity.state].join(" ");
  };
  expect(at(stopped, stopped, stopped)).toBe("idle idle idle idle");
  expect(at(stopped, running, stopped)).toBe("idle working idle working");
  // One that waits for the user comes first.
  expect(at(stopped, running, asks)).toBe("idle working input input");
  // An agent of its own is at work on another machine, and a machine this client is not connected
  // to says nothing.
  expect(at({ ...stopped, remoteWorking: true }, null, stopped)).toBe(
    "working working idle working",
  );
  // One that failed or ran out of its limit is not one that just stopped. Read, a failure leaves the
  // sidebar, and not the task it left behind.
  const failed = { ...stopped, runtime: { status: "failed" } };
  const limited = { ...stopped, runtime: { status: "failed", lastErrorClass: "usage_limit" } };
  const latestRun = { status: "failed", completedAt: "2026-12-31T10:00:00.000Z" };
  const read = { ...failed, latestRun, lastVisitedAt: "2026-12-31T11:00:00.000Z" };
  expect(at(stopped, limited, read)).toBe("idle limited failed failed");
  expect(at(failed, running, stopped)).toBe("failed working idle working");
  // Stopped, with a queued message held until the user sends it, or a dev server left running.
  const held = { ...stopped, source: { status: "interrupted", handoffBlocked: true } };
  const server = { ...stopped.source, pendingBackgroundTasks: [{ kind: "command" }] };
  const subagent = { ...stopped.source, pendingBackgroundTasks: [{ kind: "subagent" }] };
  expect(at(held, { ...stopped, source: server }, { ...stopped, source: subagent })).toBe(
    "idle idle working working",
  );
  expect(todoActivity(task("a", "done", a), () => null)).toBeNull();
});

it("gives a draft's tasks the words they have now, and asks for each once", () => {
  const mine = task("a", "doing", a);
  const old = { ...task("c", "done"), completedAt: "2026-12-31T11:00:00.000Z" };
  const chip = todoContextRecord;
  // Finished since it was attached, once or once more: its draft keeps asking for what the user
  // attached, whatever else the list says of it now.
  const reworded = { ...old, text: "c, reworded" };
  for (const attached of [
    chip(task("c", "todo")),
    chip({ ...old, completedAt: "2026-12-31T10:30:00.000Z" }),
  ]) {
    const [held] = heldTodoRecords({ todos: [reworded, mine], completedCount: 1 }, [attached]);
    expect(held).toEqual(chip({ ...reworded, completedAt: attached.completedAt }));
  }
  // Open again, there is nothing to redo.
  const again = task("c", "todo");
  const reopened = { todos: [again, mine], completedCount: 0 };
  expect(heldTodoRecords(reopened, [chip(old)])).toEqual([chip(again)]);
  expect(sentTodosInput(app, [chip(old), chip(mine), chip(old)])).toEqual({
    projectId: app,
    todoIds: [mine.id, old.id],
  });
});

it("pages the sections and keeps a row being edited where it was opened", () => {
  const open = Array.from({ length: TODO_PAGE + 5 }, (_, index) => task(`open-${index}`, "todo"));
  const doing = task("doing", "doing", a);
  const shown = { todo: TODO_PAGE, doing: TODO_PAGE, done: TODO_PAGE };
  const sections = todoSections({ todos: [...open, doing], completedCount: 150 }, shown, [], []);
  expect(sections.todo).toMatchObject({ count: TODO_PAGE + 5, more: 5, less: true });
  expect(sections.todo.rows).toHaveLength(TODO_PAGE);
  expect(sections.doing.rows).toEqual([doing]);
  // Completed tasks were not asked for, but their count and the next page are known.
  expect(sections.done).toMatchObject({ rows: [], count: 150, more: 50, less: true });

  // Fewer are asked for now, and the longer list is still the one that is here.
  const finishedOnes = Array.from({ length: 9 }, (_, index) => task(`done-${index}`, "done"));
  const fewer = { todos: finishedOnes, completedCount: 9 };
  expect(todoSections(fewer, { ...shown, done: 5 }, [], []).done).toMatchObject({
    rows: finishedOnes.slice(0, 5),
    count: 9,
    more: 4,
    less: false,
  });
  // No more than that many are ever sent.
  const most = { ...shown, done: TODO_COMPLETED_LIMIT_MAX - 10 };
  const endless = { todos: finishedOnes, completedCount: TODO_COMPLETED_LIMIT_MAX + 50 };
  expect(todoSections(endless, most, [], []).done.more).toBe(10);

  // One whose thread waits for the user is on screen past its page, where it was.
  const stopped = Array.from({ length: 3 }, (_, index) => task(`doing-${index}`, "doing"));
  const asks = todoSections(
    { todos: stopped, completedCount: 0 },
    { ...shown, doing: 1 },
    [],
    [stopped[2]!.id],
  );
  expect(asks.doing).toMatchObject({ rows: [stopped[0], stopped[2]], count: 3, more: 1 });
  // It is not counted as one of those the next page adds, or as one that "Show less" takes away.
  const busy = Array.from({ length: 150 }, (_, index) => task(`busy-${index}`, "doing"));
  const long = { todos: busy, completedCount: 0 };
  const paged = (doing: number, asking: ReadonlyArray<number>) =>
    todoSections(
      long,
      { ...shown, doing },
      [],
      asking.map((index) => busy[index]!.id),
    ).doing;
  expect(paged(5, [7, 120])).toMatchObject({ more: TODO_PAGE - 1, less: false });
  expect(paged(5 + TODO_PAGE, [7, 120])).toMatchObject({ more: 44, less: true });
  const six = { todos: busy.slice(0, 6), completedCount: 0 };
  const whole = todoSections(six, { ...shown, doing: 105 }, [], [busy[5]!.id]).doing;
  expect(whole).toMatchObject({ more: 0, less: false });

  // The agent finished the task while the user was rewording it, and Complete is closed.
  const finished = todoSections({ todos: open, completedCount: 151 }, shown, [doing], []);
  expect(finished.doing.rows).toEqual([doing]);
  expect(finished.doing.held).toEqual(new Set([doing.id]));
  // It is counted once, where it is now, although the closed section's rows are not sent.
  expect([finished.doing.count, finished.done.count]).toEqual([0, 151]);
  // One deleted elsewhere during its edit is counted nowhere.
  const deleted = todoSections({ todos: open, completedCount: 150 }, shown, [doing], []);
  expect(deleted.doing.rows).toEqual([doing]);
  expect([deleted.doing.count, deleted.done.count]).toEqual([0, 150]);
  // Its editor takes no place on the page: the hundredth task stays on screen.
  const gone = task("gone", "todo");
  const full = todoSections(
    { todos: open.slice(0, TODO_PAGE), completedCount: 0 },
    shown,
    [gone],
    [],
  );
  expect(full.todo.rows).toEqual([gone, ...open.slice(0, TODO_PAGE)]);
  expect(full.todo).toMatchObject({ count: TODO_PAGE, more: 0 });
  // While the list still sends it, the live row is used, in the section the edit began in.
  const live = { ...doing, text: "reworded", status: "done" as const };
  const moved = todoSections({ todos: [live], completedCount: 1 }, shown, [doing], []);
  expect(moved.doing.rows).toEqual([live]);
  // It is counted in Complete only.
  expect([moved.doing.count, moved.done.count]).toEqual([0, 1]);

  // Two rows are being edited, and a new task pushes the last one off the first page.
  const [first, last] = [open[0]!, open[TODO_PAGE - 1]!];
  const pushed = todoSections(
    { todos: [task("new", "todo"), ...open], completedCount: 0 },
    shown,
    [first, last],
    [],
  );
  expect(pushed.todo.rows).toHaveLength(TODO_PAGE + 1);
  expect(pushed.todo.rows.at(-1)).toEqual(last);
  expect(pushed.todo.held).toEqual(new Set([last.id]));
  // One that is on screen for its edit is not promised once more, whether the list sends it or not.
  const edits = (
    status: "todo" | "done",
    listed: number,
    edited = 5,
    was = status,
    at = "2026-12-07",
  ) => {
    const all = Array.from({ length: 6 }, (_, index) => ({
      ...task(`${status}-${index}`, status),
      ...(status === "done" ? { completedAt: `2026-12-0${6 - index}` } : {}),
    }));
    const completedCount = status === "done" ? 6 : 0;
    const list = { todos: all.slice(0, listed), completedCount };
    const row = all[edited] ?? { ...task("deleted", was), completedAt: at };
    return todoSections(list, { todo: 5, doing: 5, done: 5 }, [row], [])[status];
  };
  for (const section of [edits("todo", 6), edits("done", 6), edits("done", 5)]) {
    expect(section.rows).toHaveLength(6);
    expect(section).toMatchObject({ count: 6, more: 0, less: false });
  }
  // One that was deleted while it was being edited is none of those that are yet to be sent.
  for (const was of ["todo", "done"] as const) expect(edits("done", 5, -1, was).more).toBe(1);
  // If it was older than all that are here, only one sent past the page tells it from those.
  const older = "2026-11-30";
  expect([5, 6].map((sent) => edits("done", sent, -1, "done", older).more)).toEqual([0, 1]);
});
