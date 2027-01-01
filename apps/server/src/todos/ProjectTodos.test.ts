import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type Todo, todoRevision } from "@t3tools/contracts/todo";
import {
  formatComposerContextReference,
  todoContextRecord,
} from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectTodos from "./ProjectTodos.ts";
import * as TodoThreadLinks from "./TodoThreadLinks.ts";

const app = ProjectId.make("project-app");
const game = ProjectId.make("project-game");
/** Tasks are only added to a project that is there. */
const seedProjects = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const id of [app, game]) {
    yield* sql`
      INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${id}, ${id}, ${id}, '{}', '2026-12-31', '2026-12-31')`;
  }
});
const layer = () =>
  Layer.merge(ProjectTodos.layer, Layer.effectDiscard(seedProjects)).pipe(
    Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
  );

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const gameThread = ThreadId.make("thread-game");

const projects = new Map([
  [threadA, app],
  [threadB, app],
  [gameThread, game],
]);
/** The messages the threads have now. */
let published: ReadonlyArray<ProjectTodos.TodoCarrier> = [];
const threads: TodoThreadLinks.Threads<string> = {
  projectOf: (threadId) => Effect.succeed(projects.get(threadId) ?? null),
  atWork: () => Effect.succeed(true),
  carrying: () => Effect.succeed([]),
  liveIn: () => Effect.succeed([]),
  runMessages: () => Effect.succeed([]),
  heldBack: () => Effect.succeed(false),
  standing: (threadId, ids) =>
    Effect.succeed(published.filter((sent) => ids.includes(sent.messageId))),
};
const handle = (event: unknown, asked = threads) =>
  TodoThreadLinks.handle(event as TodoThreadLinks.FollowedEvent, asked);

const chips = (todos: ReadonlyArray<Todo>) =>
  todos.map((todo) => formatComposerContextReference(todoContextRecord(todo))).join(" ");

/** When each message was first published: one that is published again later was edited. */
const firstSent = new Map<string, DateTime.Utc>();
const message = (
  messageId: string,
  threadId: ThreadId,
  todos: ReadonlyArray<Todo>,
  occurredAt: DateTime.Utc,
  text = chips(todos),
) => {
  const createdAt = firstSent.get(messageId) ?? occurredAt;
  firstSent.set(messageId, createdAt);
  return {
    type: "message.updated",
    threadId,
    occurredAt,
    payload: {
      id: MessageId.make(messageId),
      runId: RunId.make(`run of ${messageId}`),
      role: "user",
      text,
      context: { version: 1, records: todos.map(todoContextRecord) },
      createdAt,
      updatedAt: occurredAt,
    },
  };
};
const sent = (...input: Parameters<typeof message>) => {
  const [id, threadId, todos] = input;
  const messageId = MessageId.make(id);
  published = [
    ...published.filter((sent) => sent.messageId !== messageId),
    { threadId, messageId, todoIds: todos.map((todo) => todo.id) },
  ];
  return handle(message(...input));
};

const discardedRun = (
  messageId: string,
  occurredAt: DateTime.Utc,
  status = "cancelled",
  runId = "run-1",
) => ({
  type: "run.updated",
  threadId: threadA,
  occurredAt,
  payload: { id: runId, userMessageId: MessageId.make(messageId), status, startedAt: null },
});
const discarded = (
  messageId: string,
  occurredAt: DateTime.Utc,
  asked = threads,
  status = "cancelled",
  runId?: string,
) => {
  // A message of a rewound turn no longer stands.
  if (status === "rolled_back")
    published = published.filter((sent) => sent.messageId !== MessageId.make(messageId));
  return handle(discardedRun(messageId, occurredAt, status, runId), asked);
};

const tick = TestClock.adjust("1 second").pipe(Effect.andThen(DateTime.now));

