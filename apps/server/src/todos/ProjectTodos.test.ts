import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type Todo, TodoError, todoRevision } from "@t3tools/contracts/todo";
import {
  formatComposerContextReference,
  todoContextRecord,
} from "@t3tools/shared/composerContextReferences";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { lastSent } from "../mcp/toolkits/todos/handlers.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectTodos from "./ProjectTodos.ts";
import * as TodoThreadLinks from "./TodoThreadLinks.ts";

const app = ProjectId.make("project-app");
const game = ProjectId.make("project-game");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const threadC = ThreadId.make("thread-c");

/** What the follower finds when it asks about the threads. Each test starts empty. */
const projects = new Map<ThreadId, ProjectId>();
const working = new Set<ThreadId>();
const over = new Set<ThreadId>();

const seed = Effect.gen(function* () {
  projects.clear();
  working.clear();
  over.clear();
  projects.set(threadA, app).set(threadB, app).set(threadC, app);
  const sql = yield* SqlClient.SqlClient;
  // Tasks are only added to a project that is there.
  for (const id of [app, game]) {
    yield* sql`
      INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${id}, ${id}, ${id}, '[]', '2026-12-31', '2026-12-31')`;
  }
});
const layer = () =>
  Layer.merge(ProjectTodos.layer, Layer.effectDiscard(seed)).pipe(
    Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
  );

const threads = {
  placeOf: (threadId: ThreadId) =>
    Effect.sync(() => {
      const projectId = projects.get(threadId);
      return projectId === undefined ? null : { projectId, over: over.has(threadId) };
    }),
  keeps: (threadId: ThreadId) => Effect.succeed(working.has(threadId)),
  resent: () => Effect.undefined,
} as TodoThreadLinks.Threads<string>;
const tick = TestClock.adjust("1 second").pipe(Effect.andThen(DateTime.now));
/** An event is followed as it happens, unless it says when it did. */
const handle = Effect.fnUntraced(function* (event: object, asked = threads) {
  const occurredAt = yield* DateTime.now;
  yield* TodoThreadLinks.handle({ occurredAt, ...event } as TodoThreadLinks.FollowedEvent, asked);
});
const chips = (todos: ReadonlyArray<Todo>) =>
  todos.map((todo) => formatComposerContextReference(todoContextRecord(todo))).join(" ");
const runOf = (messageId: string) => RunId.make(`run of ${messageId}`);

interface Sent {
  /** Steered into this turn, in place of one of its own. */
  readonly into?: RunId;
  readonly text?: string;
}
const message = (id: string, todos: ReadonlyArray<Todo>, { into, text }: Sent = {}) => ({
  messageId: MessageId.make(id),
  runId: into ?? runOf(id),
  role: "user",
  text: text ?? chips(todos),
  context: {
    version: 1,
    records: todos.map((todo) => ({
      ...todoContextRecord(todo),
      ...(todo.shared === undefined ? {} : { shared: todo.shared }),
    })),
  },
});
/** An agent gets a message, as its turn begins or while it runs, or is yet to read it. */
const send = Effect.fnUntraced(function* (
  id: string,
  threadId: ThreadId,
  todos: ReadonlyArray<Todo>,
  {
    completedAt,
    status = "completed",
    ...sent
  }: Sent & { completedAt?: DateTime.Utc; status?: string } = {},
  asked = threads,
) {
  const occurredAt = yield* tick;
  const item = { ...message(id, todos, sent), type: "user_message", threadId, status };
  const payload = { ...item, completedAt: completedAt ?? occurredAt };
  yield* handle({ type: "turn-item.updated", threadId, occurredAt, payload }, asked);
});
const runIs = Effect.fnUntraced(function* (runId: RunId, threadId: ThreadId, status: string) {
  const payload = { id: runId, status };
  yield* handle({ type: "run.updated", threadId, occurredAt: yield* tick, payload });
});

/** An item as "text:status", with its thread. */
const described = ({ text, status, threadId }: Todo) =>
  `${text}:${status}${threadId ? ` ${threadId}` : ""}`;
const shown = Effect.gen(function* () {
  const todos = yield* ProjectTodos.ProjectTodos;
  const list = yield* todos.list({ projectId: app });
  return list.todos.map(described).sort();
});
const shows = Effect.fnUntraced(function* (...wanted: ReadonlyArray<string>) {
  assert.deepStrictEqual(yield* shown, wanted);
});
const completes = Effect.fnUntraced(function* (
  todo: Todo,
  threadId: ThreadId,
  runId: RunId,
  {
    idle = [],
    sent = "unread",
    ...record
  }: {
    idle?: ReadonlyArray<ThreadId>;
    completedAt?: string | undefined;
    shared?: string;
    /** The message of its thread that `completedAt` and `shared` are from. */
    sent?: string;
  } = {},
) {
  const todos = yield* ProjectTodos.ProjectTodos;
  yield* tick;
  return yield* todos.complete(
    todo.id,
    { threadId, projectId: app, runId, idle, sent: { ...record, messageId: MessageId.make(sent) } },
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
    assert.include(foreign.message, "no task with id");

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
    // Finished stays finished, whatever message still has it.
    yield* send("m2", threadB, [todo]);
    yield* shows("a, and b:done thread-a");

    // A chip that still holds older words is refused too, and so is an item the user took back
    // while its thread was working.
    yield* todos.update({ id: todo.id, status: "todo" });
    yield* send("stale chip", threadB, [todo]);
    yield* todos.update({ id: todo.id, status: "todo" });
    const stale = yield* completes(todo, threadB, runOf("stale chip")).pipe(Effect.flip);
    assert.include(stale.message, reworded.text);
    yield* completes(reworded, threadB, runOf("stale chip"));
    yield* shows("a, and b:done thread-b");
    // One the user ticked off stays theirs when a thread completes it again.
    yield* todos.update({ id: todo.id, status: "todo" });
    yield* todos.update({ id: todo.id, status: "done" });
    assert.isUndefined((yield* completes(reworded, threadA, runOf("m1"))).byThread);
    yield* shows("a, and b:done thread-b");
  }).pipe(Effect.provide(layer())),
);

