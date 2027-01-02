import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectTodos from "./ProjectTodos.ts";
import * as TodoThreadLinks from "./TodoThreadLinks.ts";

const app = ProjectId.make("project-app");
const game = ProjectId.make("project-game");
const here = EnvironmentId.make("environment-here");
const threadA = ThreadId.make("thread-a");
// Threads of another machine: this one has no title of its own for them.
const there = EnvironmentId.make("environment-there");
const threadB = { environmentId: there, threadId: ThreadId.make("thread-b"), title: "B" };
const threadC = { environmentId: there, threadId: ThreadId.make("thread-c"), title: "C" };

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const id of [app, game]) {
    yield* sql`
      INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${id}, ${id}, ${id}, '[]', '2026-12-31', '2026-12-31')`;
  }
});
const layer = Layer.merge(ProjectTodos.layer, Layer.effectDiscard(seed)).pipe(
  Layer.provide(ProjectStore.layer),
  Layer.provide(Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {} as never)),
  Layer.provideMerge(
    Layer.mergeAll(
      Sqlite.layerMemory,
      NodeCrypto.layerSecureRandom,
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(here),
      } as never),
    ),
  ),
);

const tick = Effect.andThen(
  TestClock.adjust("1 second"),
  Effect.map(DateTime.now, DateTime.formatIso),
);
const described = ({ text, status, threads }: Todo) =>
  [`${text}:${status}`, ...threads.map(({ threadId }) => threadId)].join(" ");
/** The list's requests, with only the item that one of them changed. */
const makeList = Effect.gen(function* () {
  const todos = yield* ProjectTodos.ProjectTodos;
  const one = (result: ReturnType<typeof todos.run>) =>
    Effect.map(result, (changed) => changed.todos[0]!);
  const list = (projectId = app) =>
    Effect.map(todos.run({ type: "list", projectId }), (result) => result.todos);
  return {
    ...todos,
    list,
    add: (text: string, projectId = app) => one(todos.run({ type: "add", projectId, text })),
    /** An agent's change, which says which words it was made from. */
    agent: (todo: Todo, thread: typeof threadB, status: Todo["status"], projectId = app) =>
      todos.run({
        type: "update",
        id: todo.id,
        revision: todoRevision(todo.text),
        status,
        thread,
        projectId,
      }),
    message: Effect.fnUntraced(function* (
      id: string,
      thread: typeof threadB,
      sent: ReadonlyArray<Pick<Todo, "id" | "completedAt">>,
      at?: string,
    ) {
      yield* todos.run({
        type: "message",
        thread,
        messageId: MessageId.make(id),
        todos: sent.map(({ id, completedAt }) => ({ id, completedAt })),
        at: at ?? (yield* tick),
      });
    }),
    thread: Effect.fnUntraced(function* (threadId: ThreadId, state: "open" | "over" | "gone") {
      yield* todos.run({ type: "thread", threadId, state, at: yield* tick });
    }),
    shows: Effect.fnUntraced(function* (...wanted: ReadonlyArray<string>) {
      assert.deepStrictEqual((yield* list()).map(described).sort(), wanted);
    }),
  };
});

it.effect("lets an agent take, finish and give back its own project's items", () =>
  Effect.gen(function* () {
    const list = yield* makeList;
    const todo = yield* list.add("a");
    const dragon = yield* list.add("Balance the dragon", game);
    assert.deepStrictEqual(yield* list.list(), [todo]);
    const foreign = yield* list.agent(dragon, threadB, "done").pipe(Effect.flip);
    assert.strictEqual(foreign.reason, "missing");
    assert.deepStrictEqual(yield* list.list(game), [dragon]);

    yield* list.agent(todo, threadB, "doing");
    yield* list.shows("a:doing thread-b");
    // Another thread can neither join it nor finish it, and gives back nothing but its own part.
    for (const status of ["doing", "done"] as const) {
      const held = yield* list.agent(todo, threadC, status).pipe(Effect.flip);
      assert.include(held.message, "Another thread");
    }
    yield* list.agent(todo, threadC, "todo");
    yield* list.shows("a:doing thread-b");
    yield* list.agent(todo, threadB, "todo");
    yield* list.shows("a:todo");

    // Reworded while a thread is at it: its completion is refused until it names the new words.
    yield* list.agent(todo, threadB, "doing");
    yield* list.run({ type: "update", id: todo.id, text: "a, and b" });
    const stale = yield* list.agent(todo, threadB, "done").pipe(Effect.flip);
    assert.include(stale.message, "a, and b\n");
    assert.include(stale.message, todoRevision("a, and b"));
    const reworded = { ...todo, text: "a, and b" };
    const done = (yield* list.agent(reworded, threadB, "done")).todos[0]!;
    yield* tick;
    // Finished again, it stays as it was: whoever finished it, and when.
    assert.deepStrictEqual((yield* list.agent(reworded, threadC, "done")).todos, [done]);
  }).pipe(Effect.provide(layer)),
);

