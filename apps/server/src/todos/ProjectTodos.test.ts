import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type Todo, todoRevision } from "@t3tools/contracts/todo";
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
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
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
const queued = new Set<RunId>();
type Sentence = TodoThreadLinks.SentMessage & { readonly threadId: ThreadId };
const written = new Map<RunId, Sentence>();
/** Steered into a turn whose agent has not read them, by message. */
const unread = new Map<string, Sentence>();

const seed = Effect.gen(function* () {
  for (const world of [projects, working, queued, written, unread]) world.clear();
  projects.set(threadA, app).set(threadB, app);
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
  projectOf: (threadId: ThreadId) => Effect.succeed(projects.get(threadId) ?? null),
  atWork: (threadId: ThreadId) => Effect.succeed(working.has(threadId)),
  waiting: (threadId: ThreadId) =>
    projects.has(threadId)
      ? Effect.succeed(
          [
            ...[...written].flatMap(([runId, sent]) => (queued.has(runId) ? [sent] : [])),
            ...unread.values(),
          ].filter((sent) => sent.threadId === threadId),
        )
      : Effect.fail("no such thread"),
} as TodoThreadLinks.Threads<string>;
const handle = (event: unknown, asked = threads) =>
  TodoThreadLinks.handle(event as TodoThreadLinks.FollowedEvent, asked);

const tick = TestClock.adjust("1 second").pipe(Effect.andThen(DateTime.now));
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
  context: { version: 1, records: todos.map(todoContextRecord) },
});
/** A message is written for its run, or edited while it waits. */
const writes = Effect.fnUntraced(function* (
  id: string,
  threadId: ThreadId,
  todos: ReadonlyArray<Todo>,
  sent?: Sent,
) {
  const payload = message(id, todos, sent);
  written.set(payload.runId, { ...payload, threadId } as never);
  yield* handle({ type: "message.updated", threadId, occurredAt: yield* tick, payload });
});
/** Its agent has it, or is yet to read one steered into its turn. */
const gets = Effect.fnUntraced(function* (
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
  if (status === "pending") unread.set(id, item as never);
  else unread.delete(id);
  const payload = { ...item, completedAt: completedAt ?? occurredAt };
  yield* handle({ type: "turn-item.updated", threadId, occurredAt, payload }, asked);
});
const runIs = Effect.fnUntraced(function* (
  runId: RunId,
  threadId: ThreadId,
  status: string,
  startedAt: DateTime.Utc | null = null,
) {
  const occurredAt = yield* tick;
  if (status === "queued") queued.add(runId);
  else queued.delete(runId);
  const payload = { id: runId, status, startedAt };
  yield* handle({ type: "run.updated", threadId, occurredAt, payload });
});
/** A message that starts a turn at once. */
const send = Effect.fnUntraced(function* (
  id: string,
  threadId: ThreadId,
  todos: ReadonlyArray<Todo>,
  sent?: Sent,
) {
  yield* writes(id, threadId, todos, sent);
  yield* runIs(sent?.into ?? runOf(id), threadId, "starting");
  yield* gets(id, threadId, todos, sent);
});
/** A message that waits for the turn ahead. */
const waits = Effect.fnUntraced(function* (
  id: string,
  threadId: ThreadId,
  todos: ReadonlyArray<Todo>,
  sent?: Sent,
) {
  yield* runIs(sent?.into ?? runOf(id), threadId, "queued");
  yield* writes(id, threadId, todos, sent);
});
/** Its turn comes. */
const begins = Effect.fnUntraced(function* (
  id: string,
  threadId: ThreadId,
  todos: ReadonlyArray<Todo>,
  sent?: Sent,
) {
  yield* runIs(sent?.into ?? runOf(id), threadId, "starting");
  yield* gets(id, threadId, todos, sent);
});