it.effect("keeps each project's list apart, for clients, agents and dragged items", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const first = yield* todos.add({ projectId: app, text: "Fix the sidebar" });
    const other = yield* todos.add({ projectId: game, text: "Balance the dragon" });
    assert.deepStrictEqual((yield* todos.list({ projectId: app })).todos, [first]);
    assert.deepStrictEqual((yield* todos.list({ projectId: game })).todos, [other]);

    const refused = yield* todos
      .complete(other.id, { threadId: threadA, projectId: app }, todoRevision(other.text))
      .pipe(Effect.flip);
    assert.include(refused.message, "list_todos");

    // An item dropped into another project's thread stays where it was.
    yield* sent("m1", threadA, [other], yield* tick);
    assert.deepStrictEqual((yield* todos.list({ projectId: game })).todos, [other]);

    // Removing a project takes its list with it.
    yield* ProjectTodos.removeProject(game);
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

    // A message in another thread, as each model of one send gets, does not take an item that is
    // being done, so discarding that message changes nothing.
    yield* sent("other", threadB, [todo], yield* tick);
    yield* discarded("other", yield* tick);
    assert.deepStrictEqual(yield* status, ["doing", threadA]);

    // Nor does a later message in its own thread: the one that started it keeps it.
    yield* sent("follow-up", threadA, [todo], yield* tick);
    yield* discarded("follow-up", yield* tick);
    assert.deepStrictEqual(yield* status, ["doing", threadA]);

    // Only the thread that has the item may finish it.
    const other = { threadId: threadB, projectId: app };
    const taken = yield* Effect.flip(todos.complete(todo.id, other, todoRevision(todo.text)));
    assert.include(taken.message, "Another thread");
    // The user rewords it while the thread works. The thread says which words it worked from, so
    // its completion is refused, however often it tries, until it names the new ones.
    const holder = { threadId: threadA, projectId: app };
    const reworded = yield* todos.update({ id: todo.id, text: "Fix the sidebar and the header" });
    for (const _attempt of [1, 2]) {
      const stale = yield* todos
        .complete(todo.id, holder, todoRevision(todo.text))
        .pipe(Effect.flip);
      assert.include(stale.message, `${reworded.text}\n`);
      assert.include(stale.message, todoRevision(reworded.text));
      assert.deepStrictEqual(yield* status, ["doing", threadA]);
    }
    const done = yield* todos.complete(todo.id, holder, todoRevision(reworded.text));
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

    // A chip that still holds older words is the same case, and so is an item the user took back
    // while its thread was working.
    yield* sent("stale chip", threadB, [todo], yield* tick);
    yield* todos.update({ id: todo.id, status: "todo" });
    const stale = todos.complete(todo.id, other, todoRevision(todo.text)).pipe(Effect.flip);
    assert.include((yield* stale).message, reworded.text);
    const again = yield* todos.complete(todo.id, other, todoRevision(reworded.text));
    assert.strictEqual(again.threadId, threadB);
    // One the user ticked off stays theirs when a thread completes it again.
    yield* todos.update({ id: todo.id, status: "todo" });
    yield* todos.update({ id: todo.id, status: "done" });
    const ticked = yield* todos.complete(todo.id, holder, todoRevision(reworded.text));
    assert.isUndefined(ticked.threadId);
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

    // An agent's edit made the message a command. Its records stay, but its text no longer
    // links the task, so no agent is told to do it.
    yield* sent("queued", threadA, [second], yield* tick, "/compact");
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);
    yield* sent("queued", threadA, [second], yield* tick);
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:doing"]);

    yield* discarded("queued", yield* tick);
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);

    // A setup that failed gave the item back. Trying it again reuses the run and publishes no
    // message, so the run's waiting message takes the item again.
    yield* sent("setup", threadA, [second], yield* tick);
    yield* discarded("setup", yield* tick, threads, "failed");
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);
    const retried = {
      ...threads,
      runMessages: () =>
        Effect.succeed([
          { threadId: threadA, messageId: MessageId.make("setup"), todoIds: [second.id] },
        ]),
    };
    yield* discarded("setup", yield* tick, retried, "preparing");
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:doing"]);
    // The same for a queued message that starts after the user moved its item back by hand. One
    // that was finished meanwhile stays so: the message was sent before that.
    yield* todos.update({ id: second.id, status: "todo" });
    yield* discarded("setup", yield* tick, retried, "starting");
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:doing"]);
    yield* todos.update({ id: second.id, status: "todo" });
    yield* todos.update({ id: second.id, status: "done" });
    yield* discarded("setup", yield* tick, retried, "starting");
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:done"]);
    // Nor does correcting a word in the message while it waits, or sending it into the running
    // turn. A finished item that the edit adds to it is asked for again, like in a new message.
    yield* todos.update({ id: first.id, status: "done" });
    yield* sent("setup", threadA, [second, first], yield* tick, `Please ${chips([second, first])}`);
    assert.deepStrictEqual(yield* statuses, ["a:doing", "b:done"]);
    yield* todos.update({ id: first.id, status: "done" });
    const sentNow = yield* tick;
    yield* discarded("setup", sentNow);
    yield* sent("setup", threadA, [second, first], sentNow);
    assert.deepStrictEqual(yield* statuses, ["a:done", "b:done"]);
    // One edit takes a finished item out and the next puts it back: that asks for it again too.
    yield* sent("setup", threadA, [second], yield* tick);
    yield* sent("setup", threadA, [second, first], yield* tick);
    assert.deepStrictEqual(yield* statuses, ["a:doing", "b:done"]);
    yield* todos.update({ id: first.id, status: "todo" });
    // A steer that restarts a turn says "starting" too. The turn had its items from its start, so
    // one the user took from it stays in To do.
    yield* todos.update({ id: second.id, status: "todo" });
    const restarted = discardedRun("setup", yield* tick, "starting");
    yield* handle({ ...restarted, payload: { ...restarted.payload, startedAt: sentNow } }, retried);
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);
    yield* todos.update({ id: second.id, status: "todo" });
    yield* discarded("setup", yield* tick, retried, "starting");
    yield* discarded("setup", yield* tick);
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

    // Rewinding the turn undoes its work, so its unfinished items go back as well: its first
    // message's, and those of a message steered into it.
    yield* sent("into the turn", threadA, [first], yield* tick);
    assert.deepStrictEqual(yield* statuses, ["a:doing", "b:doing"]);
    published = [];
    yield* discarded("steered", yield* tick, threads, "rolled_back");
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);

    // A task the turn's agent had already finished goes back too: the rewind takes the turn back.
    yield* sent("finished turn", threadA, [first], yield* tick);
    const inRun = (runId: string) => ({
      threadId: threadA,
      projectId: app,
      runId: RunId.make(runId),
    });
    yield* todos.complete(first.id, inRun("run-1"), todoRevision(first.text));
    assert.deepStrictEqual(yield* statuses, ["a:done", "b:todo"]);
    yield* discarded("finished turn", yield* tick, threads, "rolled_back");
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);

    // One a later turn finished goes back to the message that sent it when only that later turn
    // is rewound, and to To do once its own turn is.
    const rewind = (messageId: string, runId: string) =>
      Effect.flatMap(tick, (at) => discarded(messageId, at, threads, "rolled_back", runId));
    yield* sent("first turn", threadA, [first], yield* tick);
    yield* todos.complete(first.id, inRun("run-2"), todoRevision(first.text));
    yield* rewind("second turn", "run-2");
    assert.deepStrictEqual(yield* statuses, ["a:doing", "b:todo"]);
    assert.strictEqual((yield* todos.find(app, first.id))?.threadId, threadA);
    yield* rewind("first turn", "run-1");
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);

    // A queued message whose task the running turn completed was cancelled since, or lost the
    // task's chip: nothing will do it, so the rewind gives it back to To do.
    for (const kept of [[], [second]]) {
      yield* sent("queued behind", threadA, [first], yield* tick);
      yield* todos.complete(first.id, inRun("run-2"), todoRevision(first.text));
      yield* sent("queued behind", threadA, kept, yield* tick);
      if (kept.length === 0) published = [];
      else yield* todos.update({ id: second.id, status: "todo" });
      assert.deepStrictEqual(yield* statuses, ["a:done", "b:todo"]);
      yield* rewind("second turn", "run-2");
      assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);
    }

    // One that the running turn finished for a message still in the queue stays complete when
    // only that message's own turn is rewound: the work behind it stands.
    yield* sent("next turn", threadA, [first], yield* tick);
    yield* todos.complete(first.id, inRun("run-1"), todoRevision(first.text));
    yield* rewind("next turn", "run-2");
    assert.deepStrictEqual(yield* statuses, ["a:done", "b:todo"]);
    yield* rewind("running turn", "run-1");
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);

    // The two turns' rewinds may be heard in either order.
    yield* sent("first turn again", threadA, [first], yield* tick);
    yield* todos.complete(first.id, inRun("run-2"), todoRevision(first.text));
    yield* rewind("first turn again", "run-1");
    yield* rewind("second turn", "run-2");
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);

    // One the agent took from the list unsent goes back to To do; one the user ticked stays.
    yield* todos.complete(second.id, inRun("run-2"), todoRevision(second.text));
    yield* sent("ticked", threadA, [first], yield* tick);
    yield* todos.update({ id: first.id, status: "done" });
    assert.deepStrictEqual(yield* statuses, ["a:done", "b:done"]);
    yield* rewind("ticked", "run-2");
    assert.deepStrictEqual(yield* statuses, ["a:done", "b:todo"]);
    assert.strictEqual((yield* todos.find(app, second.id))?.threadId, undefined);

    // A thread that moved to another project since cannot complete what a rewind gives it back,
    // so that goes to To do.
    yield* todos.update({ id: first.id, status: "todo" });
    yield* sent("before the move", threadA, [first], yield* tick);
    yield* todos.complete(first.id, inRun("run-2"), todoRevision(first.text));
    projects.set(threadA, game);
    yield* rewind("second turn", "run-2");
    projects.set(threadA, app);
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);

    // A message whose provider never started was read by no agent either.
    yield* sent("never started", threadA, [first], yield* tick);
    assert.deepStrictEqual(yield* statuses, ["a:doing", "b:todo"]);
    yield* discarded("never started", yield* tick, threads, "failed");
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);

    // Nor was one the user stopped while its run was still being set up.
    yield* sent("stopped early", threadA, [first], yield* tick);
    yield* discarded("stopped early", yield* tick, threads, "interrupted");
    assert.deepStrictEqual(yield* statuses, ["a:todo", "b:todo"]);
  }).pipe(Effect.provide(layer())),
);