it.effect("has an item in Doing for as long as a thread that was sent it may do it", () =>
  Effect.gen(function* () {
    const list = yield* makeList;
    const a = yield* list.add("a");
    const b = yield* list.add("b");
    // Two models got one message. Either may finish it, and that ends it for both.
    yield* list.message("m-b", threadB, [a, b]);
    yield* list.message("m-c", threadC, [a]);
    yield* list.shows("a:doing thread-b thread-c", "b:doing thread-b");
    // A thread that is over leaves it to the other. Once all are, it is to do again, and says who
    // began it.
    yield* list.thread(threadB.threadId, "over");
    yield* list.shows("a:doing thread-c", "b:todo thread-b");
    yield* list.thread(threadC.threadId, "over");
    yield* list.shows("a:todo thread-b thread-c", "b:todo thread-b");
    yield* list.thread(threadB.threadId, "open");
    yield* list.shows("a:doing thread-b", "b:doing thread-b");
    // The queued message was edited, and then dropped.
    yield* list.message("m-b", threadB, [a]);
    yield* list.shows("a:doing thread-b", "b:todo");
    yield* list.message("m-b", threadB, []);
    yield* list.shows("a:todo thread-c", "b:todo");
    yield* list.thread(threadC.threadId, "gone");
    yield* list.shows("a:todo", "b:todo");

    // What the user did since a message was sent stands, also if the list hears of it late.
    const sentAt = yield* tick;
    yield* list.agent(a, threadC, "doing");
    yield* tick;
    yield* list.run({ type: "update", id: a.id, status: "todo" });
    yield* list.run({ type: "update", id: b.id, status: "done" });
    yield* list.message("late", threadB, [a, b], sentAt);
    yield* list.shows("a:todo", "b:done");
    // One that was sent as finished is asked for again, and only that completion of it.
    const finished = (yield* list.list()).find(({ id }) => id === b.id)!;
    yield* list.message("again", threadB, [finished]);
    yield* list.shows("a:todo", "b:doing thread-b");
    yield* list.agent(b, threadB, "done");
    yield* list.message("behind", threadC, [finished]);
    yield* list.shows("a:todo", "b:done thread-b");
    yield* list.thread(threadB.threadId, "over");
    yield* list.shows("a:todo", "b:done thread-b");
  }).pipe(Effect.provide(layer)),
);