/** An item as "text:status", with its thread and the one that has it in its queue. */
const described = ({ text, status, threadId, queuedIn }: Todo) =>
  `${text}:${status}${threadId ? ` ${threadId}` : ""}${queuedIn ? ` queued ${queuedIn}` : ""}`;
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
  more: Pick<ProjectTodos.TodoCaller, "idleHolder" | "redoes"> = {},
) {
  const todos = yield* ProjectTodos.ProjectTodos;
  yield* tick;
  return yield* todos.complete(
    todo.id,
    { threadId, projectId: app, runId, ...more },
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

    // Finished stays finished, whatever message still has it, until the user sends it as finished:
    // the agent that gets that one does it again. It waits in Complete, and stays there if the
    // message is withdrawn.
    yield* send("m2", threadB, [todo]);
    yield* shows("a, and b:done thread-a");
    yield* waits("again", threadB, [done]);
    yield* shows("a, and b:done thread-a");
    yield* runIs(runOf("again"), threadB, "cancelled");
    yield* shows("a, and b:done thread-a");
    yield* send("again", threadB, [done]);
    yield* shows("a, and b:doing thread-b");
    // Only that completion: a window that is behind neither takes the item from the thread that
    // has it nor opens it once more.
    working.add(threadB);
    yield* send("behind", threadA, [done]);
    yield* shows("a, and b:doing thread-b");
    const redone = yield* completes(reworded, threadB, runOf("again"));
    // Completed once more, unasked, it still is that completion, which a waiting message may be
    // sent to redo. An agent may have done so before the follower has its message, which then
    // changes nothing, also when it is of the same turn. Rewound, it is open.
    const repeated = yield* completes(reworded, threadA, runOf("m1"));
    assert.deepStrictEqual(repeated, redone);
    for (const runId of [runOf("quick"), runOf("again")]) {
      const { completedAt: redoes } = (yield* todos.find(app, todo.id))!;
      const message = { ...redone, completedAt: redoes };
      const old = yield* completes(todo, threadB, runId, { redoes }).pipe(Effect.flip);
      assert.include(old.message, reworded.text);
      yield* completes(reworded, threadB, runId, { redoes });
      yield* gets("quick", threadB, [message], { into: runId });
      yield* shows("a, and b:done thread-b");
    }
    yield* send("behind", threadA, [done]);
    yield* waits("behind", threadA, [done]);
    yield* shows("a, and b:done thread-b");
    yield* begins("behind", threadA, [done]);
    yield* shows("a, and b:done thread-b");
    yield* todos.update({ id: todo.id, status: "todo" });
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
      for (const sent of [send, waits]) {
        yield* sent("before it goes", threadB, [todo]);
        yield* shows(`a, and b:${sent === send ? "doing" : "todo queued"} thread-b`);
        yield* tick;
        yield* handle({ ...event, threadId: threadB });
        yield* shows("a, and b:todo");
        queued.clear();
      }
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

    // While a message waits, its items are in To do with its thread, also as it is edited.
    yield* waits("waits", threadA, [a, b]);
    yield* shows("a:todo queued thread-a", "b:todo queued thread-a");
    yield* writes("waits", threadA, [b]);
    yield* shows("a:todo", "b:todo queued thread-a");
    yield* writes("waits", threadA, []);
    yield* shows("a:todo", "b:todo");
    // One that two messages link goes on to wait with the other when the first is withdrawn, or
    // edited to leave it out.
    yield* waits("waits", threadA, [a]);
    yield* waits("too", threadA, [b, a]);
    yield* runIs(runOf("waits"), threadA, "cancelled");
    yield* shows("a:todo queued thread-a", "b:todo queued thread-a");
    yield* waits("waits", threadA, [a]);
    yield* writes("too", threadA, [b]);
    yield* shows("a:todo queued thread-a", "b:todo queued thread-a");
    yield* runIs(runOf("waits"), threadA, "cancelled");
    yield* shows("a:todo", "b:todo queued thread-a");
    yield* runIs(runOf("too"), threadA, "cancelled");
    yield* shows("a:todo", "b:todo");
    yield* waits("waits", threadA, []);
    // What was finished meanwhile stays so when its turn begins.
    yield* writes("waits", threadA, [a, b]);
    yield* todos.update({ id: a.id, status: "done" });
    yield* shows("a:done", "b:todo queued thread-a");
    // Reopened, it still waits with its message, so no other thread gets it.
    working.add(threadA);
    yield* todos.update({ id: a.id, status: "todo" });
    yield* send("other", threadB, [a]);
    yield* shows("a:todo queued thread-a", "b:todo queued thread-a");
    // Finished, it is for any thread to do again: the waiting message will leave it out.
    const ticked = yield* todos.update({ id: a.id, status: "done" });
    yield* send("redo", threadB, [ticked]);
    yield* shows("a:doing thread-b queued thread-a", "b:todo queued thread-a");
    working.delete(threadA);
    yield* todos.update({ id: a.id, status: "todo" });
    yield* todos.update({ id: a.id, status: "done" });
    yield* begins("waits", threadA, [a, b]);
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
    yield* gets("waits", threadA, [b], { completedAt: before });
    yield* shows("a:done", "b:todo");

    // A waiting message that is withdrawn gives its items back.
    for (const status of ["cancelled", "rolled_back"]) {
      yield* waits("withdrawn", threadA, [b]);
      yield* runIs(runOf("withdrawn"), threadA, status);
      yield* shows("a:done", "b:todo");
    }
    // An edit made one a command. Its records stay, but its text no longer links the item, so no
    // agent is told to do it.
    yield* waits("command", threadA, [b]);
    yield* writes("command", threadA, [b], { text: "/compact" });
    yield* begins("command", threadA, [b], { text: "/compact" });
    yield* shows("a:done", "b:todo");
  }).pipe(Effect.provide(layer())),
);

