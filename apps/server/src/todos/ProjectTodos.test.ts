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
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

/** What the follower finds when it asks about the threads. Each test starts empty. */
const projects = new Map<ThreadId, ProjectId>();
const working = new Set<ThreadId>();
const runs = new Map<string, { status: string; startedAt: DateTime.Utc | null }>();
const messages = new Map<string, ReturnType<typeof written>>();

const seed = Effect.gen(function* () {
  for (const world of [projects, working, runs, messages]) world.clear();
  projects.set(threadA, app).set(threadB, app);
  const sql = yield* SqlClient.SqlClient;
  // Tasks are only added to a project that is there.
  for (const id of [app, game]) {
    yield* sql`
      INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${id}, ${id}, ${id}, '{}', '2026-12-31', '2026-12-31')`;
  }
});
const layer = () =>
  Layer.merge(ProjectTodos.layer, Layer.effectDiscard(seed)).pipe(
    Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
  );

const threads = {
  projectOf: (threadId: ThreadId) => Effect.succeed(projects.get(threadId) ?? null),
  atWork: (threadId: ThreadId) => Effect.succeed(working.has(threadId)),
  run: (_threadId: ThreadId, runId: RunId) => Effect.succeed(runs.get(runId)),
  sentTo: (_threadId: ThreadId, runId: RunId) =>
    Effect.succeed([...messages.values()].filter((message) => message.runId === runId)),
} as TodoThreadLinks.Threads<string>;
const handle = (event: unknown, asked = threads) =>
  TodoThreadLinks.handle(event as TodoThreadLinks.FollowedEvent, asked);

const tick = TestClock.adjust("1 second").pipe(Effect.andThen(DateTime.now));
const chips = (todos: ReadonlyArray<Todo>) =>
  todos.map((todo) => formatComposerContextReference(todoContextRecord(todo))).join(" ");
const runOf = (messageId: string) => RunId.make(`run of ${messageId}`);

const written = (
  id: string,
  runId: RunId,
  todos: ReadonlyArray<Todo>,
  updatedAt: DateTime.Utc,
  text = chips(todos),
) => ({
  id: MessageId.make(id),
  runId,
  role: "user",
  text,
  context: { version: 1, records: todos.map(todoContextRecord) },
  updatedAt,
});
/** Publishes a message, as it is or written anew, for a run that is in this state. */
const publish = Effect.fnUntraced(function* (
  threadId: ThreadId,
  message: ReturnType<typeof written>,
  status: string,
  asked = threads,
) {
  const occurredAt = yield* tick;
  runs.set(message.runId, {
    status,
    startedAt: status === "running" || status === "completed" ? occurredAt : null,
  });
  messages.set(message.id, message);
  yield* handle({ type: "message.updated", threadId, occurredAt, payload: message }, asked);
});
const send = Effect.fnUntraced(function* (
  id: string,
  threadId: ThreadId,
  todos: ReadonlyArray<Todo>,
  {
    status = "starting",
    runId = runOf(id),
    text,
  }: {
    status?: string;
    runId?: RunId;
    text?: string;
  } = {},
) {
  yield* publish(threadId, written(id, runId, todos, yield* tick, text), status);
});
const runIs = Effect.fnUntraced(function* (
  runId: RunId,
  threadId: ThreadId,
  status: string,
  startedAt: DateTime.Utc | null = null,
) {
  const occurredAt = yield* tick;
  runs.set(runId, { status, startedAt });
  yield* handle({
    type: "run.updated",
    threadId,
    occurredAt,
    payload: { id: runId, status, startedAt },
  });
});

/** Each item as "text:status", with its thread. */
const shown = Effect.gen(function* () {
  const todos = yield* ProjectTodos.ProjectTodos;
  const list = yield* todos.list({ projectId: app });
  return list.todos
    .map(({ text, status, threadId }) => `${text}:${status}${threadId ? ` ${threadId}` : ""}`)
    .sort();
});
const shows = Effect.fnUntraced(function* (...wanted: ReadonlyArray<string>) {
  assert.deepStrictEqual(yield* shown, wanted);
});
const completes = Effect.fnUntraced(function* (
  todo: Todo,
  threadId: ThreadId,
  runId: RunId,
  idleHolder?: ThreadId,
) {
  const todos = yield* ProjectTodos.ProjectTodos;
  yield* tick;
  return yield* todos.complete(
    todo.id,
    { threadId, projectId: app, runId, idleHolder },
    todoRevision(todo.text),
  );
});