it.effect("keeps an item with a thread while one of its messages carries it", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const status = todos
      .list({ projectId: app })
      .pipe(Effect.map(({ todos }) => [todos[0]?.status, todos[0]?.threadId]));
    const todo = yield* todos.add({ projectId: app, text: "Fix the sidebar" });

    // Two messages of the thread carry the same item. The first is discarded: the second takes
    // the item over, whether it waits or already runs, even if reading it fails the first time.
    yield* sent("first", threadA, [todo], yield* tick);
    yield* sent("second", threadA, [todo], yield* tick);
    const second = { threadId: threadA, messageId: MessageId.make("second"), todoIds: [todo.id] };
    let reads = 0;
    const handedOver = yield* discarded("first", yield* tick, {
      ...threads,
      carrying: () => (reads++ === 0 ? Effect.fail("database is busy") : Effect.succeed([second])),
    }).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(handedOver);
    assert.deepStrictEqual(yield* status, ["doing", threadA]);
    // Then the second goes too, and nothing carries it any more.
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

    // A thread that continues on another machine only reads here, so it gives its items back.
    yield* sent("fifth", threadA, [todo], yield* tick);
    const renamed = {
      type: "thread.metadata-updated",
      threadId: threadA,
      payload: { projectId: app },
    };
    yield* handle({ ...renamed, occurredAt: yield* tick });
    assert.deepStrictEqual(yield* status, ["doing", threadA]);
    yield* handle({
      ...renamed,
      occurredAt: yield* tick,
      payload: { projectId: app, handoff: { state: "departed" } },
    });
    assert.deepStrictEqual(yield* status, ["todo", undefined]);
  }).pipe(Effect.provide(layer())),
);