it.effect("leaves an item where it is until an agent has read the steer it came with", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const todo = yield* todos.add({ projectId: app, text: "a" });
    const turn = { into: runOf("running") };
    const steer = Effect.fnUntraced(function* (status: string) {
      yield* writes("steer", threadA, [todo], turn);
      yield* gets("steer", threadA, [todo], { ...turn, status });
    });

    // It waits with the thread meanwhile, which keeps it from the others. Stop drops one that was
    // not read.
    yield* steer("pending");
    yield* shows("a:todo queued thread-a");
    working.add(threadA);
    yield* send("elsewhere", threadB, [todo]);
    yield* shows("a:todo queued thread-a");
    yield* gets("steer", threadA, [todo], { ...turn, status: "cancelled" });
    yield* shows("a:todo");
    yield* steer("pending");
    yield* gets("steer", threadA, [todo], turn);
    yield* shows("a:doing thread-a");

    // One left unread when its turn ends waits for a turn of its own. Withdrawn there, or rewound
    // after that turn, it leaves nothing behind in Doing.
    yield* todos.update({ id: todo.id, status: "todo" });
    const own = { into: runOf("follow-up") };
    for (const last of ["cancelled", "rolled_back"]) {
      yield* steer("pending");
      // Its item is pending still, for a turn of its own.
      unread.delete("steer");
      yield* waits("steer", threadA, [todo], own);
      yield* shows("a:todo queued thread-a");
      if (last === "rolled_back") yield* begins("steer", threadA, [todo], own);
      yield* runIs(own.into, threadA, last);
      yield* shows("a:todo");
    }

    // One sent while its turn was still starting arrives with it. Ticked meanwhile, it stays so.
    yield* waits("joins", threadA, [todo]);
    yield* todos.update({ id: todo.id, status: "done" });
    yield* runIs(runOf("joins"), threadA, "cancelled");
    yield* writes("joins", threadA, [todo], turn);
    yield* gets("joins", threadA, [todo], turn);
    yield* shows("a:done");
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
    yield* gets("steered", threadA, [b], { into: first });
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

    // One that was sent to be redone is open again with the turn that redid it.
    yield* send("first", threadA, [a]);
    const { completedAt: redoes } = yield* completes(a, threadA, first);
    yield* completes(a, threadA, second, { redoes });
    yield* rewind(second);
    yield* shows("a:todo", "b:done thread-a");

    // One a thread finished for another that had stopped goes back to that one.
    yield* send("first", threadA, [a]);
    yield* completes(a, threadB, second, { idleHolder: threadA });
    yield* shows("a:done thread-b", "b:done thread-a");
    yield* rewind(second, threadB);
    yield* shows("a:doing thread-a", "b:done thread-a");
    // Not to one that only has it in its queue, where it goes on to wait.
    yield* todos.update({ id: a.id, status: "todo" });
    yield* waits("queued", threadA, [a]);
    yield* completes(a, threadB, second);
    yield* rewind(second, threadB);
    yield* shows("a:todo queued thread-a", "b:done thread-a");
    yield* runIs(runOf("queued"), threadA, "cancelled");
    yield* send("first", threadA, [a]);
    // Not if that one moved to another project since, where its agent cannot complete it.
    yield* completes(a, threadB, second, { idleHolder: threadA });
    projects.set(threadA, game);
    yield* rewind(second, threadB);
    yield* shows("a:todo", "b:done thread-a");
  }).pipe(Effect.provide(layer())),
);