it.effect("edits, reopens and deletes, and streams only its own project", () =>
  Effect.gen(function* () {
    const list = yield* makeList;
    const subscribed = yield* Deferred.make<void>();
    const lists = yield* list.subscribeList({ projectId: app }).pipe(
      Stream.tap(() => Deferred.succeed(subscribed, undefined)),
      Stream.map(({ todos }) => todos.map(described)),
      // Changes made faster than they are read arrive as one list, so the last one ends it.
      Stream.takeUntil((seen) => seen.join() === "Fix it:done"),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(subscribed);
    yield* list.add("Balance the dragon", game);
    const { id } = yield* list.add("Fix");
    yield* list.run({ type: "update", id, text: "Fix it" });
    yield* list.run({ type: "update", id, status: "done" });
    const seen = yield* Fiber.join(lists);
    assert.deepStrictEqual(seen[0], []);
    assert.isFalse(seen.flat().some((entry) => entry.includes("dragon")));

    // One that comes back is first in To do, where it is on screen however many there are.
    const newer = yield* list.add("Newer");
    yield* tick;
    yield* list.run({ type: "update", id, status: "todo" });
    assert.deepStrictEqual((yield* list.list()).map(described), ["Fix it:todo", "Newer:todo"]);
    yield* list.run({ type: "delete", id: newer.id });
    // New words for a task that was open when their edit began open it again if it was completed
    // since: nobody did them.
    yield* list.run({ type: "update", id, text: "Fix it all", reopen: true });
    yield* list.shows("Fix it all:todo");
    yield* list.run({ type: "update", id, status: "done" });
    yield* list.run({ type: "update", id, text: "Fix it now", reopen: true });
    yield* list.shows("Fix it now:todo");
    // An edit, a tick or a delete that was meant for older words is refused.
    for (const stale of [
      { type: "update", id, text: "Fix", replaces: "Fix it all" },
      { type: "update", id, status: "done", replaces: "Fix it all" },
      { type: "delete", id, text: "Fix it all" },
    ] as const)
      assert.strictEqual((yield* list.run(stale).pipe(Effect.flip)).reason, "reworded");
    yield* list.run({ type: "delete", id, text: "Fix it now" });
    const missing = yield* list.run({ type: "update", id, text: "x" }).pipe(Effect.flip);
    assert.deepStrictEqual([missing.todoId, missing.reason], [id, "missing"]);
    // A window may still show a project that was removed in another.
    const gone = { type: "add", projectId: ProjectId.make("gone"), text: "Too late" } as const;
    assert.strictEqual((yield* list.run(gone).pipe(Effect.flip)).reason, "no-project");
  }).pipe(Effect.provide(layer)),
);

it.effect("caps open tasks on add and on reopen, and pages the completed ones", () =>
  Effect.gen(function* () {
    const list = yield* makeList;
    const finished = yield* list.add("Finished earlier");
    yield* list.run({ type: "update", id: finished.id, status: "done" });
    const open = yield* Effect.forEach(Array.from({ length: 200 }), (_, index) =>
      list.add(`Task ${index}`),
    );
    for (const request of [
      { type: "add", projectId: app, text: "One too many" },
      { type: "update", id: finished.id, status: "todo" },
    ] as const)
      assert.strictEqual((yield* list.run(request).pipe(Effect.flip)).reason, "full");
    // The limit is per project.
    const dragon = yield* list.add("Balance the dragon", game);
    // A closed list asks for how many there are, and gets no rows.
    const closed = { type: "list", projectId: app, todoIds: [], completedLimit: 0 } as const;
    assert.deepStrictEqual(yield* list.run(closed), {
      todos: [],
      openCount: 200,
      completedCount: 1,
    });

    yield* tick;
    for (const { id } of open.slice(1, 4)) yield* list.run({ type: "update", id, status: "done" });
    const page = yield* list.run({ type: "list", projectId: app, completedLimit: 2 });
    assert.deepStrictEqual([page.openCount, page.completedCount], [197, 4]);
    const shown = page.todos.filter((todo) => todo.status === "done").map(({ id }) => id);
    assert.deepStrictEqual(shown, [open[3]!.id, open[2]!.id]);
    // Asked for by id, a task is answered however long ago it was finished. A deleted one and
    // another project's are left out, which is how a client tells that they are gone.
    yield* list.run({ type: "delete", id: open[5]!.id });
    const todoIds = [finished.id, open[5]!.id, open[6]!.id, dragon.id];
    const named = yield* list.run({ type: "list", projectId: app, todoIds });
    assert.sameMembers(
      named.todos.map((todo) => todo.id),
      [finished.id, open[6]!.id],
    );
  }).pipe(Effect.provide(layer)),
);

const chips = (todos: ReadonlyArray<Todo>) => ({
  text: todos.map((todo) => formatComposerContextReference(todoContextRecord(todo))).join(" "),
  context: { version: 1 as const, records: todos.map(todoContextRecord) },
});

/**
 * The orchestrator with thread A in it, whose agent ends a turn when it is told to. It tells what
 * became of a thread's messages and turns, which the follower tells the list.
 */
const makeEngine = Effect.gen(function* () {
  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const started = yield* Queue.unbounded<void>();
  const turnEnds = yield* Queue.unbounded<void>();
  const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const adapter = makeCapturingCodexAdapter(turns, {
    response: "Done.",
    modelSelection,
    holdTurn: Queue.offer(started, undefined).pipe(Effect.andThen(Queue.take(turnEnds))),
  });
  const live = TodoThreadLinks.layer.pipe(
    Layer.provideMerge(
      ProviderReplayHarness.layerWithRegistry(
        { name: "project-todos" },
        ProviderAdapterRegistry.layerSingle(adapter),
        { databaseLayer: Sqlite.layerMemory },
      ).pipe(
        Layer.provideMerge(
          Layer.merge(layer, OrchestrationEventStore.layer.pipe(Layer.provide(Sqlite.layerMemory))),
        ),
      ),
    ),
  );
  return { live, modelSelection, started, turnEnds, turns };
});

it.live("follows a thread's messages, and the thread itself", () =>
  Effect.gen(function* () {
    const { live, modelSelection, started, turnEnds, turns } = yield* makeEngine;
    yield* Effect.gen(function* () {
      const list = yield* makeList;
      const engine = yield* Orchestrator.OrchestratorV2;
      const origin = { createdBy: "user", creationSource: "web" } as const;
      const until = (...wanted: ReadonlyArray<string>) =>
        list.subscribeList({ projectId: app }).pipe(
          Stream.map(({ todos }) => todos.map(described).sort()),
          Stream.takeUntil((seen) => seen.join() === wanted.join()),
          Stream.runDrain,
          Effect.timeoutOption("25 seconds"),
          Effect.andThen(list.shows(...wanted)),
        );
      let commands = 0;
      const command = () => ({
        commandId: CommandId.make(`command ${commands++}`),
        threadId: threadA,
      });
      const send = Effect.fnUntraced(function* (
        id: string,
        todos: ReadonlyArray<Todo>,
        type: "start_immediately" | "queue_after_active",
      ) {
        const message = todos.length === 0 ? { text: "Blue, go on" } : chips(todos);
        yield* engine.dispatch({
          type: "message.dispatch",
          ...command(),
          messageId: MessageId.make(id),
          ...message,
          attachments: [],
          dispatchMode: { type },
          ...origin,
        });
        const { runs } = yield* engine.getThreadRecords(threadA, ["runs"]);
        return runs.at(-1)!.id;
      });
      yield* engine.dispatch({
        type: "thread.create",
        ...command(),
        projectId: app,
        title: "A",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        ...origin,
      });
      const [a, b, c] = yield* Effect.forEach(["a", "b", "c"], (text) => list.add(text));

      yield* send("first", [a!], "start_immediately");
      yield* until("a:doing thread-a", "b:todo", "c:todo");
      // One that waits in the queue is the thread's too, until the user drops the message.
      const second = yield* send("second", [b!], "queue_after_active");
      const dropped = yield* send("third", [c!], "queue_after_active");
      yield* until("a:doing thread-a", "b:doing thread-a", "c:doing thread-a");
      const title = (yield* list.list()).find(({ id }) => id === a!.id)?.threads[0]?.title;
      assert.strictEqual(title, "A");
      yield* engine.dispatch({ type: "queued-run.cancel", ...command(), runId: dropped });
      yield* until("a:doing thread-a", "b:doing thread-a", "c:todo");
      // Ticked while its message waits: the agent is told to leave it.
      yield* list.run({ type: "update", id: b!.id, status: "done" });
      yield* Queue.offer(turnEnds, undefined);
      yield* Queue.takeN(started, 2).pipe(Effect.timeout("25 seconds"));
      const told = yield* Ref.get(turns);
      assert.include(told[0]?.text, "call update_todo(");
      assert.include(told[1]?.text, "completed after this message was sent. Do not do it.");

      // Settled, the thread is over: what it did not finish is to do again. A reply reopens it.
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      yield* Queue.offer(turnEnds, undefined);
      yield* events
        .streamProjectedApplicationEvents({
          afterSequence: 0,
          filter: (stored) =>
            "event" in stored &&
            stored.event.type === "run.updated" &&
            stored.event.payload.id === second &&
            stored.event.payload.status === "completed",
          project: ({ sequence }) => ({ sequence }),
        })
        .pipe(Stream.take(1), Stream.runDrain, Effect.timeout("25 seconds"));
      yield* engine.dispatch({ type: "thread.settle", ...command() });
      yield* until("a:todo thread-a", "b:done thread-a", "c:todo");
      yield* send("go on", [], "start_immediately");
      yield* until("a:doing thread-a", "b:done thread-a", "c:todo");
      yield* engine.dispatch({ type: "thread.delete", ...command() });
      yield* until("a:todo", "b:done", "c:todo");
    }).pipe(Effect.provide(live));
  }),
);

it.effect("gives an agent its tasks as they are when it gets them", () =>
  Effect.gen(function* () {
    const list = yield* makeList;
    const [reworded, finished, deleted] = yield* Effect.forEach(["a", "b", "c"], (text) =>
      list.add(text),
    );
    const sent = chips([reworded!, finished!, deleted!]);
    yield* list.run({ type: "update", id: reworded!.id, text: "a, reworded" });
    yield* list.run({ type: "update", id: finished!.id, status: "done" });
    yield* list.run({ type: "delete", id: deleted!.id });
    const todos = yield* ProjectTodos.ProjectTodos;
    const delivered = (supportsMcpTools: boolean) =>
      ProjectTodos.withCurrentTodos(
        Option.some(todos),
        { providerSession: { capabilities: { tools: { supportsMcpTools } } } } as never,
        sent,
      ).pipe(
        Effect.map(({ context }) =>
          context.records.map((record) =>
            [
              record.text,
              ...("gone" in record ? [record.gone] : []),
              ...("toolless" in record ? ["toolless"] : []),
            ].join(" "),
          ),
        ),
      );
    assert.deepStrictEqual(yield* delivered(true), ["a, reworded", "b finished", "c deleted"]);
    assert.deepStrictEqual(yield* delivered(false), [
      "a, reworded toolless",
      "b finished toolless",
      "c deleted toolless",
    ]);
  }).pipe(Effect.provide(layer)),
);
