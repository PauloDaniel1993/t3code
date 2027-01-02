import { ProjectId, ThreadId, TodoId } from "@t3tools/contracts/baseSchemas";
import { type Todo, TODO_COMPLETED_LIMIT_MAX, type TodoStatus } from "@t3tools/contracts/todo";
import { todoContextRecord } from "@t3tools/shared/composerContextReferences";
import { expect, it } from "vite-plus/test";

import {
  heldTodoRecords,
  keepsTodos,
  sentTodosInput,
  TODO_PAGE,
  todoActivity,
  todoRefusal,
  todoSections,
} from "./projectTodos.ts";

const app = ProjectId.make("project-app");
const here = ThreadId.make("thread-a");
// Every other thread is at work.
const keeps = () => true;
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
  expect(todoRefusal(task("a", "todo"), target, keeps)).toBeNull();
  expect(todoRefusal(task("a", "doing", here), target, keeps)).toBeNull();
  expect(todoRefusal(task("a", "doing", ThreadId.make("thread-b")), target, keeps)).toBe(
    "other-thread",
  );
  // A thread that has stopped gives it to the next message that carries it.
  const taken = task("a", "doing", ThreadId.make("thread-b"));
  expect(todoRefusal(taken, target, (id) => id !== taken.threadId)).toBeNull();
  // The thread that finished it has no more say.
  expect(todoRefusal(task("a", "done", taken.threadId), target, keeps)).toBeNull();
  expect(todoRefusal(task("a", "todo"), { ...target, projectId: null }, keeps)).toBe(
    "other-project",
  );
  expect(todoRefusal(task("a", "todo"), { ...target, answeringQuestion: true }, keeps)).toBe(
    "question",
  );
});

it("lets a thread keep its tasks while it is at work, or may be", () => {
  const shell = (source: object) =>
    keepsTodos({ source: { status: "completed", ...source } as never }, true);
  expect(shell({ activityRunStatus: "running" })).toBe(true);
  expect(shell({ status: "queued" })).toBe(true);
  expect(shell({ pendingBackgroundTasks: [{ kind: "subagent" }] })).toBe(true);
  // A card that asks the user something stops it, like a question in words. To approve a command is
  // part of the work, and so is a question that the agent does not wait for.
  const asks = (kind: string, blocking?: boolean) =>
    shell({ activityRunStatus: "running", pendingRuntimeRequest: { kind, blocking } });
  expect(asks("user_input")).toBe(false);
  expect(asks("user_input", false)).toBe(true);
  expect(asks("command")).toBe(true);
  // Not in the list of threads: until that is live it may be one at work, after it settled long ago.
  expect(keepsTodos(null, false)).toBe(true);
  expect(keepsTodos(null, true)).toBe(false);
  // Stopped, with a queued message held until the user sends it, or a dev server left running.
  expect(shell({ status: "interrupted", handoffBlocked: true })).toBe(false);
  expect(shell({ pendingBackgroundTasks: [{ kind: "command" }] })).toBe(false);
});

it("says of a task sent to several models what the busiest of its threads is at", () => {
  const [a, b, c] = ["thread-a", "thread-b", "thread-c"].map((id) => ThreadId.make(id));
  const shared = { ...task("a", "doing", a), otherThreadIds: [b!, c!] };
  const stopped = { runtime: null, source: { status: "completed" } };
  const running = { runtime: null, source: { status: "running", activityRunStatus: "running" } };
  const asks = {
    runtime: null,
    hasPendingUserInput: true,
    source: { ...running.source, pendingRuntimeRequest: { kind: "user_input" } },
  };
  const at = (...shells: ReadonlyArray<object | null>) =>
    todoActivity(shared, (id) => (shells[[a, b, c].indexOf(id)] ?? null) as never, true);
  const threads = (...states: ReadonlyArray<string>) =>
    states.map((state, index) => ({ threadId: [a, b, c][index], state }));
  expect(at(stopped, stopped, stopped)).toEqual({
    threads: threads("idle", "idle", "idle"),
    state: "idle",
    kept: false,
  });
  expect(at(stopped, running, stopped)).toEqual({
    threads: threads("idle", "working", "idle"),
    state: "working",
    kept: true,
  });
  // One that waits for the user comes first, and the one at work still keeps the task.
  expect(at(stopped, running, asks)).toEqual({
    threads: threads("idle", "working", "input"),
    state: "input",
    kept: true,
  });
  expect(at({ ...stopped, remoteWorking: true })).toMatchObject({ state: "working" });
  // One that failed or ran out of its limit is not one that just stopped, and nobody is at work.
  const failed = { ...stopped, runtime: { status: "failed" } };
  const limited = { ...stopped, runtime: { status: "failed", lastErrorClass: "usage_limit" } };
  expect(at(stopped, limited, failed)).toEqual({
    threads: threads("idle", "limited", "failed"),
    state: "failed",
    kept: false,
  });
  expect(at(stopped, limited)).toMatchObject({ state: "limited" });
  expect(at(failed, running)).toMatchObject({ state: "working" });
  // Its turn failed while a subagent of it is still listed: the sidebar says so, and the task too.
  const left = { ...stopped.source, pendingBackgroundTasks: [{ kind: "subagent" }] };
  expect(at({ ...failed, source: left })).toMatchObject({ state: "failed", kept: true });
  // Read, a failure leaves the sidebar, and not the task it left behind.
  const latestRun = { status: "failed", completedAt: "2026-12-31T10:00:00.000Z" };
  const lastVisitedAt = "2026-12-31T11:00:00.000Z";
  expect(at({ ...failed, latestRun, lastVisitedAt })).toMatchObject({ state: "failed" });
  // Its turn ended on tool calls that were blocked, which the user has yet to see.
  const denied = { ...stopped, source: { ...stopped.source, latestRunPermissionDenied: true } };
  expect(at({ ...denied, latestRun })).toMatchObject({ state: "action" });
  expect(at({ ...denied, latestRun, lastVisitedAt })).toMatchObject({ state: "idle" });
  expect(todoActivity({ ...shared, status: "done" }, () => null, true)).toBeNull();
  // It is refused to other threads while one of them is at work, and never to one of them.
  const target = { projectId: app, threadId: here, answeringQuestion: false };
  const held = { ...task("a", "doing", b), otherThreadIds: [c!] };
  expect(todoRefusal(held, target, (id) => id === c)).toBe("other-thread");
  expect(todoRefusal(held, target, () => false)).toBeNull();
  expect(todoRefusal({ ...held, otherThreadIds: [c!, here] }, target, keeps)).toBeNull();
});

it("gives a draft's tasks the words they have now, and asks for each once", () => {
  const mine = task("a", "doing", here);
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
  // Put back for the models that failed, it stays part of that send.
  const shared = { ...chip(mine), shared: "send" };
  expect(heldTodoRecords({ todos: [mine], completedCount: 0 }, [shared])).toEqual([shared]);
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
  const doing = task("doing", "doing", here);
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
  const stopped = Array.from({ length: 3 }, (_, index) =>
    task(`doing-${index}`, "doing", ThreadId.make(`thread-${index}`)),
  );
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