it.effect("gives an item to another thread only when its own has stopped", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const todo = yield* todos.add({ projectId: app, text: "a" });
    yield* waits("waits", threadA, [todo]);
    // The turn ahead is still going, so another message that waits does not take it over.
    working.add(threadA);
    yield* waits("later", threadB, [todo]);
    yield* shows("a:todo queued thread-a");
    yield* runIs(runOf("later"), threadB, "cancelled");
    yield* shows("a:todo queued thread-a");
    // Nor does one that an agent gets at once, from a window that did not know.
    yield* send("to b", threadB, [todo]);
    yield* shows("a:todo queued thread-a");
    working.delete(threadA);
    yield* send("to b", threadB, [todo]);
    yield* shows("a:doing thread-b queued thread-a");
    // That one is at work with it now, and keeps it when the message's turn comes.
    working.add(threadB);
    yield* begins("waits", threadA, [todo]);
    yield* shows("a:doing thread-b");

    // A message that waits takes it from a stopped thread, so that one going on with something
    // else does not keep it from the message's turn. Withdrawn, the message leaves it in To do.
    working.clear();
    yield* waits("dropped", threadA, [todo]);
    yield* shows("a:todo queued thread-a");
    yield* runIs(runOf("dropped"), threadA, "cancelled");
    yield* shows("a:todo");
    yield* send("to b", threadB, [todo]);
    yield* waits("again", threadA, [todo]);
    working.add(threadB);
    yield* begins("again", threadA, [todo]);
    yield* shows("a:doing thread-a");
    working.clear();
    // The same for one that is read by a running turn.
    yield* gets("steered", threadB, [todo], { into: runOf("to b") });
    yield* shows("a:doing thread-b");
    // A stopped queue does not keep one either.
    yield* todos.update({ id: todo.id, status: "todo" });
    yield* waits("held", threadA, [todo]);
    yield* waits("moves on", threadB, [todo]);
    yield* shows("a:todo queued thread-b");
    yield* begins("moves on", threadB, [todo]);

    // At start, a thread that is still there keeps its items; one that is gone gives them back.
    yield* TodoThreadLinks.catchUp(threads);
    yield* shows("a:doing thread-b");
    yield* waits("next", threadB, [todo]);
    projects.delete(threadB);
    yield* TodoThreadLinks.catchUp(threads);
    yield* shows("a:todo");
    // So does one that a message leaves, though its waiting messages can't be read.
    projects.set(threadB, app);
    yield* waits("next", threadB, [todo]);
    projects.delete(threadB);
    yield* runIs(runOf("next"), threadB, "cancelled");
    yield* shows("a:todo");
    // So does a message that left its queue unseen.
    yield* waits("unseen", threadA, [todo]);
    yield* TodoThreadLinks.catchUp(threads);
    yield* shows("a:todo queued thread-a");
    queued.clear();
    yield* TodoThreadLinks.catchUp(threads);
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
      const trying = yield* gets("busy", threadA, [todo], {}, busy(fails)).pipe(Effect.forkChild);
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
    const waiting = yield* todos.add({ projectId: app, text: "waits" });
    // Left in Doing by a thread that went away while the server was down.
    yield* send("before the restart", threadB, [orphan]);
    yield* shows("orphan:doing thread-b", "sent:todo", "waits:todo");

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
      { sequence: 7, event: event("message.updated", message("m2", [waiting])) },
      { sequence: 8, event: item("m3", orphan, "pending") },
      { sequence: 9, event: event("thread.archived", {}) },
    ];
    const asked: Array<number | undefined> = [];
    const broke = yield* Deferred.make<void>();
    const archive = yield* Deferred.make<void>();
    const engine = {
      getThreadShell: (threadId: ThreadId) =>
        Effect.succeed(
          threadId === threadA ? { projectId: app, archivedAt: null, deletedAt: null } : null,
        ),
      getThreadRecords: () =>
        Effect.succeed({
          runs: [{ id: runOf("m2"), status: "queued", userMessageId: "m2" }],
          messages: [{ ...message("m2", [waiting]), id: "m2" }],
          turnItems: [],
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
    yield* until("orphan:todo", "sent:doing thread-a", "waits:todo queued thread-a");
    // Twice, in case the follower starts its wait after the first.
    yield* TestClock.adjust("5 seconds");
    yield* TestClock.adjust("5 seconds");
    yield* until("orphan:todo", "sent:doing thread-a", "waits:todo queued thread-a").pipe(
      Effect.timeout("10 seconds"),
    );
    yield* Deferred.succeed(archive, undefined);
    yield* until("orphan:todo", "sent:todo", "waits:todo");
    // The second connection starts after the last event the first one handled.
    assert.deepStrictEqual(asked, [4, 6]);
  }).pipe(Effect.provide(layer())),
);

