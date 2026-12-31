import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { Todo } from "@t3tools/contracts/todo";
import { todoContextRecord } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectTodos from "./ProjectTodos.ts";
import * as TodoThreadLinks from "./TodoThreadLinks.ts";

const layer = () =>
  ProjectTodos.layer.pipe(
    Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
  );

const app = ProjectId.make("project-app");
const game = ProjectId.make("project-game");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const gameThread = ThreadId.make("thread-game");

const projects = new Map([
  [threadA, app],
  [threadB, app],
  [gameThread, game],
]);
const threads: TodoThreadLinks.Threads<string> = {
  projectOf: (threadId) => Effect.succeed(projects.get(threadId) ?? null),
  waiting: () => Effect.succeed([]),
};
const handle = (event: unknown, asked = threads) =>
  TodoThreadLinks.handle(event as TodoThreadLinks.FollowedEvent, asked);

const message = (
  messageId: string,
  threadId: ThreadId,
  todos: ReadonlyArray<Todo>,
  occurredAt: DateTime.Utc,
) => ({
  type: "message.updated",
  threadId,
  occurredAt,
  payload: {
    id: MessageId.make(messageId),
    role: "user",
    context: { version: 1, records: todos.map(todoContextRecord) },
  },
});
const sent = (...input: Parameters<typeof message>) => handle(message(...input));

const discarded = (messageId: string, occurredAt: DateTime.Utc, asked = threads) =>
  handle(
    {
      type: "run.updated",
      threadId: threadA,
      occurredAt,
      payload: { userMessageId: MessageId.make(messageId), status: "cancelled", startedAt: null },
    },
    asked,
  );

const tick = TestClock.adjust("1 second").pipe(Effect.andThen(DateTime.now));

it.effect("keeps each project's list apart, for clients, agents and dragged items", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const first = yield* todos.add({ projectId: app, text: "Fix the sidebar" });
    const other = yield* todos.add({ projectId: game, text: "Balance the dragon" });
    assert.deepStrictEqual((yield* todos.list({ projectId: app })).todos, [first]);
    assert.deepStrictEqual((yield* todos.list({ projectId: game })).todos, [other]);

    const refused = yield* todos
      .complete(other.id, { threadId: threadA, projectId: app })
      .pipe(Effect.flip);
    assert.include(refused.message, "list_todos");
    // An agent edits and deletes only in its own project too.
    const agent = { threadId: threadA, projectId: app };
    const reworded = yield* todos.update({ id: other.id, text: "x" }, agent).pipe(Effect.flip);
    assert.include(reworded.message, "list_todos");
    const removed = yield* todos.delete(other.id, agent).pipe(Effect.flip);
    assert.include(removed.message, "list_todos");

    // An item dropped into another project's thread stays where it was.
    yield* sent("m1", threadA, [other], yield* tick);
    assert.deepStrictEqual((yield* todos.list({ projectId: game })).todos, [other]);

    yield* handle({ type: "project.deleted", payload: { projectId: game } });
    assert.deepStrictEqual((yield* todos.list({ projectId: game })).todos, []);
    assert.deepStrictEqual((yield* todos.list({ projectId: app })).todos, [first]);
  }).pipe(Effect.provide(layer())),
);