it.effect("keeps each project's list apart, for clients, agents and dragged items", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const first = yield* todos.add({ projectId: app, text: "Fix the sidebar" });
    const dragon = yield* todos.add({ projectId: game, text: "Balance the dragon" });

    assert.deepStrictEqual((yield* todos.list({ projectId: app })).todos, [first]);
    assert.deepStrictEqual((yield* todos.list({ projectId: game })).todos, [dragon]);

    // An agent can only finish its own project's items, even when it knows another id.
    const foreign = yield* completes(dragon, threadA, runOf("m")).pipe(Effect.flip);
    assert.include(foreign.message, "no to-do with id");

    // A chip dragged into another project's thread does not link the item to it.
    yield* send("m", threadA, [dragon]);
    assert.deepStrictEqual((yield* todos.list({ projectId: game })).todos, [dragon]);
    assert.deepStrictEqual((yield* todos.list({ projectId: app })).todos, [first]);
  }).pipe(Effect.provide(layer())),
);

it.effect("follows an item from message to completion", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const todo = yield* todos.add({ projectId: app, text: "a" });

    yield* send("m1", threadA, [todo]);
    yield* shows("a:doing thread-a");

    // A message in another thread, as each model of one send gets, does not take an item that is
    // being done, and undoing that message's turn changes nothing. Nor does a later turn of its own.
    working.add(threadA);
    for (const [id, threadId] of [
      ["other", threadB],
      ["follow-up", threadA],
    ] as const) {
      yield* send(id, threadId, [todo]);
      yield* runIs(runOf(id), threadId, "rolled_back");
      yield* shows("a:doing thread-a");
    }

    // Only the thread that has the item may finish it.
    const taken = yield* completes(todo, threadB, runOf("other")).pipe(Effect.flip);
    assert.include(taken.message, "Another thread");
    // The user rewords it while the thread works. The thread says which words it worked from, so
    // its completion is refused, however often it tries, until it names the new ones.
    const reworded = yield* todos.update({ id: todo.id, text: "a, and b" });
    for (const _attempt of [1, 2]) {
      const stale = yield* completes(todo, threadA, runOf("m1")).pipe(Effect.flip);
      assert.include(stale.message, `${reworded.text}\n`);
      assert.include(stale.message, todoRevision(reworded.text));
    }
    yield* shows("a, and b:doing thread-a");
    const done = yield* completes(reworded, threadA, runOf("m1"));
    assert.strictEqual(done.status, "done");
    assert.isDefined(done.completedAt);

    // The same message is published again while its turn runs; it must not reopen the item.
    yield* publish(threadA, messages.get("m1")!, "running");
    yield* shows("a, and b:done thread-a");
    // Sending a finished item again, from any thread, does.
    yield* send("m2", threadB, [todo]);
    yield* shows("a, and b:doing thread-b");

    // A thread that moves to another project gives back what it was doing in the one it left. So
    // does one that continues on another machine, is archived or is deleted.
    const renamed = { type: "thread.metadata-updated", payload: { projectId: app } };
    yield* handle({ ...renamed, threadId: threadB });
    yield* shows("a, and b:doing thread-b");
    for (const event of [
      { ...renamed, payload: { projectId: game } },
      { ...renamed, payload: { projectId: app, handoff: { state: "departed" } } },
      { type: "thread.archived" },
      { type: "thread.deleted" },
    ]) {
      yield* send("before it goes", threadB, [todo]);
      yield* shows("a, and b:doing thread-b");
      yield* tick;
      yield* handle({ ...event, threadId: threadB });
      yield* shows("a, and b:todo");
    }

    // A chip that still holds older words is refused too, and so is an item the user took back
    // while its thread was working.
    yield* send("stale chip", threadB, [todo]);
    yield* todos.update({ id: todo.id, status: "todo" });
    const stale = yield* completes(todo, threadB, runOf("stale chip")).pipe(Effect.flip);
    assert.include(stale.message, reworded.text);
    yield* completes(reworded, threadB, runOf("stale chip"));
    yield* shows("a, and b:done thread-b");
    // One the user ticked off stays theirs when a thread completes it again.
    yield* todos.update({ id: todo.id, status: "todo" });
    yield* todos.update({ id: todo.id, status: "done" });
    yield* completes(reworded, threadA, runOf("m1"));
    yield* shows("a, and b:done");
  }).pipe(Effect.provide(layer())),
);