// The other tests write the events by hand; this one takes them from the orchestrator.
it.live("follows a thread's own turns, queue and steers", () =>
  Effect.gen(function* () {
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
    // As the real one, it says later whether its agent read a steer.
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
    const scenario = Effect.gen(function* () {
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
            driver: codex.driver,
            threadId: sent.threadId,
            runId: sent.runId,
            messageId: sent.message.messageId,
            status,
          });
      });

      const running = yield* dispatch(a!, "start_immediately");
      yield* until("a:doing thread-a", "b:todo", "c:todo", "d:todo", "e:todo");
      // A message sent before the provider has the turn joins it instead of steering it.
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      yield* events
        .streamProjectedApplicationEvents({
          afterSequence: 0,
          filter: (stored) =>
            "event" in stored &&
            stored.event.type === "provider-turn.updated" &&
            stored.event.payload.status === "running",
          project: ({ sequence }) => ({ sequence }),
        })
        .pipe(Stream.take(1), Stream.runDrain, Effect.timeout("25 seconds"));
      yield* dispatch(d!, "queue_after_active");
      const waits = "d:todo queued thread-a";
      yield* until("a:doing thread-a", "b:todo", "c:todo", waits, "e:todo");
      const dropped = yield* steer(c!, running);
      // Of another project: the project its thread is in counts for a steer too.
      const dragon = yield* todos.add({ projectId: game, text: "Balance the dragon" });
      yield* Effect.flatMap(steer(dragon, running), (report) => report("completed"));
      yield* todos.update({ id: b!.id, text: "b, reworded" });
      const read = yield* steer(b!, running);
      // With the turn, and not with its agent until it has read them.
      const unreadSteers = ["b, reworded:todo queued thread-a", "c:todo queued thread-a"];
      yield* until("a:doing thread-a", ...unreadSteers, waits, "e:todo");
      yield* dropped("cancelled");
      yield* read("completed");
      yield* until("a:doing thread-a", "b, reworded:doing thread-a", "c:todo", waits, "e:todo");
      // Finished or deleted while their message waited: the agent is told to leave them.
      yield* dispatch(e!, "queue_after_active");
      yield* until(
        "a:doing thread-a",
        "b, reworded:doing thread-a",
        "c:todo",
        waits,
        "e:todo queued thread-a",
      );
      yield* todos.update({ id: e!.id, status: "done" });
      yield* Queue.offer(turnEnds, undefined);
      yield* until(
        "a:doing thread-a",
        "b, reworded:doing thread-a",
        "c:todo",
        "d:doing thread-a",
        "e:done",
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
      assert.include(delivered[2], "[Todo: b, reworded; ref=");
      assert.include(delivered[2], todoRevision("b, reworded"));
      for (const text of [told[0], told[1]]) assert.include(text, "call complete_todo(");
      assert.include(told[2], "completed after this message was sent. Do not do it.");
      assert.include(told[3], "deleted after this message was sent. Do not do it.");
      assert.include(told[4], "It was completed before, and the user wants it done again. Do it");
      for (const text of [delivered[1], told[5]])
        assert.include(text, "for another project, which this thread was in");
      assert.deepStrictEqual((yield* todos.find(game, dragon.id))?.status, "todo");
    });
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: "project-todos" },
      ProviderAdapterRegistry.layerSingle(adapter),
      { databaseLayer: Sqlite.layerMemory },
    );
    const layerStores = Layer.merge(
      layer(),
      OrchestrationEventStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
    );
    yield* scenario.pipe(
      Effect.provide(
        TodoThreadLinks.layer.pipe(
          Layer.provideMerge(layerOrchestrator.pipe(Layer.provideMerge(layerStores))),
        ),
      ),
    );
  }),
);