it.effect("follows an item from message to completion", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const status = todos
      .list({ projectId: app })
      .pipe(Effect.map(({ todos }) => [todos[0]?.status, todos[0]?.threadId]));
    const todo = yield* todos.add({ projectId: app, text: "Fix the sidebar" });

    yield* sent("m1", threadA, [todo], yield* tick);
    assert.deepStrictEqual(yield* status, ["doing", threadA]);

    // A message in another thread does not take an item that is being done, so discarding
    // that message changes nothing.
    yield* sent("other", threadB, [todo], yield* tick);
    yield* discarded("other", yield* tick);
    assert.deepStrictEqual(yield* status, ["doing", threadA]);

    // Nor does a later message in its own thread: the one that started it keeps it.
    yield* sent("follow-up", threadA, [todo], yield* tick);
    yield* discarded("follow-up", yield* tick);
    assert.deepStrictEqual(yield* status, ["doing", threadA]);

    // Only the thread that has the item may finish, release or delete it.
    const other = { threadId: threadB, projectId: app };
    for (const refused of [
      todos.complete(todo.id, other),
      todos.update({ id: todo.id, status: "todo" }, other),
      todos.delete(todo.id, other),
    ]) {
      assert.include((yield* Effect.flip(refused)).message, "Another thread");
    }
    const done = yield* todos.complete(todo.id, { threadId: threadA, projectId: app });
    assert.strictEqual(done.status, "done");
    assert.isDefined(done.completedAt);

    // The same message is published again as its run changes; it must not reopen the item.
    yield* sent("m1", threadA, [todo], yield* tick);
    assert.deepStrictEqual(yield* status, ["done", threadA]);

    // Sending a finished item again, from any thread, does.
    yield* sent("m2", threadB, [todo], yield* tick);
    assert.deepStrictEqual(yield* status, ["doing", threadB]);

    // A thread that moves to another project gives back what it was doing in the one it left.
    yield* tick;
    yield* handle({
      type: "thread.metadata-updated",
      threadId: threadB,
      payload: { projectId: app },
    });
    assert.deepStrictEqual(yield* status, ["doing", threadB]);
    yield* handle({
      type: "thread.metadata-updated",
      threadId: threadB,
      payload: { projectId: game },
    });
    assert.deepStrictEqual(yield* status, ["todo", undefined]);

    // So does one that is archived or deleted.
    for (const type of ["thread.archived", "thread.deleted"]) {
      yield* sent(`before ${type}`, threadB, [todo], yield* tick);
      assert.deepStrictEqual(yield* status, ["doing", threadB]);
      yield* handle({ type, threadId: threadB });
      assert.deepStrictEqual(yield* status, ["todo", undefined]);
    }
  }).pipe(Effect.provide(layer())),
);

it.effect("returns an item to To do when its queued message never runs", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const statuses = todos
      .list({ projectId: app })
      .pipe(Effect.map(({ todos }) => todos.map((todo) => `${todo.text}:${todo.status}`).sort()));
    const first = yield* todos.add({ projectId: app, text: "a" });
    yield* sent("queued", threadA, [first], yield* tick);

    // Added after the message was queued, then attached to it by an edit that drops the first.
    const second = yield* todos.add({ projectId: app, text: "b" });
    yield* sent("queued", threadA, [second], yield* tick);
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:doing"]);

    yield* discarded("queued", yield* tick);
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);

    // Steering cancels the queued run too, then publishes the message again in the same instant.
    yield* sent("steered", threadA, [second], yield* tick);
    const steeredAt = yield* tick;
    yield* discarded("steered", steeredAt);
    yield* sent("steered", threadA, [second], steeredAt);
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:doing"]);

    // Moved back to To do by hand while its message waits, then the message is sent after all.
    yield* todos.update({ id: second.id, status: "todo" });
    yield* sent("steered", threadA, [second], yield* tick);
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:doing"]);
  }).pipe(Effect.provide(layer())),
);

it.effect("keeps an item with a thread while one of its messages carries it", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const status = todos
      .list({ projectId: app })
      .pipe(Effect.map(({ todos }) => [todos[0]?.status, todos[0]?.threadId]));
    const todo = yield* todos.add({ projectId: app, text: "Fix the sidebar" });

    // Two messages wait in the thread with the same item. The first is discarded: the second
    // takes the item over. Then the second goes too, and nothing carries it any more.
    yield* sent("first", threadA, [todo], yield* tick);
    yield* sent("second", threadA, [todo], yield* tick);
    const second = { messageId: MessageId.make("second"), todoIds: [todo.id] };
    yield* discarded("first", yield* tick, {
      ...threads,
      waiting: () => Effect.succeed([second]),
    });
    assert.deepStrictEqual(yield* status, ["doing", threadA]);
    yield* discarded("second", yield* tick);
    assert.deepStrictEqual(yield* status, ["todo", undefined]);

    // An event that cannot be handled is given up on without stopping the ones behind it.
    const failed = yield* handle(message("third", threadA, [todo], yield* tick), {
      ...threads,
      projectOf: () => Effect.fail("database is busy"),
    }).pipe(Effect.forkChild);
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(failed);
    assert.deepStrictEqual(yield* status, ["todo", undefined]);
    yield* sent("fourth", threadA, [todo], yield* tick);
    assert.deepStrictEqual(yield* status, ["doing", threadA]);

    // At start, a thread that is still there keeps its items; one that is gone gives them back.
    yield* TodoThreadLinks.releaseGone(threads);
    assert.deepStrictEqual(yield* status, ["doing", threadA]);
    yield* TodoThreadLinks.releaseGone({ ...threads, projectOf: () => Effect.succeed(null) });
    assert.deepStrictEqual(yield* status, ["todo", undefined]);
  }).pipe(Effect.provide(layer())),
);

