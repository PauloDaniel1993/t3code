import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type Todo, TODO_TEXT_MAX_CHARS, todoRevision } from "@t3tools/contracts/todo";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../../../project/ProjectEnrichmentService.ts";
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
const environmentId = EnvironmentId.make("todo-tools-environment");

const scope = (thread: boolean): McpInvocationContext.McpInvocationScope => ({
  environmentId,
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
  McpToolAccessTestkit.liveThreadsLayer,
  Layer.effectDiscard(projects),
).pipe(
  Layer.provide(ProjectStore.layer),
  Layer.provide(Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {} as never)),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("todo-tools-home")),
    } as never),
  ),
  Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
);

/** An empty list, and the tools as an agent calls them. */
const harness = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM project_todos`;
  const { run } = yield* ProjectTodos.ProjectTodos;
  const todos = {
    add: (projectId: ProjectId, text: string) =>
      Effect.map(run({ type: "add", projectId, text }), (added) => added.todos[0]!),
    delete: ({ id }: Pick<Todo, "id">) => run({ type: "delete", id }),
    list: (projectId: ProjectId) =>
      Effect.map(run({ type: "list", projectId }), (list) => list.todos),
  };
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
      const foreign = yield* todos.add(otherProject, "Balance the dragon");

      expect(yield* call("list_todos", {}, false)).toMatchObject({
        message: "Call this from a T3 Code thread.",
      });
      const added = yield* call("add_todo", { text: "Fix the sidebar" });
      const revision = todoRevision("Fix the sidebar");
      expect(added).toMatchObject({ todo: { projectId: own, status: "todo", revision } });
      // One the agent found in the list is checked for new words like one it was sent.
      expect(yield* call("list_todos", {})).toMatchObject({ todos: [{ revision }] });
      const { id } = (added as { todo: Todo }).todo;

      const done = { revision, status: "done" } as const;
      expect(yield* call("update_todo", { todoId: foreign.id, ...done })).toMatchObject({
        code: "invalid_request",
      });
      expect(yield* todos.list(otherProject)).toEqual([foreign]);

      // It begins one from the list, rewords it, and finishes it, in its own thread.
      const begun = yield* call("update_todo", { todoId: id, revision, status: "doing" });
      expect(begun).toMatchObject({
        todo: { status: "doing", threads: [{ environmentId, threadId }] },
      });
      const text = "Fix the sidebar and the header";
      expect(yield* call("update_todo", { todoId: id, revision, text })).toMatchObject({
        todo: { text, status: "doing" },
      });
      expect(yield* call("update_todo", { todoId: id, ...done })).toMatchObject({
        message: expect.stringContaining(todoRevision(text)),
      });
      const now = { todoId: id, ...done, revision: todoRevision(text) };
      expect(yield* call("update_todo", now)).toMatchObject({ todo: { status: "done" } });
      // Finished work is left out unless asked for, so a list does not spend context on it.
      expect(yield* call("list_todos", {})).toMatchObject({ todos: [], completedCount: 1 });
      expect(yield* call("list_todos", { includeCompleted: true })).toMatchObject({
        todos: [{ id, status: "done" }],
      });
    }),
  );

  it.effect("list within a budget, and one to-do in full", () =>
    Effect.gen(function* () {
      const { todos, call } = yield* harness;
      const foreign = yield* todos.add(otherProject, "Balance the dragon");

      // A long list costs its caller a bounded amount of context: its texts are cut to an equal
      // share of it, never inside a character, and one to-do is read in full by its id.
      const longTodos = yield* Effect.forEach(Array.from({ length: 13 }), (_, index) =>
        todos.add(own, `${index} `.padEnd(TODO_TEXT_MAX_CHARS, "words")),
      );
      // Its two-unit characters start at odd offsets, so an even cut would fall inside one.
      yield* todos.add(own, `a${"👍".repeat(999)}`);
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
        todos.add(own, `Short ${index}`),
      );
      const mixed = (yield* call("list_todos", {})) as typeof listed;
      expect(mixed.todos.filter((todo) => todo.text.startsWith("Short"))).toHaveLength(30);
      expect(words(mixed)).toBeGreaterThan(23_000);
      // A list just over the budget is cut near the longest a to-do may be. The marker does not
      // take a cut text past that, where the tool's result would no longer be valid.
      yield* Effect.forEach(longTodos.slice(11), (todo) => todos.delete(todo), {
        discard: true,
      });
      const nearly = (yield* call("list_todos", {})) as typeof listed;
      expect(nearly.todos.some((todo) => todo.text.endsWith(marker))).toBe(true);
      expect(nearly.todos.every((todo) => todo.text.length <= TODO_TEXT_MAX_CHARS)).toBe(true);
      expect(words(nearly)).toBeLessThanOrEqual(24_000);
      yield* Effect.forEach(short, (todo) => todos.delete(todo), { discard: true });
      const whole = longTodos[3]!;
      expect(yield* call("list_todos", { todoId: whole.id })).toMatchObject({ todos: [whole] });
      // By its id a completed one is read too, however many were completed after it.
      yield* call("update_todo", {
        todoId: whole.id,
        revision: todoRevision(whole.text),
        status: "done",
      });
      expect(yield* call("list_todos", { todoId: whole.id })).toMatchObject({
        todos: [{ id: whole.id, text: whole.text, status: "done" }],
        completedCount: 1,
      });
      expect(yield* call("list_todos", { todoId: foreign.id })).toMatchObject({
        code: "invalid_request",
      });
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
