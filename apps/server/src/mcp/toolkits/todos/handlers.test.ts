import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TODO_TEXT_MAX_CHARS, todoRevision } from "@t3tools/contracts/todo";
import {
  formatComposerContextReference,
  todoContextRecord,
} from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as ProjectTodos from "../../../todos/ProjectTodos.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import { ToolSearchToolkit } from "../toolSearch/tools.ts";
import * as TodosHandlers from "./handlers.ts";
import { TodosToolkit } from "./tools.ts";

const threadId = ThreadId.make("todo-tools-thread");
// The test threads all belong to this project.
const own = ProjectId.make("project:mcp-test");
const otherProject = ProjectId.make("project:other");
const other = ThreadId.make("thread:other-model");
const current = RunId.make("run:mcp-test");
const earlier = RunId.make("run:earlier");

/** What the tools find when they ask about threads. Each test starts with this. */
const unasked = {
  otherShell: { activityRunStatus: "running" } as object,
  messages: [] as ReadonlyArray<object>,
  rewound: [] as ReadonlyArray<RunId>,
};
const asked = { ...unasked };

const scope = (thread: boolean): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("todo-tools-environment"),
  requestNamespace: "todo-tools-provider-session",
  thread: thread
    ? {
        threadId,
        providerSessionId: "todo-tools-provider-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      }
    : undefined,
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});
const threadsLayer = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
    ThreadManagementService.ThreadManagementService.of({
      ...real,
      getThreadRecords: () =>
        Effect.sync(
          () => ({ turnItems: asked.messages, runs: asked.rewound.map((id) => ({ id })) }) as never,
        ),
      getThreadShell: (id) =>
        Effect.sync(() =>
          id === other
            ? {
                ...McpToolAccessTestkit.liveThreadShell(id, { activeRunId: null }),
                ...asked.otherShell,
              }
            : McpToolAccessTestkit.liveThreadShell(id),
        ),
    }),
  ),
).pipe(Layer.provide(McpToolAccessTestkit.liveThreadsLayer));
const projects = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const id of [own, otherProject]) {
    yield* sql`
      INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${id}, ${id}, ${id}, '{}', '2026-12-31', '2026-12-31')`;
  }
});
// One for all tests: each build starts a database and an orchestrator of its own.
const layerServices = Layer.mergeAll(
  ProjectTodos.layer,
  threadsLayer,
  Layer.effectDiscard(projects),
).pipe(Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)));