it.effect("edits, reopens and deletes, and streams only its own project", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const subscribed = yield* Deferred.make<void>();
    const lists = yield* todos.subscribeList({ projectId: app }).pipe(
      Stream.tap(() => Deferred.succeed(subscribed, undefined)),
      Stream.map(({ todos }) => todos.map((todo) => `${todo.status}:${todo.text}`)),
      Stream.take(4),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(subscribed);
    yield* todos.add({ projectId: game, text: "Balance the dragon" });
    const todo = yield* todos.add({ projectId: app, text: "Fix" });
    yield* todos.update({ id: todo.id, text: "Fix it" });
    yield* todos.update({ id: todo.id, status: "done" });
    const seen = yield* Fiber.join(lists);
    assert.deepStrictEqual(seen[0], []);
    assert.deepStrictEqual(seen.at(-1), ["done:Fix it"]);
    assert.isFalse(seen.flat().some((entry) => entry.includes("dragon")));

    const reopened = yield* todos.update({ id: todo.id, status: "todo" });
    assert.isUndefined(reopened.completedAt);
    yield* todos.delete(todo.id);
    assert.deepStrictEqual((yield* todos.list({ projectId: app })).todos, []);
    const missing = yield* todos.update({ id: todo.id, text: "x" }).pipe(Effect.flip);
    assert.strictEqual(missing.todoId, todo.id);
  }).pipe(Effect.provide(layer())),
);

it.effect("caps open tasks on add and on reopen, and pages the completed ones", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const finished = yield* todos.add({ projectId: app, text: "Finished earlier" });
    yield* todos.update({ id: finished.id, status: "done" });
    const open = yield* Effect.forEach(Array.from({ length: 200 }), (_, index) =>
      todos.add({ projectId: app, text: `Task ${index}` }),
    );

    const full = yield* todos.add({ projectId: app, text: "One too many" }).pipe(Effect.flip);
    assert.include(full.message, "200 open tasks");
    const stillDone = yield* todos.update({ id: finished.id, status: "todo" }).pipe(Effect.flip);
    assert.include(stillDone.message, "200 open tasks");
    // A message cannot reopen a finished task past the limit either, however many it carries.
    yield* sent("over", threadA, [finished], yield* tick);
    yield* todos.update({ id: open[0]!.id, status: "done" });
    yield* sent("two for one place", threadA, [finished, open[0]!], yield* tick);
    const openOnly = yield* todos.list({ projectId: app, completedLimit: 0 });
    assert.strictEqual(openOnly.completedCount, 1);
    assert.lengthOf(openOnly.todos, 200);
    // The limit is per project.
    yield* todos.add({ projectId: game, text: "Balance the dragon" });

    yield* Effect.forEach(open.slice(1, 4), ({ id }) => todos.update({ id, status: "done" }));
    const page = yield* todos.list({ projectId: app, completedLimit: 2 });
    assert.strictEqual(page.completedCount, 4);
    assert.lengthOf(
      page.todos.filter((todo) => todo.status === "done"),
      2,
    );
    assert.strictEqual((yield* todos.update({ id: finished.id, status: "todo" })).status, "todo");
  }).pipe(Effect.provide(layer())),
);