it.effect("tells a late message's agent what another thread has taken since", () =>
  Effect.gen(function* () {
    const todos = yield* ProjectTodos.ProjectTodos;
    const [taken, own, queue] = yield* Effect.forEach(["taken", "own", "queue"], (text) =>
      todos.add({ projectId: app, text }),
    );
    yield* send("other", threadB, [taken!]);
    yield* send("mine", threadA, [own!]);
    yield* waits("next", threadB, [queue!]);
    yield* todos.update({ id: taken!.id, text: "taken, reworded" });
    const delivers = (
      shells: (threadId: ThreadId) => Effect.Effect<unknown, unknown>,
      extra = {},
    ) =>
      ProjectTodos.withCurrentTodos(Option.some(todos), { getThreadShell: shells as never }, {
        threadId: threadA,
        context: {
          version: 1,
          records: [taken!, own!, queue!].map((todo) => ({ ...todoContextRecord(todo), ...extra })),
        },
      } as const).pipe(
        Effect.map(({ context }) =>
          context.records.map(
            (record) =>
              `${"text" in record ? record.text : ""}${"gone" in record ? ` ${record.gone}` : ""}`,
          ),
        ),
      );
    const shell = (activityRunStatus: string | null) => () =>
      Effect.succeed({ projectId: app, status: "idle", activityRunStatus });
    const asSent = ["taken, reworded", "own", "queue"];
    assert.deepStrictEqual(yield* delivers(shell("running")), [
      "taken, reworded taken",
      "own",
      "queue taken",
    ]);
    // One whose thread stopped is this thread's to take.
    assert.deepStrictEqual(yield* delivers(shell(null)), asSent);
    // Each of several models it was sent to does it.
    assert.deepStrictEqual(yield* delivers(shell("running"), { shared: true }), asSent);
    // What its threads are at is unknown: it is asked for, and only one thread can complete it.
    assert.deepStrictEqual(yield* delivers(() => Effect.fail("database is busy")), asSent);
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
    const [listed, sent] = [open[0]!, open[1]!];
    yield* send("over", threadA, [sent]);
    const statusOf = (id: Todo["id"]) =>
      todos.find(app, id).pipe(Effect.map((found) => found?.status));
    // What a rewound turn completed is open again, though the places it freed
    // are taken: nobody's work stands behind it any more.
    const agent = { threadId: threadA, projectId: app, runId: RunId.make("run-full") };
    for (const { id, text } of [sent, listed]) yield* todos.complete(id, agent, todoRevision(text));
    const takers = yield* Effect.forEach(["Takes the place", "Takes the other"], (text) =>
      todos.add({ projectId: app, text }),
    );
    yield* runIs(agent.runId, threadA, "rolled_back");
    assert.deepStrictEqual(
      [yield* statusOf(sent.id), yield* statusOf(listed.id)],
      ["doing", "todo"],
    );
    yield* Effect.forEach(takers, ({ id }) => todos.delete(id));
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
