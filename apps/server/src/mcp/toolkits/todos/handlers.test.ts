import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
import * as TodoThreadLinks from "../../../todos/TodoThreadLinks.ts";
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
const ended = RunId.make("run:ended");

/** What the tools find when they ask about threads. Each test starts with this. */
const unasked = {
  // A background subagent may call after its run ended: the thread then has no active run.
  outlivesRun: false,
  otherShell: { activityRunStatus: "running" } as object,
  sentInRun: [] as ReadonlyArray<{ status: string; runId: RunId; type: string }>,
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
      getThreadRecords: (_id, _fields, filter) =>
        Effect.sync(() => {
          const matches = ({ status, runId, type }: (typeof asked.sentInRun)[number]) =>
            filter?.turnItemStatuses?.includes(status as never) &&
            filter.turnItemRunIds?.includes(runId) &&
            filter.turnItemTypes?.includes(type as never);
          return { turnItems: asked.sentInRun.filter(matches) } as never;
        }),
      getThreadShell: (id) =>
        Effect.sync(() =>
          id === other
            ? {
                ...McpToolAccessTestkit.liveThreadShell(id, { activeRunId: null }),
                ...asked.otherShell,
              }
            : asked.outlivesRun
              ? {
                  ...McpToolAccessTestkit.liveThreadShell(id, { activeRunId: null }),
                  // The user followed it with another run, which is not the subagent's.
                  latestRunId: RunId.make("run:follow-up"),
                  pendingBackgroundTasks: [
                    {
                      kind: "subagent",
                      runId: ended,
                      providerInstanceId: ProviderInstanceId.make("codex"),
                    },
                    { kind: "command", runId: RunId.make("run:dev-server") },
                  ] as never,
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

  it.effect("complete for the caller's run, which a rewind undoes", () =>
    Effect.gen(function* () {
      const { todos, call } = yield* harness;
      // A completion belongs to its caller's run, so rewinding that run reopens it. A background
      // subagent that outlives its run completes for the run it came from.
      const threads: TodoThreadLinks.Threads<never> = {
        projectOf: () => Effect.succeed(own),
        keeps: () => Effect.succeed(false),
        resent: () => Effect.undefined,
      };
      for (const runId of [RunId.make("run:mcp-test"), ended]) {
        asked.outlivesRun = runId === ended;
        const text = `Completed in ${runId}`;
        const { id: unsent } = yield* todos.add({ projectId: own, text });
        expect(
          yield* call("complete_todo", { todoId: unsent, revision: todoRevision(text) }),
        ).toMatchObject({ status: "done" });
        yield* TodoThreadLinks.handle(
          {
            type: "run.updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: { id: runId, status: "rolled_back" },
          } as never,
          threads,
        ).pipe(Effect.provideService(ProjectTodos.ProjectTodos, todos));
        expect((yield* todos.find(own, unsent))?.status).toBe("todo");
      }
    }),
  );

  it.effect("finish a finished to-do again only when this turn was sent it", () =>
    Effect.gen(function* () {
      const { todos, call } = yield* harness;
      // Finished again, a to-do stays as it was completed, unless this turn was sent it to be redone.
      const { id: again } = yield* todos.add({ projectId: own, text: "Again" });
      const finish = call("complete_todo", { todoId: again, revision: todoRevision("Again") });
      yield* finish;
      const done = (yield* todos.find(own, again))!;
      const redo = [todoContextRecord(done)];
      const text = formatComposerContextReference(redo[0]!);
      for (const [message, kept] of [
        [
          { text, context: { records: [todoContextRecord({ ...done, completedAt: undefined })] } },
          true,
        ],
        [{ text: "No longer linked", context: { records: redo } }, true],
        // Steered into the turn, and not read yet.
        [{ text, context: { records: redo }, status: "pending" }, true],
        // Sent to another turn.
        [{ text, context: { records: redo }, runId: ended }, true],
        [{ text, context: { records: redo } }, false],
      ] as const) {
        const runId = RunId.make("run:mcp-test");
        asked.sentInRun = [
          { type: "user_message", status: "completed", runId, ...message } as never,
        ];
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
          runId: RunId.make(`run:${text}`),
          todos: [{ todoId: shared.id }],
          at: now,
        });
        const finish = { todoId: shared.id, revision: todoRevision(text) };
        for (const working of [running, { status: "queued" }, asks(false)]) {
          asked.otherShell = working;
          expect(yield* call("complete_todo", finish)).toMatchObject({
            message: expect.stringContaining("Another thread is working on this to-do"),
          });
        }
        asked.otherShell = stopped;
        expect(yield* call("complete_todo", finish)).toMatchObject({ status: "done", threadId });
      }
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