it.effect("has a finished item done again only for a message that was sent it as finished", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const todo = yield* todos.add({ projectId: app, text: "a" });
    const done = yield* completes(todo, threadA, runOf("m1"));
    yield* send("again", threadB, [done]);
    yield* shows("a:doing thread-b");
    // Only that completion: a window that is behind neither takes the item from the thread that
    // has it nor opens it once more.
    working.add(threadB);
    yield* send("behind", threadA, [done]);
    yield* shows("a:doing thread-b");
    const redone = yield* completes(todo, threadB, runOf("again"));
    // Completed once more, unasked, it still is that completion, which a waiting message may be
    // sent to redo. An agent may have done so before the follower has its message, which then
    // changes nothing, also when it is of the same turn. Rewound, it is open.
    // Completed once more, nothing changes, and the clients are not sent the list for it.
    const heard = yield* todos
      .subscribeList({ projectId: app })
      .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
    const repeated = yield* completes(todo, threadA, runOf("m1"));
    assert.deepStrictEqual(repeated, redone);
    yield* tick;
    const next = yield* todos.add({ projectId: app, text: "next" });
    assert.strictEqual((yield* Fiber.join(heard))[1]?.todos[0]?.text, "next");
    yield* todos.delete(next.id);
    for (const runId of [runOf("quick"), runOf("again")]) {
      const { completedAt } = (yield* todos.find(app, todo.id))!;
      const message = { ...redone, completedAt };
      const old = { ...todo, text: "older words" };
      const refused = yield* completes(old, threadB, runId, { completedAt }).pipe(Effect.flip);
      assert.include(refused.message, "It now reads:\na\n");
      yield* completes(todo, threadB, runId, { completedAt });
      yield* send("quick", threadB, [message], { into: runId });
      yield* shows("a:done thread-b");
    }
    yield* send("behind", threadA, [done]);
    yield* shows("a:done thread-b");
    yield* todos.update({ id: todo.id, status: "todo" });
    yield* send("m2", threadB, [todo]);
    yield* shows("a:doing thread-b");
  }).pipe(Effect.provide(layer())),
);

it.effect("takes an item back from a thread that leaves, until that thread goes on here", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const todo = yield* todos.add({ projectId: app, text: "a" });
    yield* send("m1", threadB, [todo]);
    // It moved to another project, continues on another machine, is archived, settled or deleted.
    // What it did is still linked where it can be opened from this project. An event that is read
    // again at start says nothing of the thread as it is now.
    const types = [
      "thread.metadata-updated",
      "thread.archived",
      "thread.unarchived",
      "thread.settled",
      "thread.unsettled",
      "thread.pinned",
      "thread.guest-share-updated",
      "thread.deleted",
    ];
    for (const type of types) yield* handle({ type, threadId: threadB });
    yield* shows("a:doing thread-b");
    for (const type of types) {
      for (const [place, outcome] of [
        [{ projectId: app, over: true }, "a:todo thread-b"],
        [{ projectId: game, over: false }, "a:todo"],
        [null, "a:todo"],
      ] as const) {
        yield* send(`before ${type}, ${outcome}, ${place?.projectId}`, threadB, [todo]);
        yield* shows("a:doing thread-b");
        yield* tick;
        const gone = { ...threads, placeOf: () => Effect.succeed(place) };
        yield* handle({ type, threadId: threadB }, gone);
        yield* shows(outcome);
        yield* handle({ type, threadId: threadB });
        yield* shows(place?.over ? "a:doing thread-b" : outcome);
      }
    }
  }).pipe(Effect.provide(layer())),
);

it.effect("puts an item in Doing when an agent gets its message, and not before", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const a = yield* todos.add({ projectId: app, text: "a" });
    const b = yield* todos.add({ projectId: app, text: "b" });

    // One steered into a turn that its agent is yet to read, or that Stop dropped, moves nothing.
    for (const status of ["pending", "cancelled"]) {
      yield* send("steer", threadA, [a, b], { into: runOf("running"), status });
      yield* shows("a:todo", "b:todo");
    }
    // What was finished meanwhile stays so when its agent gets it.
    yield* todos.update({ id: a.id, status: "done" });
    yield* send("waits", threadA, [a, b]);
    yield* shows("a:done", "b:doing thread-a");

    // A turn that fails or is stopped before it starts keeps its item: its message is still
    // there, and a setup that is tried again continues it.
    for (const status of ["failed", "preparing", "starting", "interrupted"]) {
      yield* runIs(runOf("waits"), threadA, status);
      yield* shows("a:done", "b:doing thread-a");
    }
    // One the user takes from it stays in To do, whatever its turn goes on to do.
    const before = yield* tick;
    yield* tick;
    yield* todos.update({ id: b.id, status: "todo" });
    yield* runIs(runOf("waits"), threadA, "starting");
    yield* send("waits", threadA, [b], { completedAt: before });
    yield* shows("a:done", "b:todo thread-a");

    // An edit made one a command. Its records stay, but its text no longer links the item, so no
    // agent is told to do it.
    yield* send("command", threadA, [b], { text: "/compact" });
    yield* shows("a:done", "b:todo thread-a");
  }).pipe(Effect.provide(layer())),
);

it.effect("puts what a rewound turn took or completed back in To do", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const [a, b, c] = yield* Effect.forEach(["a", "b", "c"], (text) =>
      todos.add({ projectId: app, text }),
    );
    const [first, second] = [runOf("first"), runOf("second")];
    const rewind = (runId: RunId) => runIs(runId, threadA, "rolled_back");

    // Sent to the turn or steered into it, finished or not. What the user ticked stays.
    yield* send("first", threadA, [a!, c!]);
    yield* send("steered", threadA, [b!], { into: first });
    yield* completes(a!, threadA, first);
    yield* todos.update({ id: c!.id, status: "done" });
    yield* rewind(first);
    yield* shows("a:todo", "b:todo", "c:done thread-a");

    // One that a later turn finished, for its own thread or for another that had stopped, is open
    // again when that turn is rewound, and only then.
    for (const [threadId, holder] of [
      [threadA, threadB],
      [threadB, threadA],
    ] as const) {
      yield* send("first", threadA, [a!]);
      yield* completes(a!, threadId, second, { idle: [holder] });
      // Completed once more, that one is not this turn's.
      yield* completes(c!, threadId, second);
      yield* rewind(first);
      yield* shows(`a:done ${threadId}`, "b:todo", "c:done thread-a");
      yield* rewind(second);
      yield* shows("a:todo", "b:todo", "c:done thread-a");
    }

    // What a thread finished here stays finished when it is rewound in the project it moved to.
    yield* send("first", threadA, [a!]);
    yield* completes(a!, threadA, first);
    const elsewhere = Effect.succeed({ projectId: game, over: false });
    const moved = { ...threads, placeOf: () => elsewhere };
    yield* handle({ type: "thread.metadata-updated", threadId: threadA }, moved);
    yield* rewind(first);
    yield* shows("a:done", "b:todo", "c:done");
  }).pipe(Effect.provide(layer())),
);