it.effect("puts an item in Doing when an agent gets its message, and not before", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const a = yield* todos.add({ projectId: app, text: "a" });
    const b = yield* todos.add({ projectId: app, text: "b" });

    // A message in the queue changes nothing, also when it is edited, or when a stop holds it.
    const queued = runOf("waits");
    yield* send("waits", threadA, [a], { status: "queued" });
    yield* send("waits", threadA, [a, b], { status: "queued" });
    yield* runIs(queued, threadA, "queued");
    yield* shows("a:todo", "b:todo");
    // What was finished since the message was written stays so when its turn begins.
    yield* todos.update({ id: a.id, status: "done" });
    yield* runIs(queued, threadA, "preparing");
    yield* shows("a:done", "b:doing thread-a");
    // That turn never starts: no agent read the message. A setup tried again reuses the run.
    for (const ended of ["failed", "interrupted", "cancelled"]) {
      yield* runIs(queued, threadA, ended);
      yield* shows("a:done", "b:todo");
      yield* runIs(queued, threadA, "starting");
      yield* shows("a:done", "b:doing thread-a");
    }
    // A steer that restarts a turn says "starting" too. The turn had its items from its start, so
    // one the user took from it stays in To do.
    yield* todos.update({ id: b.id, status: "todo" });
    yield* runIs(queued, threadA, "starting", yield* tick);
    yield* shows("a:done", "b:todo");

    // "Send now" cancels the message's own run and hands the message to the running turn. Written
    // after the item was finished, it asks for it again, and so does an edit of a waiting one.
    yield* send("sent now", threadA, [a], { status: "queued" });
    yield* runIs(runOf("sent now"), threadA, "cancelled");
    yield* shows("a:done", "b:todo");
    yield* send("sent now", threadA, [a], { status: "running", runId: queued });
    yield* shows("a:doing thread-a", "b:todo");

    // An edit made the message a command. Its records stay, but its text no longer links the
    // item, so no agent is told to do it.
    yield* send("command", threadA, [b], { text: "/compact" });
    // Nor is one told by a message that was withdrawn before the follower heard of it.
    yield* send("withdrawn", threadA, [b], { status: "cancelled" });
    yield* shows("a:doing thread-a", "b:todo");
  }).pipe(Effect.provide(layer())),
);

it.effect("undoes what a rewound turn did", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const a = yield* todos.add({ projectId: app, text: "a" });
    const b = yield* todos.add({ projectId: app, text: "b" });
    const [first, second] = [runOf("first"), runOf("second")];
    const rewind = (runId: RunId, threadId = threadA) =>
      Effect.flatMap(tick, (at) => runIs(runId, threadId, "rolled_back", at));

    // What the turn was sent goes back to To do, finished or not, and steered into it or not.
    yield* send("first", threadA, [a]);
    yield* send("steered", threadA, [b], { status: "running", runId: first });
    yield* completes(a, threadA, first);
    yield* shows("a:done thread-a", "b:doing thread-a");
    yield* rewind(first);
    yield* shows("a:todo", "b:todo");
    // So does what it took from the list unsent. What the user ticked stays.
    yield* completes(a, threadA, first);
    yield* send("first", threadA, [b]);
    yield* todos.update({ id: b.id, status: "done" });
    yield* rewind(first);
    yield* shows("a:todo", "b:done thread-a");

    // One that a later turn finished is open again with the turn that was sent it, and in To do
    // once that turn is rewound as well, in either order.
    for (const order of [
      [second, first],
      [first, second],
    ]) {
      yield* send("first", threadA, [a]);
      yield* completes(a, threadA, second);
      yield* rewind(order[0]!);
      yield* shows(order[0] === second ? "a:doing thread-a" : "a:done thread-a", "b:done thread-a");
      yield* rewind(order[1]!);
      yield* shows("a:todo", "b:done thread-a");
    }

    // One a thread finished for another that had stopped goes back to that one.
    yield* send("first", threadA, [a]);
    yield* completes(a, threadB, second, threadA);
    yield* shows("a:done thread-b", "b:done thread-a");
    yield* rewind(second, threadB);
    yield* shows("a:doing thread-a", "b:done thread-a");
    // Not if that one moved to another project since, where its agent cannot complete it.
    yield* completes(a, threadB, second, threadA);
    projects.set(threadA, game);
    yield* rewind(second, threadB);
    yield* shows("a:todo", "b:done thread-a");
  }).pipe(Effect.provide(layer())),
);