it.effect("gives an item to another thread only when its own is gone or stopped", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const status = todos
      .list({ projectId: app })
      .pipe(Effect.map(({ todos }) => [todos[0]?.status, todos[0]?.threadId]));
    const todo = yield* todos.add({ projectId: app, text: "Fix the sidebar" });
    const carrier = (threadId: ThreadId, messageId: string) => ({
      threadId,
      messageId: MessageId.make(messageId),
      todoIds: [todo.id],
    });
    // One send to two models: both threads are live, and the first one's message has the item.
    let messages = [carrier(threadA, "to a"), carrier(threadB, "to b")];
    const background = new Set<ThreadId>();
    const both: TodoThreadLinks.Threads<string> = {
      ...threads,
      liveIn: (projectId: ProjectId) => Effect.succeed(projectId === app ? [threadA, threadB] : []),
      carrying: (threadId: ThreadId) =>
        Effect.succeed(messages.filter((message) => message.threadId === threadId)),
      atWork: (threadId: ThreadId) =>
        Effect.succeed(
          background.has(threadId) || messages.some((message) => message.threadId === threadId),
        ),
    };
    yield* sent("to a", threadA, [todo], yield* tick);
    yield* sent("to b", threadB, [todo], yield* tick);

    // The first fails to start: the other has the item, and may complete it.
    yield* discarded("to a", yield* tick, both, "failed");
    assert.deepStrictEqual(yield* status, ["doing", threadB]);
    const runB = { threadId: threadB, projectId: app, runId: RunId.make("run-b") };
    yield* todos.complete(todo.id, runB, todoRevision(todo.text));
    assert.deepStrictEqual(yield* status, ["done", threadB]);

    // The same when the one that has it is archived, or is gone when the server starts.
    yield* sent("again", threadB, [todo], yield* tick);
    yield* tick;
    yield* handle({ type: "thread.archived", threadId: threadB }, both);
    assert.deepStrictEqual(yield* status, ["doing", threadA]);
    yield* TodoThreadLinks.releaseGone({ ...both, projectOf: () => Effect.succeed(null) });
    assert.deepStrictEqual(yield* status, ["doing", threadB]);

    // The other completes it in a later turn, and that turn is rewound. Its message that came
    // with the item still stands, so it has the item, not To do. A later one of its messages with
    // the item was withdrawn from the queue.
    messages = [];
    yield* handle(message("withdrawn", threadA, [todo], yield* tick), both);
    yield* discarded("withdrawn", yield* tick, both);
    yield* sent("again", threadB, [todo], yield* tick);
    yield* todos.complete(
      todo.id,
      { ...runB, threadId: threadA, idleHolder: threadB },
      todoRevision(todo.text),
    );
    yield* handle(discardedRun("answer", yield* tick, "rolled_back", runB.runId), both);
    assert.deepStrictEqual(yield* status, ["doing", threadA]);
    yield* todos.update({ id: todo.id, status: "todo" });
    messages = [carrier(threadB, "for b")];
    yield* sent("for b", threadB, [todo], yield* tick);

    // The one that has it ends its turn with the item open, while the other works: it keeps it.
    // The user may have taken it from the other by hand to send it there, and may go on there.
    messages = [carrier(threadA, "to a")];
    const at = yield* tick;
    const payload = { id: "run-b", userMessageId: "to b", status: "completed", startedAt: at };
    yield* handle({ type: "run.updated", threadId: threadB, occurredAt: at, payload }, both);
    assert.deepStrictEqual(yield* status, ["doing", threadB]);
    // A message sent since takes it from a stopped thread, but not from one that still has a
    // subagent in the background, and not while that message is held back itself.
    const asks = Effect.fnUntraced(function* (threadId: ThreadId, messageId: string, held = false) {
      if (!held) messages.push(carrier(threadId, messageId));
      yield* handle(message(messageId, threadId, [todo], yield* tick), {
        ...both,
        heldBack: () => Effect.succeed(held),
      });
    });
    background.add(threadB);
    yield* asks(threadA, "too soon");
    assert.deepStrictEqual(yield* status, ["doing", threadB]);
    background.delete(threadB);
    yield* asks(threadA, "held back", true);
    assert.deepStrictEqual(yield* status, ["doing", threadB]);
    // Nor does it take one that is in To do or finished: its agent has nothing yet.
    for (const open of ["todo", "done"] as const) {
      yield* todos.update({ id: todo.id, status: open });
      yield* asks(threadA, `held back ${open}`, true);
      assert.deepStrictEqual((yield* status)[0], open);
    }
    // Once it is sent on, its agent has the item, whether it starts or waits for a turn to end.
    const sendsOn = Effect.fnUntraced(function* (
      messageId: string,
      run: { readonly status: string; readonly queueHeld?: boolean } = { status: "starting" },
    ) {
      const started = carrier(threadA, messageId);
      messages.push(started);
      const event = discardedRun(messageId, yield* tick, run.status);
      yield* handle(
        { ...event, payload: { ...event.payload, ...run } },
        { ...both, runMessages: () => Effect.succeed([started]) },
      );
    });
    yield* sendsOn("held back done", { status: "queued", queueHeld: true });
    assert.deepStrictEqual((yield* status)[0], "done");
    yield* sendsOn("held back done", { status: "queued", queueHeld: false });
    assert.deepStrictEqual(yield* status, ["doing", threadA]);
    // What the user finished while the message was held stays finished.
    yield* todos.update({ id: todo.id, status: "done" });
    yield* sendsOn("held back");
    assert.deepStrictEqual((yield* status)[0], "done");
    // The user takes it from that one by hand and sends it in the other thread, which stops. It
    // stays there when the first message is edited, until that one's agent gets to do it.
    yield* todos.update({ id: todo.id, status: "todo" });
    yield* asks(threadB, "moved by hand");
    messages = [carrier(threadA, "held back")];
    yield* asks(threadA, "held back");
    assert.deepStrictEqual(yield* status, ["doing", threadB]);
    yield* sendsOn("held back");
    assert.deepStrictEqual(yield* status, ["doing", threadA]);
    messages = [];
    yield* asks(threadB, "and back");
    messages = [];
    assert.deepStrictEqual(yield* status, ["doing", threadB]);
    yield* asks(threadA, "sent since");
    assert.deepStrictEqual(yield* status, ["doing", threadA]);
    // A thread at work keeps it from one that asks later.
    yield* asks(threadB, "late");
    assert.deepStrictEqual(yield* status, ["doing", threadA]);
    messages = [];
    // Also when that message's own turn has ended before its event is handled.
    yield* handle(message("after it stopped", threadB, [todo], yield* tick), both);
    assert.deepStrictEqual(yield* status, ["doing", threadB]);

    // The first waits on a question card when the other finishes the item for it. Rewinding that
    // gives it back to the first, which is still to do it.
    messages = [carrier(threadA, "asks in a card")];
    yield* todos.update({ id: todo.id, status: "todo" });
    yield* asks(threadA, "asks in a card");
    yield* todos.complete(todo.id, { ...runB, idleHolder: threadA }, todoRevision(todo.text));
    assert.deepStrictEqual(yield* status, ["done", threadB]);
    const rewound = discardedRun("unrelated", yield* tick, "rolled_back", runB.runId);
    yield* handle({ ...rewound, threadId: threadB }, both);
    assert.deepStrictEqual(yield* status, ["doing", threadA]);
    messages = [];
    yield* asks(threadB, "takes over");

    // With no other thread at work on it, it goes back to To do.
    yield* handle({ type: "thread.deleted", threadId: threadB }, threads);
    assert.deepStrictEqual(yield* status, ["todo", undefined]);
  }).pipe(Effect.provide(layer())),
);