/** An empty list, and the tools as an agent calls them. */
const harness = Effect.gen(function* () {
  Object.assign(asked, unasked);
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM project_todos`;
  const todos = yield* ProjectTodos.ProjectTodos;
  const services = yield* Effect.context<
    ProjectTodos.ProjectTodos | ThreadManagementService.ThreadManagementService
  >();
  const toolkit = yield* TodosToolkit.pipe(
    Effect.provide(McpToolAccess.HandlersLayer.layer(TodosHandlers.layer)),
  );
  const call = <Name extends keyof typeof TodosToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    inThread = true,
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope(inThread)),
      Effect.provide(services),
    );
  return { todos, call };
});

it.layer(layerServices)("the to-do tools", (it) => {
  it.effect("stay in their own thread's project", () =>
    Effect.gen(function* () {
      const { todos, call } = yield* harness;
      const foreign = yield* todos.add({ projectId: otherProject, text: "Balance the dragon" });

      expect(yield* call("list_todos", {}, false)).toMatchObject({
        message: "Call this from a T3 Code thread.",
      });
      const added = yield* call("add_todo", { text: "Fix the sidebar" });
      const revision = todoRevision("Fix the sidebar");
      expect(added).toMatchObject({ projectId: own, status: "todo", revision });
      // One the agent found in the list is checked for new words like one it was sent.
      expect(yield* call("list_todos", {})).toMatchObject({ todos: [{ revision }] });
      const id = (added as { id: typeof foreign.id }).id;

      expect(yield* call("complete_todo", { todoId: foreign.id, revision })).toMatchObject({
        code: "invalid_request",
      });
      expect((yield* todos.list({ projectId: foreign.projectId })).todos).toEqual([foreign]);

      expect(yield* call("complete_todo", { todoId: id, revision: "00000000" })).toMatchObject({
        message: expect.stringContaining(revision),
      });
      expect(yield* call("complete_todo", { todoId: id, revision })).toMatchObject({
        status: "done",
      });
      // Finished work is left out unless asked for, so a list does not spend context on it.
      expect(yield* call("list_todos", {})).toMatchObject({ todos: [], completedCount: 1 });
      expect(yield* call("list_todos", { includeCompleted: true })).toMatchObject({
        todos: [{ id, status: "done" }],
      });
      // The completion is its turn's, so rewinding that turn opens the to-do again.
      yield* todos.undo(current, yield* DateTime.now);
      expect((yield* todos.find(own, id))?.status).toBe("todo");
      yield* todos.delete(id);
      expect((yield* todos.list({ projectId: own })).todos).toEqual([]);
    }),
  );

  it.effect("list within a budget, and one to-do in full", () =>
    Effect.gen(function* () {
      const { todos, call } = yield* harness;
      const foreign = yield* todos.add({ projectId: otherProject, text: "Balance the dragon" });

      // A long list costs its caller a bounded amount of context: its texts are cut to an equal
      // share of it, never inside a character, and one to-do is read in full by its id.
      const longTodos = yield* Effect.forEach(Array.from({ length: 13 }), (_, index) =>
        todos.add({ projectId: own, text: `${index} `.padEnd(TODO_TEXT_MAX_CHARS, "words") }),
      );
      // Its two-unit characters start at odd offsets, so an even cut would fall inside one.
      yield* todos.add({ projectId: own, text: `a${"👍".repeat(999)}` });
      const listed = (yield* call("list_todos", {})) as {
        todos: ReadonlyArray<{ text: string; revision?: string }>;
      };
      expect(listed.todos).toHaveLength(14);
      const marker = "… [cut; list_todos with this todoId returns it in full]";
      expect(listed.todos.every((todo) => todo.text.endsWith(marker))).toBe(true);
      // Its revision comes with the whole text only, so a cut one is read before it is completed.
      expect(listed.todos.every((todo) => todo.revision === undefined)).toBe(true);
      const words = (list: typeof listed) =>
        list.todos.reduce((sum, todo) => sum + todo.text.length, 0);
      expect(words(listed)).toBeLessThanOrEqual(24_000);
      expect(listed.todos.every((todo) => todo.text.isWellFormed())).toBe(true);
      // Short to-dos are returned whole, and what they leave of the budget goes to the long ones.
      const short = yield* Effect.forEach(Array.from({ length: 30 }), (_, index) =>
        todos.add({ projectId: own, text: `Short ${index}` }),
      );
      const mixed = (yield* call("list_todos", {})) as typeof listed;
      expect(mixed.todos.filter((todo) => todo.text.startsWith("Short"))).toHaveLength(30);
      expect(words(mixed)).toBeGreaterThan(23_000);
      // A list just over the budget is cut near the longest a to-do may be. The marker does not
      // take a cut text past that, where the tool's result would no longer be valid.
      yield* Effect.forEach(longTodos.slice(11), (todo) => todos.delete(todo.id), {
        discard: true,
      });
      const nearly = (yield* call("list_todos", {})) as typeof listed;
      expect(nearly.todos.some((todo) => todo.text.endsWith(marker))).toBe(true);
      expect(nearly.todos.every((todo) => todo.text.length <= TODO_TEXT_MAX_CHARS)).toBe(true);
      expect(words(nearly)).toBeLessThanOrEqual(24_000);
      yield* Effect.forEach(short, (todo) => todos.delete(todo.id), { discard: true });
      const whole = longTodos[3]!;
      expect(yield* call("list_todos", { todoId: whole.id })).toMatchObject({ todos: [whole] });
      // By its id a completed one is read too, however many were completed after it.
      yield* call("complete_todo", { todoId: whole.id, revision: todoRevision(whole.text) });
      expect(yield* call("list_todos", { todoId: whole.id })).toMatchObject({
        todos: [{ id: whole.id, text: whole.text, status: "done" }],
        completedCount: 1,
      });
      expect(yield* call("list_todos", { todoId: foreign.id })).toMatchObject({
        code: "invalid_request",
      });
    }),
  );

  it.effect("finish a finished to-do again only when their thread was sent it", () =>
    Effect.gen(function* () {
      const { todos, call } = yield* harness;
      // Finished again, a to-do stays as it was completed, unless it was sent to be redone.
      const { id: again } = yield* todos.add({ projectId: own, text: "Again" });
      const finish = call("complete_todo", { todoId: again, revision: todoRevision("Again") });
      yield* finish;
      const done = (yield* todos.find(own, again))!;
      const redo = [todoContextRecord(done)];
      const text = formatComposerContextReference(redo[0]!);
      const first = {
        text,
        context: { records: [todoContextRecord({ ...done, completedAt: undefined })] },
      };
      for (const [message, kept] of [
        [{}, true],
        [{ text: "No longer linked", context: { records: redo } }, true],
        // Steered into the turn, and not read yet.
        [{ text, context: { records: redo }, status: "pending" }, true],
        // Sent to a turn that was rewound.
        [{ text, context: { records: redo }, runId: earlier }, true],
        [{ text, context: { records: redo } }, false],
      ] as const) {
        // The message that had it done the first time is in the thread too.
        asked.messages = [{}, message].map((last) => ({
          type: "user_message",
          messageId: "redo",
          status: "completed",
          runId: current,
          ...first,
          ...last,
        }));
        asked.rewound = [earlier];
        yield* TestClock.adjust("1 second");
        yield* finish;
        expect((yield* todos.find(own, again))!.completedAt === done.completedAt).toBe(kept);
      }
    }),
  );

  it.effect("leave a to-do to the thread that is at work with it", () =>
    Effect.gen(function* () {
      const { todos, call } = yield* harness;
      // Sent to two models, a to-do is kept by the thread that has it while that one is at work. When
      // both stopped with a question, the one that is answered finishes it.
      const running = { activityRunStatus: "running" };
      const asks = (blocking: boolean) => ({
        ...running,
        pendingRuntimeRequest: { kind: "user_input", blocking },
      });
      for (const [text, stopped] of [
        ["Ask in words", { status: "completed" }],
        // A run stays open while a question card waits for the user.
        ["Ask in a card", asks(true)],
        // Stopped, with a queued message that is held until the user sends it.
        ["Hold", { status: "interrupted", handoffBlocked: true }],
      ] as const) {
        const shared = yield* todos.add({ projectId: own, text });
        const now = yield* DateTime.now;
        yield* todos.take({
          threadId: other,
          projectId: own,
          messageId: MessageId.make(text),
          runId: RunId.make(`run:${text}`),
          todos: [{ todoId: shared.id }],
          at: now,
        });
        const finish = { todoId: shared.id, revision: todoRevision(text) };
        for (const working of [running, { status: "queued" }, asks(false)]) {
          asked.otherShell = working;
          expect(yield* call("complete_todo", finish)).toMatchObject({
            message: expect.stringContaining("Another thread is working on this task"),
          });
        }
        asked.otherShell = stopped;
        expect(yield* call("complete_todo", finish)).toMatchObject({ status: "done", threadId });
        yield* todos.delete(shared.id);
      }
      // Sent to both in one message, it is done once one of them did it: in the turn that got the
      // message, in a later one, or in one that Resume started with a message that did not arrive.
      asked.otherShell = running;
      const both = yield* todos.add({ projectId: own, text: "Both" });
      const record = { ...todoContextRecord(both), shared: "send" };
      for (const [sent, ends] of [
        [
          { runId: current, status: "completed" },
          { status: "done", threadId },
        ],
        [
          { runId: earlier, status: "completed" },
          { status: "done", threadId },
        ],
        [
          { runId: earlier, status: "cancelled", resumed: true },
          { status: "done", threadId },
        ],
        // It was stopped before it got the message, and has done other work since.
        [{ runId: earlier, status: "cancelled" }, { code: "invalid_request" }],
        // The message was rewound, and with it the thread's part in the send.
        [{ runId: earlier, status: "completed", rewound: true }, { code: "invalid_request" }],
        // It had the item and gave it up: that is the other's alone then.
        [
          { runId: RunId.make("run:gave up"), status: "completed", gaveUp: true },
          { code: "invalid_request" },
        ],
      ] as const) {
        yield* todos.update({ id: both.id, status: "todo" });
        yield* todos.take({
          threadId: other,
          projectId: own,
          messageId: MessageId.make("both"),
          runId: RunId.make("run:both"),
          todos: [{ todoId: both.id, shared: "send" }],
          at: yield* DateTime.now,
        });
        if ("gaveUp" in sent) {
          yield* todos.take({
            threadId,
            projectId: own,
            messageId: MessageId.make("sent to both"),
            runId: sent.runId,
            todos: [{ todoId: both.id, shared: "send" }],
            at: yield* DateTime.now,
          });
          yield* todos.reconcile(threadId, { projectId: own, over: true });
        }
        asked.messages = [
          {
            type: "user_message",
            messageId: "sent to both",
            ...sent,
            text: formatComposerContextReference(record),
            context: { records: [record] },
          },
          ...("resumed" in sent
            ? [{ type: "user_message", status: "completed", runId: current, text: "" }]
            : []),
        ];
        asked.rewound = "rewound" in sent ? [earlier] : [];
        const finish = { todoId: both.id, revision: todoRevision("Both") };
        expect(yield* call("complete_todo", finish)).toMatchObject(ends);
      }
      // Once it is listed with the to-do, it may finish it whatever its last message says of it.
      yield* todos.update({ id: both.id, status: "todo" });
      for (const [who, run] of [
        [other, "run:both again"],
        [threadId, current],
      ] as const) {
        yield* todos.take({
          threadId: who,
          projectId: own,
          messageId: MessageId.make(run),
          runId: RunId.make(run),
          todos: [{ todoId: both.id, shared: "send" }],
          at: yield* DateTime.now,
        });
      }
      asked.messages = [];
      const finish = { todoId: both.id, revision: todoRevision("Both") };
      expect(yield* call("complete_todo", finish)).toMatchObject({ status: "done", threadId });
    }),
  );
});

it.effect("an agent that searches for its to-do tools finds all three", () =>
  Effect.gen(function* () {
    // An agent that has to search for its tools is told to look for `*_todo*`: that finds all three.
    expect(ToolSearchToolkit.tools.tool_search.description).toContain("(*_todo*)");
    const exposure = McpToolExposure.make(
      () =>
        Object.values(TodosToolkit.tools).map((tool) => ({
          name: tool.name,
          description: tool.description ?? "",
          inputSchema: {},
        })),
      () => Effect.void,
    );
    const found = yield* exposure.search("todo-tools-provider-session", "todo");
    expect(found.tools.map((tool) => tool.name).sort()).toEqual(
      Object.keys(TodosToolkit.tools).sort(),
    );
  }),
);