it.effect("gives an item to another thread only when its own has stopped", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const todo = yield* todos.add({ projectId: app, text: "a" });
    const waiting = runOf("waits");
    yield* send("waits", threadA, [todo], { status: "queued" });
    yield* send("to b", threadB, [todo]);

    // It stays with a thread at work, and with a stopped one until another agent gets it.
    working.add(threadB);
    yield* runIs(waiting, threadA, "starting");
    yield* shows("a:doing thread-b");
    working.delete(threadB);
    yield* send("waits", threadA, [todo], { status: "queued" });
    yield* shows("a:doing thread-b");
    yield* runIs(waiting, threadA, "starting");
    yield* shows("a:doing thread-a");
    // The same for a message sent at once, and for one sent into a running turn.
    yield* send("at once", threadB, [todo]);
    yield* shows("a:doing thread-b");
    yield* send("steered", threadA, [todo], { status: "running", runId: waiting });
    yield* shows("a:doing thread-a");
    // Also when that turn has ended before the follower hears of it.
    yield* publish(threadB, written("quick", runOf("quick"), [todo], yield* tick), "completed");
    yield* shows("a:doing thread-b");

    // At start, a thread that is still there keeps its items; one that is gone gives them back.
    yield* TodoThreadLinks.releaseGone(threads);
    yield* shows("a:doing thread-b");
    projects.delete(threadB);
    yield* TodoThreadLinks.releaseGone(threads);
    yield* shows("a:todo");

    // An event is tried again when reading fails, and given up on without stopping the next.
    let reads = 0;
    const busy = (fails: number) => ({
      ...threads,
      projectOf: () => (reads++ < fails ? Effect.fail("database is busy") : Effect.succeed(app)),
    });
    for (const [fails, outcome] of [
      [1, "a:doing thread-a"],
      [99, "a:todo"],
    ] as const) {
      reads = 0;
      yield* todos.update({ id: todo.id, status: "todo" });
      const message = written("busy", runOf("busy"), [todo], yield* tick);
      const trying = yield* publish(threadA, message, "starting", busy(fails)).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("10 seconds");
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(trying);
      yield* shows(outcome);
    }
  }).pipe(Effect.provide(layer())),
);

it.effect("follows the stored events, and comes back after the last one it handled", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const until = (...wanted: ReadonlyArray<string>) =>
      todos.subscribeList({ projectId: app }).pipe(
        Stream.map((list) => list.todos.map((todo) => `${todo.text}:${todo.status}`).sort()),
        Stream.filter((seen) => seen.join() === wanted.join()),
        Stream.take(1),
        Stream.runDrain,
      );
    const orphan = yield* todos.add({ projectId: app, text: "orphan" });
    const sent = yield* todos.add({ projectId: app, text: "sent" });
    const waits = yield* todos.add({ projectId: app, text: "waits" });
    // Left in Doing by a thread that went away while the server was down.
    yield* send("before the restart", threadB, [orphan]);
    yield* shows("orphan:doing thread-b", "sent:todo", "waits:todo");

    const at = yield* tick;
    const message = (id: string, runId: string, todo: Todo) => ({
      type: "message.updated",
      threadId: threadA,
      occurredAt: at,
      payload: written(id, RunId.make(runId), [todo], at),
    });
    const run = (id: string, status: string) => ({
      type: "run.updated",
      threadId: threadA,
      occurredAt: at,
      payload: { id, status, startedAt: null },
    });
    const log = [
      { sequence: 5, event: { type: "message.updated", payload: { role: "assistant" } } },
      { sequence: 6, event: message("m1", "run-1", sent) },
      { sequence: 7, event: message("m2", "run-2", waits) },
      { sequence: 8, event: run("run-3", "starting") },
      { sequence: 9, event: { type: "thread.archived", threadId: threadA } },
    ];
    const asked: Array<number | undefined> = [];
    const broke = yield* Deferred.make<void>();
    const archive = yield* Deferred.make<void>();
    const engine = {
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed(
          threadId === threadA ? { projectId: app, archivedAt: null, deletedAt: null } : null,
        ),
      // The first message's turn runs, the second's waits, and the third's begins.
      getThreadRecords: (
        _threadId: ThreadId,
        _kinds: unknown,
        only: { runIds?: ReadonlyArray<string>; messageRunIds?: ReadonlyArray<string> },
      ) =>
        Effect.succeed({
          runs: [
            { id: "run-1", status: "running", startedAt: at },
            { id: "run-2", status: "queued", startedAt: null },
          ].filter((run) => only.runIds?.includes(run.id)),
          messages: [message("m3", "run-3", orphan).payload].filter((sent) =>
            only.messageRunIds?.includes(sent.runId),
          ),
        }),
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

    yield* Deferred.await(broke);
    yield* until("orphan:todo", "sent:doing", "waits:todo");
    // Twice, in case the follower starts its wait after the first.
    yield* TestClock.adjust("5 seconds");
    yield* TestClock.adjust("5 seconds");
    yield* until("orphan:doing", "sent:doing", "waits:todo").pipe(Effect.timeout("10 seconds"));
    yield* Deferred.succeed(archive, undefined);
    yield* until("orphan:todo", "sent:todo", "waits:todo");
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
    yield* send("over", threadA, [finished]);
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
    yield* runIs(agent.runId, threadA, "rolled_back");
    assert.deepStrictEqual(
      [yield* statusOf(finished.id), yield* statusOf(listed.id)],
      ["doing", "todo"],
    );
    yield* todos.complete(finished.id, agent, todoRevision(finished.text));
    yield* runIs(agent.runId, threadA, "rolled_back");
    yield* runIs(runOf("over"), threadA, "rolled_back");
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
