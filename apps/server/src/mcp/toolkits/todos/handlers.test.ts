import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as ProjectTodos from "../../../todos/ProjectTodos.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import { ToolSearchToolkit } from "../toolSearch/tools.ts";
import * as TodosHandlers from "./handlers.ts";
import { TodosToolkit } from "./tools.ts";

it.effect("an agent's to-do tools stay in its own thread's project", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("todo-tools-thread");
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
    const todos = yield* ProjectTodos.ProjectTodos;
    const layerBase = Layer.mergeAll(
      Layer.succeed(ProjectTodos.ProjectTodos, todos),
      McpToolAccessTestkit.liveThreadsLayer,
    );
    const toolkit = yield* TodosToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(TodosHandlers.layer).pipe(Layer.provide(layerBase)),
      ),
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
        Effect.provide(layerBase),
      );

    // The test threads all belong to this project.
    const own = ProjectId.make("project:mcp-test");
    const foreign = yield* todos.add({
      projectId: ProjectId.make("project:other"),
      text: "Balance the dragon",
    });

    expect(yield* call("list_todos", {}, false)).toMatchObject({
      message: "Call this from a T3 Code thread.",
    });
    const added = yield* call("add_todo", { text: "Fix the sidebar" });
    expect(added).toMatchObject({ projectId: own, status: "todo" });
    const id = (added as { id: typeof foreign.id }).id;

    for (const refused of [
      yield* call("complete_todo", { todoId: foreign.id }),
      yield* call("update_todo", { todoId: foreign.id, text: "Mine now" }),
      yield* call("delete_todo", { todoId: foreign.id }),
    ]) {
      expect(refused).toMatchObject({ code: "invalid_request" });
    }
    expect((yield* todos.list({ projectId: foreign.projectId })).todos).toEqual([foreign]);

    expect(yield* call("update_todo", { todoId: id, text: "Fix the sidebar width" })).toMatchObject(
      { text: "Fix the sidebar width" },
    );
    expect(yield* call("complete_todo", { todoId: id })).toMatchObject({ status: "done" });
    // Finished work is left out unless asked for, so a list does not spend context on it.
    expect(yield* call("list_todos", {})).toMatchObject({ todos: [], completedCount: 1 });
    expect(yield* call("list_todos", { includeCompleted: true })).toMatchObject({
      todos: [{ id, status: "done" }],
    });
    expect(yield* call("update_todo", { todoId: id, status: "todo" })).toMatchObject({
      status: "todo",
    });
    expect(yield* call("delete_todo", { todoId: id })).toEqual({ id });
    expect((yield* todos.list({ projectId: own })).todos).toEqual([]);

    // A long list costs its caller a bounded amount of context: its texts are cut to an equal
    // share of it, never inside a character, and one to-do is read in full by its id.
    const long = "word ".repeat(380).trim();
    const longTodos = yield* Effect.forEach(Array.from({ length: 13 }), (_, index) =>
      todos.add({ projectId: own, text: `${index} ${long}` }),
    );
    // Its two-unit characters start at odd offsets, so an even cut would fall inside one.
    yield* todos.add({ projectId: own, text: `a${"👍".repeat(999)}` });
    const listed = (yield* call("list_todos", {})) as { todos: ReadonlyArray<{ text: string }> };
    expect(listed.todos).toHaveLength(14);
    expect(listed.todos.every((todo) => todo.text.endsWith("… [cut]"))).toBe(true);
    expect(listed.todos.reduce((sum, todo) => sum + todo.text.length, 0)).toBeLessThan(24_200);
    expect(listed.todos.every((todo) => todo.text.isWellFormed())).toBe(true);
    const whole = longTodos[3]!;
    expect(yield* call("list_todos", { todoId: whole.id })).toMatchObject({ todos: [whole] });
    // By its id a completed one is read too, however many were completed after it.
    yield* call("complete_todo", { todoId: whole.id });
    expect(yield* call("list_todos", { todoId: whole.id })).toMatchObject({
      todos: [{ id: whole.id, text: whole.text, status: "done" }],
      completedCount: 1,
    });
    expect(yield* call("list_todos", { todoId: foreign.id })).toMatchObject({
      code: "invalid_request",
    });

    // An agent that has to search for its tools is told to look for `*_todo*`: that finds all five.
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
  }).pipe(
    Effect.provide(
      ProjectTodos.layer.pipe(
        Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
      ),
    ),
  ),
);
