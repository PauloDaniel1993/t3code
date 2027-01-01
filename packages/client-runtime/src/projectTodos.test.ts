import { ProjectId, ThreadId, TodoId } from "@t3tools/contracts/baseSchemas";
import type { Todo, TodoListResult, TodoStatus } from "@t3tools/contracts/todo";
import { todoContextRecord } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import {
  heldTodoRecords,
  keepsTodos,
  liveTodos,
  sentTodosInput,
  TODO_PAGE,
  todoRefusal,
  todoSections,
  unsendableTodo,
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
  // So does one that only has it in its queue. Its own thread may add it to another message.
  const waiting = { ...task("a", "todo"), queuedIn: taken.threadId };
  expect(todoRefusal(waiting, target, keeps)).toBe("queued");
  expect(todoRefusal(waiting, target, () => false)).toBeNull();
  expect(todoRefusal({ ...waiting, queuedIn: here }, target, keeps)).toBeNull();
  // Also when it is still shown with a thread that stopped, or as finished.
  const stopped = task("a", "doing", ThreadId.make("thread-c"));
  for (const shown of [stopped, { ...stopped, status: "done" as const }]) {
    const next = { ...shown, queuedIn: taken.threadId };
    expect(todoRefusal(next, target, (id) => id !== stopped.threadId)).toBe("queued");
  }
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
  const shell = (source: object, remoteWorking = false) =>
    keepsTodos({ remoteWorking, source: { status: "completed", ...source } as never }, true);
  expect(shell({ activityRunStatus: "running" })).toBe(true);
  expect(shell({ status: "queued" })).toBe(true);
  expect(shell({ pendingBackgroundTasks: [{ kind: "subagent" }] })).toBe(true);
  expect(shell({}, true)).toBe(true);
  // Not in the list of threads: until that is live it may be one at work, after it settled long ago.
  expect(keepsTodos(null, false)).toBe(true);
  expect(keepsTodos(null, true)).toBe(false);
  // Stopped, with a queued message held until the user sends it, or a dev server left running.
  expect(shell({ status: "interrupted", handoffBlocked: true })).toBe(false);
  expect(shell({ pendingBackgroundTasks: [{ kind: "command" }] })).toBe(false);
});

it("refuses to send a task another thread is doing, or one that was deleted", async () => {
  const mine = task("a", "doing", here);
  const taken = task("b", "doing", ThreadId.make("thread-b"));
  const old = { ...task("c", "done"), completedAt: "2026-12-31T11:00:00.000Z" };
  const waits = { ...task("d", "todo"), queuedIn: taken.threadId };
  const chip = todoContextRecord;
  // The message's tasks as they are now: one that is not among them is gone.
  const known = (...todos: Todo[]) => ({
    read: () => ({ todos, completedCount: 150 }),
    wait: () => Promise.reject(new Error("waited for tasks that are here")),
  });
  expect(unsendableTodo([chip(taken)], here, known(taken), keeps)).toEqual({
    reason: "other-thread",
    text: "b",
    holder: taken.threadId,
  });
  expect(unsendableTodo([chip(taken)], here, known(taken), () => false)).toBeNull();
  expect(unsendableTodo([chip(mine)], here, known(mine), keeps)).toBeNull();
  expect(unsendableTodo([chip(waits)], here, known(waits), keeps)).toEqual({
    reason: "queued",
    text: "d",
    holder: taken.threadId,
  });
  // A side chat cannot take what the thread it left is doing, though that one stopped to ask.
  const idle = () => false;
  const sideChat = { sideChat: true };
  expect(unsendableTodo([chip(mine)], here, known(mine), idle, sideChat)).toMatchObject({
    reason: "other-thread",
    holder: here,
  });
  expect(unsendableTodo([chip(taken)], here, known(taken), idle, sideChat)).toBeNull();
  // A retry for a model that failed goes beside the model that got the task, but never with words
  // the list no longer has.
  const sentTo = new Set([taken.threadId!]);
  expect(unsendableTodo([chip(taken)], here, known(taken), keeps, { sentTo })).toBeNull();
  expect(unsendableTodo([chip(taken)], here, known(), keeps, { sentTo })).toMatchObject({
    reason: "deleted",
  });
  expect(unsendableTodo([chip(mine)], null, known(mine), keeps, { sentTo })).toMatchObject({
    holder: here,
  });
  // A finished task may be sent again, however many were finished after it.
  expect(unsendableTodo([chip(old)], here, known(old), keeps)).toBeNull();
  // One that was finished since it was attached, once or once more, is not redone unasked. Its
  // draft keeps asking for what the user attached, whatever else the list says of it now.
  const reworded = { ...old, text: "c, reworded" };
  for (const attached of [
    chip(task("c", "todo")),
    chip({ ...old, completedAt: "2026-12-31T10:30:00.000Z" }),
  ]) {
    const refused = unsendableTodo([attached], here, known(old), keeps);
    expect(refused).toEqual({ reason: "finished", text: "c", redo: chip(old) });
    const [held] = heldTodoRecords({ todos: [reworded, mine], completedCount: 1 }, [attached]);
    expect(held).toEqual(chip({ ...reworded, completedAt: attached.completedAt }));
  }
  // Nothing to ask for one that is open again.
  const again = { ...task("c", "todo") };
  expect(unsendableTodo([chip(old)], here, known(again), keeps)).toBeNull();
  const reopened = { todos: [again, mine], completedCount: 0 };
  expect(heldTodoRecords(reopened, [chip(old)])).toEqual([chip(again)]);
  const gone = chip(task("gone", "todo"));
  expect(unsendableTodo([chip(old), gone], here, known(old), keeps)).toEqual({
    reason: "deleted",
    text: "gone",
  });
  // A chip with words its task no longer has, as in a draft restored a moment ago: the message
  // would tell the agent to do the old ones.
  expect(
    unsendableTodo([chip(mine)], here, known({ ...mine, text: "a, reworded" }), keeps),
  ).toEqual({
    reason: "reworded",
    text: "a, reworded",
  });
  expect(sentTodosInput(app, [gone, chip(old), gone])).toEqual({
    projectId: app,
    todoIds: [old.id, gone.todoId],
  });

  // Tasks that are not here yet, as in a draft restored a moment ago, are waited for.
  const cold = (later: { todos: Todo[]; completedCount: number } | null) => ({
    read: () => null,
    wait: () => Promise.resolve(later),
  });
  expect(await unsendableTodo([gone], here, cold({ todos: [], completedCount: 0 }), keeps)).toEqual(
    {
      reason: "deleted",
      text: "gone",
    },
  );
  expect(
    await unsendableTodo([chip(mine)], here, cold({ todos: [mine], completedCount: 0 }), keeps),
  ).toBeNull();
  // No answer in time, or a failed one: the message waits for a check that worked.
  expect(await unsendableTodo([chip(mine), gone], here, cold(null), keeps)).toEqual({
    reason: "unchecked",
    text: "a",
  });

  // A message without a task never asks for anything: most sends are that message.
  const unasked = () => {
    throw new Error("asked for the tasks of a message without one");
  };
  expect(unsendableTodo([], here, { read: unasked, wait: unasked }, keeps)).toBeNull();
});