it.effect("follows the stored events, and comes back after the last one it handled", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const until = (wanted: ReadonlyArray<string>) =>
      todos.subscribeList({ projectId: app }).pipe(
        Stream.map((list) => list.todos.map((todo) => `${todo.text}:${todo.status}`).sort()),
        Stream.filter((seen) => seen.join() === wanted.join()),
        Stream.take(1),
        Stream.runDrain,
      );
    const kept = yield* todos.add({ projectId: app, text: "kept" });
    const orphan = yield* todos.add({ projectId: app, text: "orphan" });
    // Left in Doing by a thread that went away while the server was down.
    yield* todos.linkFromMessage({
      threadId: threadB,
      projectId: app,
      messageId: MessageId.make("before the restart"),
      todoIds: [orphan.id],
      at: yield* tick,
    });

    const next = yield* todos.add({ projectId: app, text: "next" });
    const parked = yield* todos.add({ projectId: app, text: "parked" });
    // Completed by a later turn, after the message that holds it was cancelled in the queue.
    const undone = yield* todos.add({ projectId: app, text: "undone" });
    yield* todos.linkFromMessage({
      threadId: threadA,
      projectId: app,
      messageId: MessageId.make("cancelled"),
      todoIds: [undone.id],
      at: yield* tick,
    });
    // Left open by that later turn, in a message steered into it.
    const steered = yield* todos.add({ projectId: app, text: "steered" });
    yield* todos.linkFromMessage({
      threadId: threadA,
      projectId: app,
      messageId: MessageId.make("into the later turn"),
      todoIds: [steered.id],
      at: yield* tick,
    });
    const later = { threadId: threadA, projectId: app, runId: RunId.make("run-later") };
    yield* todos.complete(undone.id, later, todoRevision(undone.text));
    const at = yield* tick;
    const log = [
      { sequence: 5, event: { type: "message.updated", payload: { role: "assistant" } } },
      { sequence: 6, event: message("m1", threadA, [kept], at) },
      { sequence: 7, event: discardedRun("m1", at) },
      { sequence: 8, event: message("m2", threadA, [next], at) },
      { sequence: 9, event: message("m3", threadA, [parked], at) },
      { sequence: 10, event: discardedRun("m3", at) },
      { sequence: 11, event: discardedRun("later", at, "rolled_back", later.runId) },
      { sequence: 12, event: { type: "thread.archived", threadId: threadA } },
    ];
    const asked: Array<number | undefined> = [];
    const broke = yield* Deferred.make<void>();
    const archive = yield* Deferred.make<void>();
    // The thread's running turn, with a message that was steered into it and carries the item too,
    // one that ended, one held back by a stop, and one that was cancelled before it started.
    const runs = [
      { id: "run-1", status: "running", startedAt: at },
      { id: "run-ended", status: "completed", startedAt: at },
      { id: "run-held", status: "queued", startedAt: null, queueHeld: true },
      { id: "run-cancelled", status: "cancelled", startedAt: null },
      { id: later.runId, status: "rolled_back", startedAt: at },
    ];
    const messageIn = (runId: string, id: string, todo: Todo) => ({
      ...message(id, threadA, [todo], at).payload,
      runId,
    });
    const messages = [
      messageIn("run-1", "steered", kept),
      messageIn("run-ended", "m2", next),
      messageIn("run-held", "held", parked),
      messageIn("run-cancelled", "cancelled", undone),
      messageIn(later.runId, "into the later turn", steered),
    ];
    const engine = {
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed(
          threadId === threadA ? { projectId: app, archivedAt: null, deletedAt: null } : null,
        ),
      getThreadRecords: (
        _threadId: ThreadId,
        _kinds: unknown,
        only: {
          runIds?: ReadonlyArray<string>;
          runStatuses?: ReadonlyArray<string>;
          messageIds?: ReadonlyArray<string>;
          messageRunIds?: ReadonlyArray<string>;
        },
      ) => {
        const among = (ids: ReadonlyArray<string> | undefined, id: string) =>
          ids === undefined || ids.includes(id);
        return Effect.succeed({
          runs: runs.filter(
            (run) => among(only.runIds, run.id) && among(only.runStatuses, run.status),
          ),
          messages: messages.filter(
            (sent) => among(only.messageIds, sent.id) && among(only.messageRunIds, sent.runId),
          ),
        });
      },
      listActiveThreads: () => Effect.succeed([{ id: threadA }]),
    };
    const store = {
      latestApplicationSequence: Effect.succeed(4),
      streamProjectedApplicationEvents: (input: {
        afterSequence?: number;
        filter: (event: never) => boolean;
        project: (event: never) => unknown;
      }) => {
        asked.push(input.afterSequence);
        const rest = log
          .filter((entry) => entry.sequence > (input.afterSequence ?? 0))
          .filter((entry) => input.filter(entry as never))
          .map((entry) => input.project(entry as never));
        // The first connection breaks after one event; the second stays up.
        return asked.length === 1
          ? Stream.concat(
              Stream.fromIterable(rest.slice(0, 1)),
              Stream.fromEffect(
                Deferred.succeed(broke, undefined).pipe(Effect.andThen(Effect.fail("broke"))),
              ),
            )
          : Stream.fromIterable(rest.slice(0, -1)).pipe(
              Stream.concat(Stream.fromEffect(Deferred.await(archive)).pipe(Stream.drain)),
              Stream.concat(Stream.fromIterable(rest.slice(-1))),
              Stream.concat(Stream.never),
            );
      },
    };
    yield* Layer.build(
      TodoThreadLinks.layer.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(Orchestrator.OrchestratorV2, engine as never),
            Layer.succeed(OrchestrationEventStore.OrchestrationEventStore, store as never),
          ),
        ),
      ),
    );

    // The start-up sweep gives the orphan back, and the first event links the other.
    yield* until([
      "kept:doing",
      "next:todo",
      "orphan:todo",
      "parked:todo",
      "steered:doing",
      "undone:done",
    ]);
    yield* Deferred.await(broke);
    // Twice, in case the follower starts its wait after the first.
    yield* TestClock.adjust("5 seconds");
    yield* TestClock.adjust("5 seconds");
    // m1's run was discarded, but the steered message of the running turn keeps its item. m3's
    // was too, and a held message does not take its item over: nobody works on it. The rewind
    // gives back what the later turn completed or left open, not what a turn that stands was sent.
    yield* until([
      "kept:doing",
      "next:doing",
      "orphan:todo",
      "parked:todo",
      "steered:todo",
      "undone:todo",
    ]);
    yield* Deferred.succeed(archive, undefined);
    yield* until([
      "kept:todo",
      "next:todo",
      "orphan:todo",
      "parked:todo",
      "steered:todo",
      "undone:todo",
    ]);
    // The second connection starts after the last event the first one handled.
    assert.deepStrictEqual(asked, [4, 6]);
  }).pipe(Effect.provide(layer())),
);