it.effect(
  "gives an item to the first agent that gets it, and on only when its thread stopped",
  () =>
    Effect.gen(function* () {
      const todos = yield* ProjectTodos.ProjectTodos;
      const todo = yield* todos.add({ projectId: app, text: "a" });
      yield* send("to b", threadB, [todo]);
      // Above one that was added later and has been in Doing for longer.
      const newer = yield* todos.add({ projectId: app, text: "newer" });
      yield* send("newer", threadB, [newer]);
      yield* todos.update({ id: todo.id, status: "todo" });
      yield* send("to b", threadB, [todo]);
      const { todos: doing } = yield* todos.list({ projectId: app });
      assert.deepStrictEqual(
        doing.map(({ text }) => text),
        ["a", "newer"],
      );
      yield* todos.delete(newer.id);
      // At work with it, that one keeps it from a message whose turn comes later.
      working.add(threadB);
      yield* send("late", threadA, [todo]);
      yield* shows("a:doing thread-b");
      // Stopped, it gives it to the next agent that gets it, as its turn begins or while it runs.
      working.clear();
      yield* send("again", threadA, [todo]);
      yield* shows("a:doing thread-a");
      yield* send("steered", threadB, [todo], { into: runOf("to b") });
      yield* shows("a:doing thread-b");

      // At start, a thread that is still there keeps its items; one that is gone gives them back.
      yield* TodoThreadLinks.catchUp(threads);
      yield* shows("a:doing thread-b");
      projects.delete(threadB);
      yield* TodoThreadLinks.catchUp(threads);
      yield* shows("a:todo");

      // Followed late: a message received after the other one stopped takes the item all the same,
      // and one received before that does not. At start, when it stopped is not known.
      projects.set(threadB, app);
      const settled = (occurredAt: DateTime.Utc) =>
        handle({ type: "thread.settled", threadId: threadB, occurredAt });
      for (const [id, follow, early] of [
        ["event", settled, "a:todo thread-b"],
        ["start", () => TodoThreadLinks.catchUp(threads), "a:doing thread-a"],
      ] as const) {
        over.clear();
        yield* todos.update({ id: todo.id, status: "todo" });
        yield* tick;
        yield* send(`to b, ${id}`, threadB, [todo]);
        const before = yield* tick;
        const occurredAt = yield* tick;
        over.add(threadB);
        const after = yield* tick;
        yield* tick;
        yield* follow(occurredAt);
        yield* send(`before, ${id}`, threadA, [todo], { completedAt: before });
        yield* shows(early);
        yield* send(`after, ${id}`, threadA, [todo], { completedAt: after });
        yield* shows("a:doing thread-a");
      }
      over.clear();

      // An event is tried again when reading fails, and given up on without stopping the next.
      let reads = 0;
      const busy = (fails: number) => ({
        ...threads,
        placeOf: (threadId: ThreadId) =>
          reads++ < fails ? Effect.fail("database is busy") : threads.placeOf(threadId),
      });
      for (const [fails, outcome] of [
        [1, "a:doing thread-a"],
        [99, "a:todo thread-a"],
      ] as const) {
        reads = 0;
        yield* todos.update({ id: todo.id, status: "todo" });
        const trying = yield* send("busy", threadA, [todo], {}, busy(fails)).pipe(Effect.forkChild);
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
        Stream.map((list) => list.todos.map(described).sort()),
        Stream.filter((seen) => seen.join() === wanted.join()),
        Stream.take(1),
        Stream.runDrain,
      );
    const orphan = yield* todos.add({ projectId: app, text: "orphan" });
    const sent = yield* todos.add({ projectId: app, text: "sent" });
    const late = yield* todos.add({ projectId: app, text: "late" });
    const resumed = yield* todos.add({ projectId: app, text: "resumed" });
    const kept = yield* todos.add({ projectId: app, text: "kept" });
    yield* send("before", threadC, [kept, late]);
    // Left in Doing by a thread that went away while the server was down, and by one that continues
    // on another machine.
    yield* send("before the restart", threadB, [orphan]);
    const threadD = ThreadId.make("thread-d");
    projects.set(threadD, app);
    const moved = yield* todos.add({ projectId: app, text: "moved" });
    yield* send("before it moved", threadD, [moved]);
    const c = "kept:doing thread-c";
    const lateC = "late:doing thread-c";
    yield* shows(
      c,
      lateC,
      "moved:doing thread-d",
      "orphan:doing thread-b",
      "resumed:todo",
      "sent:todo",
    );

    const at = yield* tick;
    const event = (type: string, payload: object) => ({
      type,
      threadId: threadA,
      occurredAt: at,
      payload: { ...payload, threadId: threadA, completedAt: at },
    });
    const item = (id: string, todo: Todo, status: string) =>
      event("turn-item.updated", { ...message(id, [todo]), type: "user_message", status });
    const log = [
      { sequence: 5, event: event("message.updated", { role: "assistant", runId: runOf("m1") }) },
      { sequence: 6, event: item("m1", sent, "completed") },
      // Its thread was told that another one has the task, which was at work then.
      { sequence: 7, event: item("m2", kept, "completed") },
      { sequence: 8, event: event("run.updated", { id: runOf("m1"), status: "rolled_back" }) },
      { sequence: 9, event: item("m3", orphan, "pending") },
      // That thread has stopped by now, so a message from after the start takes its task.
      { sequence: 10, event: item("m4", late, "completed") },
      // Resume sends again what "unsent" could not, and has no words or tasks of its own.
      {
        sequence: 11,
        event: event("turn-item.updated", {
          ...message("resume", [], { text: "" }),
          type: "user_message",
          status: "completed",
        }),
      },
      { sequence: 12, event: event("thread.archived", {}) },
    ];
    const asked: Array<number | undefined> = [];
    const broke = yield* Deferred.make<void>();
    const archive = yield* Deferred.make<void>();
    let archivedAt: string | null = null;
    const engine = {
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed(
          threadId === threadB
            ? null
            : {
                projectId: app,
                archivedAt: threadId === threadA ? archivedAt : null,
                deletedAt: null,
                handoff: threadId === threadD ? { state: "departed" } : null,
              },
        ),
      getThreadRecords: () =>
        Effect.succeed({
          runs: [
            { id: runOf("unsent"), userMessageId: "unsent" },
            { id: runOf("resume"), manualContinuationOfRunId: runOf("unsent") },
          ],
          attempts: [],
          providerTurns: [],
        }),
      getMessagesById: (_threadId: ThreadId, [id]: ReadonlyArray<string>) =>
        Effect.succeed(new Map([[id, { ...message(id!, [resumed]), id }]])),
    };
    const store = {
      // The server stopped before it handled the last of these.
      latestApplicationSequence: Effect.succeed(8),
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
    const movedD = "moved:todo thread-d";
    yield* until(c, lateC, movedD, "orphan:todo", "resumed:todo", "sent:doing thread-a");
    // Twice, in case the follower starts its wait after the first.
    yield* TestClock.adjust("5 seconds");
    yield* TestClock.adjust("5 seconds");
    yield* until(
      c,
      "late:doing thread-a",
      movedD,
      "orphan:todo",
      "resumed:doing thread-a",
      "sent:todo",
    ).pipe(Effect.timeout("10 seconds"));
    archivedAt = DateTime.formatIso(at);
    yield* Deferred.succeed(archive, undefined);
    yield* until(
      c,
      "late:todo thread-a",
      movedD,
      "orphan:todo",
      "resumed:todo thread-a",
      "sent:todo",
    ).pipe(Effect.timeout("10 seconds"));
    // The second connection starts after the last event the first one handled.
    assert.deepStrictEqual(asked, [0, 6]);
  }).pipe(Effect.provide(layer())),
);

/**
 * The other tests write the events by hand; these take them from the orchestrator, with thread A in
 * it. Its agent ends a turn when it is told to, and says later whether it read a steer.
 */
const makeEngine = Effect.gen(function* () {
  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const started = yield* Queue.unbounded<void>();
  const turnEnds = yield* Queue.unbounded<void>();
  const steers = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterSteerInput>();
  const receipts = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const codex = makeCapturingCodexAdapter(turns, {
    response: "Done.",
    modelSelection,
    holdTurn: Queue.offer(started, undefined).pipe(Effect.andThen(Queue.take(turnEnds))),
  });
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    ...codex,
    openSession: (input) =>
      Effect.map(codex.openSession(input), (session) => ({
        ...session,
        reportsSteerAcceptance: true,
        events: Stream.merge(session.events, Stream.fromQueue(receipts)),
        steerTurn: (steer) => Effect.asVoid(Queue.offer(steers, steer)),
      })),
  };
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "project-todos" },
    ProviderAdapterRegistry.layerSingle(adapter),
    { databaseLayer: Sqlite.layerMemory },
  );
  const layerStores = Layer.merge(
    layer(),
    OrchestrationEventStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
  );
  const live = TodoThreadLinks.layer.pipe(
    Layer.provideMerge(layerOrchestrator.pipe(Layer.provideMerge(layerStores))),
  );
  const begin = Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const engine = yield* Orchestrator.OrchestratorV2;
    const origin = { createdBy: "user", creationSource: "web" } as const;
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId: threadA,
      projectId: app,
      title: "A",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...origin,
    });
    const until = (...wanted: ReadonlyArray<string>) =>
      todos.subscribeList({ projectId: app }).pipe(
        Stream.map((list) => list.todos.map(described).sort()),
        Stream.takeUntil((seen) => seen.join() === wanted.join()),
        Stream.runDrain,
        Effect.timeoutOption("25 seconds"),
        Effect.andThen(shows(...wanted)),
      );
    const dispatch = Effect.fnUntraced(function* (
      todo: Todo,
      type: "start_immediately" | "queue_after_active",
      id = todo.text,
    ) {
      const { messageId, text, context } = message(id, [todo]);
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send ${id}`),
        threadId: threadA,
        messageId,
        text,
        context: context as never,
        attachments: [],
        dispatchMode: { type },
        ...origin,
      });
      const { runs } = yield* engine.getThreadRecords(threadA, ["runs"]);
      return runs.at(-1)!.id;
    });
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const happened = (is: (event: TodoThreadLinks.FollowedEvent) => boolean) =>
      events
        .streamProjectedApplicationEvents({
          afterSequence: 0,
          filter: (stored) => "event" in stored && is(stored.event),
          project: ({ sequence }) => ({ sequence }),
        })
        .pipe(Stream.take(1), Stream.runDrain, Effect.timeout("25 seconds"));
    /** Lets the agent end its turn, which is the last one of the thread. */
    const ends = Effect.gen(function* () {
      const { runs } = yield* engine.getThreadRecords(threadA, ["runs"]);
      yield* Queue.offer(turnEnds, undefined);
      yield* happened(
        ({ type, payload }) =>
          type === "run.updated" &&
          payload.id === runs.at(-1)!.id &&
          payload.status === "completed",
      );
    });
    return { todos, engine, origin, until, dispatch, happened, ends };
  });
  return { driver: codex.driver, started, turnEnds, steers, receipts, turns, live, begin };
});

it.live("follows a thread's own turns, queue and steers", () =>
  Effect.gen(function* () {
    const { driver, started, turnEnds, steers, receipts, turns, live, begin } = yield* makeEngine;
    yield* Effect.gen(function* () {
      const { todos, engine, until, dispatch, happened } = yield* begin;
      const [a, b, c, d, e] = yield* Effect.forEach(["a", "b", "c", "d", "e"], (text) =>
        todos.add({ projectId: app, text }),
      );

      const delivered: Array<string> = [];
      /** Sends one into the turn from the queue; the result reports what became of it. */
      const steer = Effect.fnUntraced(function* (todo: Todo, targetRunId: RunId) {
        const queuedRunId = yield* dispatch(todo, "queue_after_active");
        yield* engine.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(`promote ${todo.text}`),
          threadId: threadA,
          queuedRunId,
          targetRunId,
        });
        const sent = yield* Queue.take(steers).pipe(Effect.timeout("25 seconds"));
        delivered.push(sent.message.text);
        return (status: "completed" | "cancelled") =>
          Queue.offer(receipts, {
            type: "steer.updated",
            driver,
            threadId: sent.threadId,
            runId: sent.runId,
            messageId: sent.message.messageId,
            status,
          });
      });

      const running = yield* dispatch(a!, "start_immediately");
      yield* until("a:doing thread-a", "b:todo", "c:todo", "d:todo", "e:todo");
      // A message sent before the provider has the turn joins it instead of steering it.
      yield* happened(
        ({ type, payload }) => type === "provider-turn.updated" && payload.status === "running",
      );
      yield* dispatch(d!, "queue_after_active");
      const dropped = yield* steer(c!, running);
      // Of another project: the project its thread is in counts for a steer too.
      const dragon = yield* todos.add({ projectId: game, text: "Balance the dragon" });
      yield* Effect.flatMap(steer(dragon, running), (report) => report("completed"));
      yield* todos.update({ id: b!.id, text: "b, reworded" });
      const read = yield* steer(b!, running);
      // What a thread was last sent, as completing asks: not what its agent is yet to read.
      const sent = (todo: Todo) =>
        lastSent(threadA, todo.id).pipe(
          Effect.map((record) => record?.text),
          Effect.provideService(ThreadManagementService.ThreadManagementService, engine as never),
        );
      assert.deepStrictEqual(
        [yield* sent(a!), yield* sent(b!), yield* sent(e!)],
        ["a", undefined, undefined],
      );
      // With the turn, and not with its agent until it has read them. One that waits is in To do.
      yield* shows("a:doing thread-a", "b, reworded:todo", "c:todo", "d:todo", "e:todo");
      yield* dropped("cancelled");
      yield* read("completed");
      yield* until("a:doing thread-a", "b, reworded:doing thread-a", "c:todo", "d:todo", "e:todo");
      // Finished or deleted while their message waited: the agent is told to leave them.
      yield* dispatch(e!, "queue_after_active");
      yield* todos.update({ id: e!.id, status: "done" });
      yield* Queue.offer(turnEnds, undefined);
      yield* until(
        "a:doing thread-a",
        "b, reworded:doing thread-a",
        "c:todo",
        "d:doing thread-a",
        "e:done",
      );
      // Also in a later turn than the one that got it, and not if it was cancelled before it was read.
      assert.deepStrictEqual(
        [yield* sent(a!), yield* sent(b!), yield* sent(c!)],
        ["a", "b", undefined],
      );
      yield* todos.delete(c!.id);
      yield* dispatch(c!, "queue_after_active", "c once more");
      for (const _turn of [d, e]) yield* Queue.offer(turnEnds, undefined);
      yield* Queue.takeN(started, 4).pipe(Effect.timeout("25 seconds"));
      yield* Queue.offer(turnEnds, undefined);
      // A finished one sent as finished is asked for again. One of the project that its thread has
      // left is not asked for.
      const { completedAt } = (yield* todos.find(app, e!.id))!;
      yield* dispatch({ ...e!, completedAt }, "queue_after_active", "e again");
      yield* dispatch(dragon, "queue_after_active", "dragon again");
      yield* Queue.offer(turnEnds, undefined);
      yield* Queue.takeN(started, 2).pipe(Effect.timeout("25 seconds"));
      const starts = yield* Ref.get(turns);
      const told = starts.map(({ text }) => text);
      assert.include(delivered[2], "[Project task: b, reworded; ref=");
      assert.include(delivered[2], todoRevision("b, reworded"));
      for (const text of [told[0], told[1]]) assert.include(text, "call complete_todo(");
      assert.include(told[2], "completed after this message was sent. Do not do it.");
      assert.include(told[3], "deleted after this message was sent. Do not do it.");
      assert.include(told[4], "It was completed before, and the user wants it done again. Do it");
      for (const text of [delivered[1], told[5]])
        assert.include(text, "for another project, which this thread was in");
      assert.deepStrictEqual((yield* todos.find(game, dragon.id))?.status, "todo");
    }).pipe(Effect.provide(live));
  }),
);

it.live("follows a thread that is settled, pinned, answered and deleted", () =>
  Effect.gen(function* () {
    const { live, begin } = yield* makeEngine;
    yield* Effect.gen(function* () {
      const { todos, engine, origin, until, dispatch, ends } = yield* begin;
      const a = yield* todos.add({ projectId: app, text: "a" });
      const b = yield* todos.add({ projectId: app, text: "b" });
      yield* dispatch(b, "start_immediately");
      yield* until("a:todo", "b:doing thread-a");
      yield* todos.update({ id: b.id, status: "done" });
      yield* ends;
      yield* dispatch(a, "start_immediately");
      yield* until("a:doing thread-a", "b:done thread-a");
      yield* ends;
      // Settled, the thread is over: what it did not finish is to do again.
      yield* engine.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle thread-a"),
        threadId: threadA,
      });
      // The link stays, for what it did so far.
      const finished = "b:done thread-a";
      yield* until("a:todo thread-a", finished);
      // A pin reopens it, and it has that one again. So does a reply that names no task.
      const pinned = { type: "thread.pin", commandId: CommandId.make("pin thread-a") } as const;
      yield* engine.dispatch({ ...pinned, threadId: threadA });
      yield* until("a:doing thread-a", finished);
      yield* engine.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle thread-a again"),
        threadId: threadA,
      });
      yield* until("a:todo thread-a", finished);
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("go on"),
        threadId: threadA,
        messageId: MessageId.make("go on"),
        text: "Blue, go on",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        ...origin,
      });
      yield* until("a:doing thread-a", finished);
      yield* ends;
      // The list names the thread of a task, for a client that has not loaded it, until it is gone.
      // A list that is on screen hears of that.
      assert.strictEqual((yield* todos.find(app, b.id))?.threadTitle, "A");
      const unlinked = yield* todos.subscribeList({ projectId: app }).pipe(
        Stream.filter((list) => list.todos.every((todo) => todo.threadId === undefined)),
        Stream.take(1),
        Stream.runDrain,
        Effect.timeout("25 seconds"),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete thread-a"),
        threadId: threadA,
      });
      yield* Fiber.join(unlinked);
      assert.notProperty(yield* todos.find(app, b.id), "threadTitle");
    }).pipe(Effect.provide(live));
  }),
);

const shell = (activityRunStatus: string | null) =>
  Effect.succeed({ status: "idle", activityRunStatus });
const busy = Effect.fail("database is busy");
/** Two items, and what the agent of a message in thread A that links both is told of them. */
const makeDelivery = Effect.gen(function* () {
  const todos = yield* ProjectTodos.ProjectTodos;
  const taken = yield* todos.add({ projectId: app, text: "taken" });
  const own = yield* todos.add({ projectId: app, text: "own" });
  const has = Effect.fnUntraced(function* (status: string, threadId?: ThreadId) {
    const now = yield* todos.find(app, taken.id);
    assert.deepStrictEqual([now?.status, now?.threadId], [status, threadId]);
  });
  /** With `other` as the shell of thread B, and `second` as that of thread C. */
  const delivers = (
    other: Effect.Effect<object, string>,
    {
      mine = Effect.succeed(app),
      list = todos,
      supportsMcpTools = true,
      runId,
      text = chips([taken, own]),
      second = other,
      ...extra
    }: {
      mine?: Effect.Effect<ProjectId, string>;
      list?: typeof todos;
      supportsMcpTools?: boolean;
      runId?: RunId;
      text?: string;
      second?: Effect.Effect<object, string>;
      shared?: ThreadId;
    } = {},
  ) =>
    ProjectTodos.withCurrentTodos(
      Option.some(list),
      {
        getThreadShell: (id) => (id === threadC ? second : other) as never,
        getThreadRecords: (id) =>
          Effect.map(mine, (projectId) => ({ thread: { id, projectId } })) as never,
      },
      { providerSession: { capabilities: { tools: { supportsMcpTools } } } } as never,
      {
        threadId: threadA,
        text,
        context: {
          version: 1,
          records: [taken, own].map((todo) => ({ ...todoContextRecord(todo), ...extra })),
        },
      } as const,
      { messageId: MessageId.make("delivered"), ...(runId === undefined ? {} : { runId }) },
    ).pipe(
      Effect.map(({ context }) =>
        context!.records.map(
          (record) =>
            `${"text" in record ? record.text : ""}${"gone" in record ? ` ${record.gone}` : ""}${"toolless" in record ? " toolless" : ""}`,
        ),
      ),
    );
  return { todos, taken, own, has, delivers };
});
const draft = ThreadId.make("draft");

it.effect("tells a late message's agent what another thread has taken since", () =>
  Effect.gen(function* () {
    const { todos, taken, own, delivers } = yield* makeDelivery;
    yield* send("other", threadB, [taken]);
    yield* send("mine", threadA, [own]);
    yield* todos.update({ id: taken.id, text: "taken, reworded" });
    const asSent = ["taken, reworded", "own"];
    assert.deepStrictEqual(yield* delivers(shell("running")), ["taken, reworded taken", "own"]);
    // One whose thread stopped is this thread's to take.
    assert.deepStrictEqual(yield* delivers(shell(null)), asSent);
    assert.deepStrictEqual(yield* delivers(shell(null), { supportsMcpTools: false }), [
      "taken, reworded toolless",
      "own toolless",
    ]);
    // Sent to several models, it still is the other thread's, which has it from another message.
    const left = ["taken, reworded taken", "own"];
    assert.deepStrictEqual(yield* delivers(shell("running"), { shared: draft }), left);
    // In another project since, it is told to skip them, in the words they were sent with.
    const moved = { mine: Effect.succeed(game) };
    assert.deepStrictEqual(yield* delivers(shell(null), moved), ["taken moved", "own moved"]);
    // Also when the list cannot be read, which otherwise sends a task as it was.
    const unreadable = { ...todos, find: () => Effect.fail(new TodoError({ message: "busy" })) };
    assert.deepStrictEqual(yield* delivers(shell(null), { ...moved, list: unreadable }), [
      "taken moved",
      "own moved",
    ]);
    assert.deepStrictEqual(yield* delivers(shell(null), { list: unreadable }), ["taken", "own"]);
    // What the other thread is at is unknown: it is asked for, and only one thread can complete it.
    assert.deepStrictEqual(yield* delivers(busy), asSent);
    // Without its own project it might be told to do another project's task, so it is told nothing.
    assert.strictEqual(
      yield* delivers(shell(null), { mine: busy }).pipe(Effect.flip, Effect.map(String)),
      "database is busy",
    );
  }).pipe(Effect.provide(layer())),
);

it.effect(
  "tells each model of a send to do an item until one that is not of them finished it",
  () =>
    Effect.gen(function* () {
      const { todos, taken, delivers } = yield* makeDelivery;
      const reworded = { ...taken, text: "taken, reworded" };
      yield* todos.update({ id: taken.id, text: reworded.text });
      const asSent = ["taken, reworded", "own"];
      const left = ["taken, reworded taken", "own"];
      // Another of the models has it, or has finished it: each of them does it.
      yield* todos.update({ id: taken.id, status: "todo" });
      yield* send("one of several", threadB, [{ ...taken, shared: draft }]);
      assert.deepStrictEqual(yield* delivers(shell("running"), { shared: draft }), asSent);
      yield* completes(reworded, threadB, runOf("one of several"));
      assert.deepStrictEqual(yield* delivers(shell(null), { shared: draft }), asSent);
      const finished = ["taken, reworded finished", "own"];
      assert.deepStrictEqual(yield* delivers(shell(null)), finished);
      // The first to finish it ends it, also while the one that has it is at work.
      yield* todos.update({ id: taken.id, status: "todo" });
      const extra = yield* todos.add({ projectId: app, text: "extra" });
      yield* send("with another", threadB, [extra, { ...taken, shared: draft }]);
      yield* completes(reworded, threadA, runOf("delivered"), { shared: draft });
      assert.deepStrictEqual(yield* delivers(shell("running"), { shared: draft }), asSent);
      // Another message leaves it to them for as long as one of them is at work.
      yield* todos.update({ id: taken.id, status: "todo" });
      yield* send("one of two", threadB, [{ ...taken, shared: draft }]);
      yield* send("two of two", threadC, [{ ...taken, shared: draft }]);
      assert.deepStrictEqual(yield* delivers(shell(null), { second: shell("running") }), left);
      assert.deepStrictEqual(yield* delivers(shell(null)), asSent);
      // Once the user or a thread that is not of them has finished it, none of them does it.
      for (const byOther of [
        todos.update({ id: taken.id, status: "done" }),
        completes(reworded, threadC, runOf("another"), { idle: [threadB, threadA] }),
      ]) {
        yield* todos.update({ id: taken.id, status: "todo" });
        yield* send("several again", threadB, [{ ...taken, shared: draft }]);
        assert.deepStrictEqual(yield* delivers(shell("running"), { shared: draft }), asSent);
        yield* byOther;
        // Also once one that was at it still says that it has finished.
        yield* completes(reworded, threadA, runOf("late"), { shared: draft });
        assert.deepStrictEqual(yield* delivers(shell(null), { shared: draft }), finished);
      }
    }).pipe(Effect.provide(layer())),
);

it.effect("leaves an item where it is when its message's agent was told to skip it", () =>
  Effect.gen(function* () {
    const { todos, taken, has, delivers } = yield* makeDelivery;
    // An agent that was told to leave it out does not get it, also if the other stops before it
    // says it read the message. Delivered again after that, it does.
    yield* todos.update({ id: taken.id, status: "todo" });
    yield* send("other again", threadB, [taken]);
    for (const [activity, holder] of [
      ["running", threadB],
      [null, threadA],
    ] as const) {
      yield* delivers(shell(activity));
      yield* send("delivered", threadA, [taken]);
      // Resume sends that message again in a run with an empty one of its own.
      const again = { ...message("delivered", [taken]), id: MessageId.make("delivered") };
      const asked = { ...threads, resent: () => Effect.succeed(again as never) };
      yield* send("resumes", threadA, [], { text: "" }, asked);
      yield* has("doing", holder);
    }
    // Two messages that wait are each told to leave it out. Free again, it goes to neither.
    yield* todos.update({ id: taken.id, status: "todo" });
    const [one, two] = [MessageId.make("one"), MessageId.make("two")];
    yield* todos.leaveOut(one, [taken.id], [taken.id]);
    yield* todos.leaveOut(two, [taken.id], [taken.id]);
    yield* send("one", threadA, [taken]);
    yield* send("two", threadC, [taken]);
    assert.strictEqual((yield* todos.find(app, taken.id))?.status, "todo");
    yield* todos.leaveOut(one, [taken.id], []);
    yield* send("two", threadC, [taken]);
    assert.strictEqual((yield* todos.find(app, taken.id))?.status, "todo");
    yield* send("one", threadA, [taken]);
    yield* has("doing", threadA);
  }).pipe(Effect.provide(layer())),
);

it.effect(
  "gives a turn that begins what another thread stopped doing since its message was sent",
  () =>
    Effect.gen(function* () {
      const { todos, taken, has, delivers } = yield* makeDelivery;
      const settled = {
        ...threads,
        placeOf: () => Effect.succeed({ projectId: app, over: true }),
      };
      // The other thread stopped after this one's message was received, and before its turn began: it
      // is this thread's then, with that run. While what the other is at is unknown, it stays there.
      yield* todos.update({ id: taken.id, status: "todo" });
      yield* send("other once more", threadB, [taken]);
      for (const [other, holder] of [
        [busy, threadB],
        [shell("running"), threadB],
        [shell(null), threadA],
      ] as const) {
        yield* tick;
        yield* delivers(other, { runId: runOf("begun") });
        yield* has("doing", holder);
      }
      yield* runIs(runOf("begun"), threadA, "rolled_back");
      assert.strictEqual((yield* todos.find(app, taken.id))?.status, "todo");
      // One that the other gave back in that time is this thread's too, also if the other was deleted
      // or rewound. One that the user moved stays in To do, and so does one in a message that was
      // edited into a command, which links none.
      const deleted = { ...threads, placeOf: () => Effect.succeed(null) };
      const settles = handle({ type: "thread.settled", threadId: threadB }, settled);
      for (const [index, [freed, status, text]] of (
        [
          [settles, "doing"],
          [handle({ type: "thread.deleted", threadId: threadB }, deleted), "doing"],
          [runIs(runOf("other at last, 2"), threadB, "rolled_back"), "doing"],
          [todos.update({ id: taken.id, status: "todo" }), "todo"],
          [settles, "todo", "/compact"],
        ] as const
      ).entries()) {
        yield* todos.update({ id: taken.id, status: "todo" });
        yield* send(`other at last, ${index}`, threadB, [taken]);
        assert.strictEqual((yield* todos.find(app, taken.id))?.status, "doing");
        yield* freed;
        assert.strictEqual((yield* todos.find(app, taken.id))?.status, "todo");
        yield* tick;
        yield* delivers(shell(null), {
          runId: runOf(`begun later, ${index}`),
          ...(text === undefined ? {} : { text }),
        });
        assert.strictEqual((yield* todos.find(app, taken.id))?.status, status);
      }
    }).pipe(Effect.provide(layer())),
);

/** An item that two threads got from one send to several models. */
const makeSend = Effect.gen(function* () {
  const todos = yield* ProjectTodos.ProjectTodos;
  const added = yield* todos.add({ projectId: app, text: "a" });
  const todo = { ...added, shared: "send" };
  const has = Effect.fnUntraced(function* (status: string, ...wanted: ReadonlyArray<ThreadId>) {
    const { status: now, threadId, otherThreadIds = [] } = (yield* todos.find(app, todo.id))!;
    const threadIds = threadId === undefined ? [] : [threadId];
    assert.deepStrictEqual([now, ...threadIds, ...otherThreadIds], [status, ...wanted]);
  });
  let sends = 0;
  const to = (threadId: ThreadId) => `to ${threadId}, ${sends}`;
  const rewinds = (threadId: ThreadId) => runIs(runOf(to(threadId)), threadId, "rolled_back");
  const both = Effect.gen(function* () {
    sends++;
    over.clear();
    yield* todos.update({ id: todo.id, status: "todo" });
    yield* send(to(threadB), threadB, [todo]);
    // Also if the first one has stopped by then, and once however often its message is read.
    yield* send(to(threadC), threadC, [todo]);
    yield* send(to(threadC), threadC, [todo]);
    yield* has("doing", threadB, threadC);
  });
  return { todos, added, todo, has, to, rewinds, both };
});
const settles = Effect.fnUntraced(function* (threadId: ThreadId) {
  over.add(threadId);
  yield* tick;
  yield* handle({ type: "thread.settled", threadId });
});
const reopens = Effect.fnUntraced(function* (threadId: ThreadId) {
  over.delete(threadId);
  yield* tick;
  yield* handle({ type: "thread.unsettled", threadId });
});
const eachFirst = [
  [threadB, threadC],
  [threadC, threadB],
] as const;

it.effect("leaves an item to a send for as long as one of its models is at work", () =>
  Effect.gen(function* () {
    const { todos, added, todo, has, both } = yield* makeSend;
    for (const busy of [threadB, threadC]) {
      yield* both;
      working.add(busy);
      yield* send("late", threadA, [added]);
      yield* has("doing", threadB, threadC);
      working.clear();
    }
    yield* send("late", threadA, [added]);
    yield* has("doing", threadA);

    // One whose agent was told to leave it out does not join the one that has it.
    yield* todos.update({ id: todo.id, status: "todo" });
    yield* send("one of two", threadB, [todo]);
    yield* todos.leaveOut(MessageId.make("told"), [todo.id], [todo.id]);
    yield* send("told", threadC, [todo]);
    yield* has("doing", threadB);
    // Nor does it complete the item, though its message is of the same send.
    const told = { shared: "send", sent: "told" };
    const refused = yield* completes(todo, threadC, runOf("told"), told).pipe(Effect.flip);
    assert.include(refused.message, "Another thread");
  }).pipe(Effect.provide(layer())),
);

it.effect("keeps an item in Doing while one model of its send has it, which each has again", () =>
  Effect.gen(function* () {
    const { added, todo, has, to, rewinds, both } = yield* makeSend;
    for (const [first, last] of eachFirst) {
      yield* both;
      yield* settles(first);
      yield* has("doing", last);
      // One that is over takes nothing, whatever message of it is read again.
      yield* send(to(first), first, [todo]);
      yield* send("when over", first, [todo]);
      yield* has("doing", last);
      yield* reopens(first);
      yield* has("doing", last, first);

      yield* settles(last);
      yield* has("doing", first);
      yield* settles(first);
      yield* has("todo", first);
      yield* reopens(last);
      yield* has("doing", last);
      yield* reopens(first);
      yield* has("doing", last, first);

      // A thread that got it after both had stopped keeps it from them, also from their messages.
      working.add(threadA);
      yield* settles(first);
      yield* settles(last);
      yield* send(`next after ${last}`, threadA, [added]);
      for (const threadId of [first, last]) {
        yield* reopens(threadId);
        yield* send(to(threadId), threadId, [todo]);
      }
      yield* has("doing", threadA);
      working.clear();
    }

    // One whose turn is rewound has no part in it any more, over or not.
    for (const [first, last] of eachFirst) {
      const before = yield* tick;
      yield* both;
      yield* rewinds(first);
      yield* has("doing", last);
      yield* rewinds(last);
      yield* send(to(first), first, [todo], { completedAt: before });
      yield* has("todo");
      yield* both;
      yield* settles(first);
      yield* rewinds(first);
      yield* reopens(first);
      yield* has("doing", last);
    }
    // Nor does one in another project, also once it is back.
    yield* both;
    for (const projectId of [game, app]) {
      projects.set(threadB, projectId);
      yield* handle({ type: "thread.metadata-updated", threadId: threadB });
      yield* has("doing", threadC);
    }
  }).pipe(Effect.provide(layer())),
);

it.effect("ends an item for its whole send once one of the models has finished it", () =>
  Effect.gen(function* () {
    const { todos, added, todo, has, both } = yield* makeSend;
    // Each may, also once it was sent the item again alone, and the others still hear that it is
    // done. One that had given it up may as well, since it has the same message.
    for (const over of [false, true]) {
      for (const [finisher, late] of eachFirst) {
        yield* both;
        if (over) yield* settles(finisher);
        else yield* send("once more", finisher, [added]);
        working.add(threadB).add(threadC);
        yield* completes(added, finisher, runOf("once more"), over ? { shared: "send" } : {});
        yield* has("done", finisher);
        assert.strictEqual((yield* todos.find(app, todo.id))?.shared, "send");
        yield* completes(added, late, runOf("late"), { shared: "send" });
        yield* settles(late);
        yield* reopens(late);
        yield* has("done", finisher);
        working.clear();
      }
    }
    // So does the user who moves it.
    yield* both;
    yield* todos.update({ id: todo.id, status: "todo" });
    yield* settles(threadC);
    yield* reopens(threadC);
    yield* has("todo", threadB);
  }).pipe(Effect.provide(layer())),
);

it.effect("asks at start about the threads and turns that may have changed since", () =>
  Effect.gen(function* () {
    const { todos, todo, has, to, both } = yield* makeSend;
    const sql = yield* SqlClient.SqlClient;
    const asks = Effect.fnUntraced(function* (...threadIds: ReadonlyArray<ThreadId>) {
      assert.deepStrictEqual(yield* todos.stale, { threadIds, runIds: [] });
    });
    // Each model of a send, and a turn that was rewound: another of them has the item then.
    for (const lead of [threadB, threadC]) {
      yield* both;
      projects.delete(lead);
      yield* TodoThreadLinks.catchUp(threads);
      yield* has("doing", lead === threadB ? threadC : threadB);
      projects.set(lead, app);
      yield* both;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${runOf(to(lead))}, ${lead}, 1, 'codex', 'rolled_back', '', '{}')`;
      yield* TodoThreadLinks.catchUp(threads);
      yield* has("doing", lead === threadB ? threadC : threadB);
    }
    yield* both;
    yield* completes(todo, threadC, runOf("done"));

    // What a thread finished or gave back stays in the project it leaves, without a link to it.
    const other = yield* todos.add({ projectId: app, text: "other" });
    yield* send("other", threadC, [other]);
    yield* settles(threadC);
    yield* shows("a:done thread-c", "other:todo thread-c");
    projects.set(threadC, game);
    yield* TodoThreadLinks.catchUp(threads);
    yield* shows("a:done", "other:todo");

    // A thread with an open item may have gone on. One with a finished item may have left.
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title,
        default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES (${threadB}, ${app}, 'B', 'codex', 'full-access', 'default', '', '', '{}')`;
    yield* send("still there", threadB, [other]);
    yield* settles(threadB);
    yield* asks(threadB);
    yield* completes(other, threadB, runOf("still there"));
    yield* asks();
    for (const change of [
      sql`UPDATE orchestration_v2_projection_threads SET project_id = ${game}`,
      sql`UPDATE orchestration_v2_projection_threads SET project_id = ${app}, deleted_at = ''`,
    ]) {
      yield* change;
      yield* asks(threadB);
    }
  }).pipe(Effect.provide(layer())),
);

it.effect("gives a thread that goes on what it gave back, unless it was moved since", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const todo = yield* todos.add({ projectId: app, text: "a" });
    yield* send("m1", threadA, [todo]);
    yield* settles(threadA);
    yield* shows("a:todo thread-a");
    // Meanwhile any other thread may complete it, as one that nobody has.
    yield* completes(todo, threadB, runOf("unasked"));
    yield* runIs(runOf("unasked"), threadB, "rolled_back");
    yield* shows("a:todo");
    yield* reopens(threadA);
    yield* send("m1 once more", threadA, [todo]);
    yield* settles(threadA);
    yield* reopens(threadA);
    yield* shows("a:doing thread-a");
    // It is at work again, so the next agent that gets the item leaves it there.
    working.add(threadA);
    yield* send("late", threadB, [todo]);
    yield* shows("a:doing thread-a");
    working.clear();
    // The server was down both times.
    for (const [isOver, outcome] of [
      [true, "a:todo thread-a"],
      [false, "a:doing thread-a"],
    ] as const) {
      if (isOver) over.add(threadA);
      else over.clear();
      yield* TodoThreadLinks.catchUp(threads);
      yield* shows(outcome);
    }

    const takesBack = todos.update({ id: todo.id, status: "todo" });
    const ticks = todos.update({ id: todo.id, status: "done" });
    for (const [who, move, outcome] of [
      ["user", Effect.andThen(ticks, takesBack), "todo thread-a"],
      ["other", send("other", threadB, [todo]), "doing thread-b"],
      ["rewound", runIs(runOf("before rewound"), threadA, "rolled_back"), "todo"],
    ] as const) {
      yield* takesBack;
      yield* send(`before ${who}`, threadA, [todo]);
      yield* settles(threadA);
      yield* shows("a:todo thread-a");
      yield* move;
      yield* shows(`a:${outcome}`);
      yield* reopens(threadA);
      yield* shows(`a:${outcome}`);
    }
    // Read again after a restart, the rewind does not move it up in the list.
    const newer = yield* todos.add({ projectId: app, text: "newer" });
    yield* runIs(runOf("before rewound"), threadA, "rolled_back");
    assert.strictEqual((yield* todos.list({ projectId: app })).todos[0]?.id, newer.id);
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

    // One that comes back is first in To do, where it is on screen however many there are.
    const newer = yield* todos.add({ projectId: app, text: "Newer" });
    yield* tick;
    const reopened = yield* todos.update({ id: todo.id, status: "todo" });
    assert.isUndefined(reopened.completedAt);
    assert.deepStrictEqual((yield* todos.list({ projectId: app })).todos, [reopened, newer]);
    yield* todos.delete(newer.id);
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
    // It still says which thread that was.
    assert.deepStrictEqual([redo.status, redo.threadId], ["todo", threadA]);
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
    // What a rewound turn completed is open again, though the place it freed is taken: nobody's
    // work stands behind it any more.
    yield* completes(open[0]!, threadA, runOf("full"));
    const taker = yield* todos.add({ projectId: app, text: "Takes the place" });
    yield* runIs(runOf("full"), threadA, "rolled_back");
    assert.strictEqual((yield* todos.find(app, open[0]!.id))?.status, "todo");
    yield* todos.delete(taker.id);
    const openOnly = yield* todos.list({ projectId: app, completedLimit: 0 });
    assert.strictEqual(openOnly.completedCount, 1);
    assert.lengthOf(openOnly.todos, 200);
    // A closed list asks for how many there are, and gets no rows.
    const counts = yield* todos.list({ projectId: app, todoIds: [], completedLimit: 0 });
    assert.deepStrictEqual(counts, { todos: [], openCount: 200, completedCount: 1 });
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