it("never checks a send against the last answer of a subscription that failed", async () => {
  const registry = AtomRegistry.make();
  const mine = task("a", "todo");
  const chip = todoContextRecord(mine);
  const answers: Array<Stream.Stream<TodoListResult, string>> = [
    Stream.succeed({ todos: [mine], completedCount: 0 }).pipe(Stream.concat(Stream.fail("lost"))),
    // The second answer takes a moment, as a server's does: asked again is not yet answered.
    Stream.fromEffect(Effect.promise(async () => ({ todos: [], completedCount: 0 }))).pipe(
      Stream.concat(Stream.never),
    ),
  ];
  const asked = Atom.make(() => answers.shift() ?? Stream.fail("lost again"));
  using _mounted = { [Symbol.dispose]: registry.mount(asked) };
  const tasks = liveTodos(registry, asked, "50 millis");
  // The subscription answered once, then broke: what it said then may no longer be so.
  expect(registry.get(asked)).toMatchObject({ _tag: "Failure" });
  expect(tasks.read()).toBeNull();
  // Asked again, the task turns out to be gone meanwhile.
  expect(await unsendableTodo([chip], here, tasks, keeps)).toEqual({
    reason: "deleted",
    text: "a",
  });
  expect(tasks.read()).toEqual({ todos: [], completedCount: 0 });

  // A subscription that keeps failing ends the wait at once, and one that says nothing in time.
  registry.refresh(asked);
  expect(registry.get(asked)).toMatchObject({ _tag: "Failure" });
  expect(await unsendableTodo([chip], here, tasks, keeps)).toEqual({
    reason: "unchecked",
    text: "a",
  });
  const silent = Atom.make(() => Stream.never as Stream.Stream<TodoListResult, string>);
  expect(
    await unsendableTodo([chip], here, liveTodos(registry, silent, "50 millis"), keeps),
  ).toEqual({
    reason: "unchecked",
    text: "a",
  });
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
  // Its editor takes no place on the page: the hundredth task stays on screen.
  const gone = task("gone", "todo");
  const full = todoSections({ todos: open.slice(0, TODO_PAGE), completedCount: 0 }, shown, [gone]);
  expect(full.todo.rows).toEqual([gone, ...open.slice(0, TODO_PAGE)]);
  expect(full.todo).toMatchObject({ count: TODO_PAGE, more: 0 });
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