it.effect("edits, reopens and deletes, and streams only its own project", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const subscribed = yield* Deferred.make<void>();
    const lists = yield* todos.subscribeList({ projectId: app }).pipe(
      Stream.tap(() => Deferred.succeed(subscribed, undefined)),
      Stream.map(({ todos }) => todos.map((todo) => `${todo.status}:${todo.text}`)),
      // Changes made faster than they are read arrive as one list, so the last one ends it.
      Stream.takeUntil((seen) => seen.join() === "done:Fix it"),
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
    // Words saved from an edit that began on an open task leave it where it is, unless a thread
    // completed it just before: then it opens again, since nobody did the new words.
    const edit = { id: todo.id, reopen: true };
    assert.strictEqual((yield* todos.update({ ...edit, text: "Fix it all" })).status, "todo");
    yield* todos.complete(
      todo.id,
      { threadId: threadA, projectId: app },
      todoRevision("Fix it all"),
    );
    const redo = yield* todos.update({ ...edit, text: "Fix it all, and the header" });
    assert.deepStrictEqual([redo.status, redo.threadId], ["todo", undefined]);
    // An edit that began on other words, on another device, does not undo the newer ones.
    const stale = yield* todos
      .update({ id: todo.id, text: "Fix it now", replaces: "Fix it all" })
      .pipe(Effect.flip);
    assert.include(stale.message, "reworded");
    const fresh = { id: todo.id, text: "Fix it now", replaces: "Fix it all, and the header" };
    assert.strictEqual((yield* todos.update(fresh)).text, "Fix it now");
    // Nor does a tick or a delete meant for the older words.
    const ticked = { id: todo.id, status: "done" as const, replaces: "Fix it all" };
    assert.isTrue((yield* todos.update(ticked).pipe(Effect.flip)).reason === "reworded");
    const unseen = yield* todos.delete(todo.id, "Fix it all").pipe(Effect.flip);
    assert.deepStrictEqual([stale.reason, unseen.reason], ["reworded", "reworded"]);
    yield* todos.delete(todo.id, "Fix it now");
    assert.deepStrictEqual((yield* todos.list({ projectId: app })).todos, []);
    const missing = yield* todos.update({ id: todo.id, text: "x" }).pipe(Effect.flip);
    assert.deepStrictEqual([missing.todoId, missing.reason], [todo.id, "missing"]);
    // A window may still show a project that was never here, or was removed in another.
    const nowhere = { projectId: ProjectId.make("project-gone"), text: "Too late" };
    const late = yield* todos.add(nowhere).pipe(Effect.flip);
    assert.strictEqual(late.reason, "no-project");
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
    assert.strictEqual(full.reason, "full");
    const stillDone = yield* todos.update({ id: finished.id, status: "todo" }).pipe(Effect.flip);
    assert.strictEqual(stillDone.reason, "full");
    // One that is sent again is being done, however full the list is.
    yield* sent("over", threadA, [finished], yield* tick);
    const statusOf = (id: Todo["id"]) =>
      todos.find(app, id).pipe(Effect.map((found) => found?.status));
    assert.strictEqual(yield* statusOf(finished.id), "doing");
    // So is what a rewound turn completed, held by its message or not, though the places it freed
    // are taken: nobody's work stands behind it any more.
    const listed = open[0]!;
    const agent = { threadId: threadA, projectId: app, runId: RunId.make("run-full") };
    for (const { id, text } of [finished, listed])
      yield* todos.complete(id, agent, todoRevision(text));
    const taker = yield* todos.add({ projectId: app, text: "Takes the place" });
    yield* discarded("unrelated", yield* tick, threads, "rolled_back", agent.runId);
    assert.deepStrictEqual(
      [yield* statusOf(finished.id), yield* statusOf(listed.id)],
      ["doing", "todo"],
    );
    yield* todos.complete(finished.id, agent, todoRevision(finished.text));
    yield* discarded("over", yield* tick, threads, "rolled_back", agent.runId);
    assert.strictEqual(yield* statusOf(finished.id), "todo");
    yield* todos.delete(taker.id);
    yield* todos.update({ id: finished.id, status: "done" });
    const openOnly = yield* todos.list({ projectId: app, completedLimit: 0 });
    assert.strictEqual(openOnly.completedCount, 1);
    assert.lengthOf(openOnly.todos, 200);
    // The limit is per project.
    const dragon = yield* todos.add({ projectId: game, text: "Balance the dragon" });

    yield* Effect.forEach(open.slice(1, 4), ({ id }) => todos.update({ id, status: "done" }));
    const page = yield* todos.list({ projectId: app, completedLimit: 2 });
    assert.strictEqual(page.completedCount, 4);
    assert.lengthOf(
      page.todos.filter((todo) => todo.status === "done"),
      2,
    );
    // Asked for by id, a task is answered however long ago it was finished. A deleted one and
    // another project's are left out, which is how a client tells that they are gone.
    const oldest = (yield* todos.list({ projectId: app })).todos.at(-1)!;
    assert.notInclude(
      page.todos.map((todo) => todo.id),
      oldest.id,
    );
    yield* todos.delete(open[5]!.id);
    const named = yield* todos.list({
      projectId: app,
      todoIds: [oldest.id, open[5]!.id, open[6]!.id, dragon.id],
    });
    assert.sameMembers(
      named.todos.map((todo) => todo.id),
      [oldest.id, open[6]!.id],
    );
    assert.strictEqual((yield* todos.update({ id: finished.id, status: "todo" })).status, "todo");
  }).pipe(Effect.provide(layer())),
);
