import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { TodoError } from "@t3tools/contracts/todo";
import { sliceCodeUnits } from "@t3tools/shared/String";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectTodos from "../../../todos/ProjectTodos.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { TodosToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const toFailure = (error: TodoError) => invalid(error.message);

/** Every tool works on the calling thread's own project, so lists never mix. */
const readCaller = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = scope.thread?.threadId;
  if (threadId === undefined) return yield* invalid("Call this from a T3 Code thread.");
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const thread = yield* threads
    .getThreadShell(threadId)
    .pipe(Effect.mapError(() => invalid("Could not read this thread's project.")));
  if (thread === null) return yield* invalid("This thread no longer exists.");
  // A background subagent that outlives its run still completes for that run.
  const runId = thread.activeRunId ?? thread.latestRunId;
  return { threadId, projectId: thread.projectId, runId };
});

const linkedCallers = { refused: "change this project's to-dos" } as const;

/**
 * The words of one list are held to about 6,000 tokens of its caller's context: past that, the
 * longest texts are cut to one length, which is what the shorter ones leave of it. The marker is
 * part of that length, so a cut text is always shorter than it was and stays a valid task text.
 * A row's id, state and dates add about 50 tokens.
 */
const LIST_TEXT_BUDGET = 24_000;
const CUT = "… [cut; list_todos with this todoId returns it in full]";
const cut = (text: string, at: number) =>
  text.length > at ? `${sliceCodeUnits(text, Math.max(0, at - CUT.length)).trimEnd()}${CUT}` : text;
const cutLength = (lengths: ReadonlyArray<number>) => {
  let left = LIST_TEXT_BUDGET;
  for (const [index, length] of lengths.toSorted((a, b) => a - b).entries()) {
    const share = Math.floor(left / (lengths.length - index));
    if (length > share) return share;
    left -= length;
  }
  return Number.POSITIVE_INFINITY;
};

export const layer = McpToolAccess.toLayer(TodosToolkit, {
  list_todos: McpToolAccess.reads(({ includeCompleted, todoId }) =>
    Effect.gen(function* () {
      const { projectId } = yield* readCaller;
      const todos = yield* ProjectTodos.ProjectTodos;
      const list = yield* todos
        .list(includeCompleted && !todoId ? { projectId } : { projectId, completedLimit: 0 })
        .pipe(Effect.mapError(toFailure));
      if (todoId !== undefined) {
        const todo = yield* todos.find(projectId, todoId).pipe(Effect.mapError(toFailure));
        if (todo !== null) return { ...list, todos: [todo] };
        return yield* invalid(`This project has no to-do with the id ${todoId}.`);
      }
      const at = cutLength(list.todos.map((todo) => todo.text.length));
      return { ...list, todos: list.todos.map((todo) => ({ ...todo, text: cut(todo.text, at) })) };
    }),
  ),
  add_todo: McpToolAccess.writes(
    ({ text }) =>
      Effect.gen(function* () {
        const { projectId } = yield* readCaller;
        const todos = yield* ProjectTodos.ProjectTodos;
        return yield* todos.add({ projectId, text }).pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers },
  ),
  complete_todo: McpToolAccess.writes(
    ({ todoId, revision }) =>
      Effect.gen(function* () {
        const caller = yield* readCaller;
        const todos = yield* ProjectTodos.ProjectTodos;
        return yield* todos.complete(todoId, caller, revision).pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers },
  ),
  update_todo: McpToolAccess.writes(
    ({ todoId, text, status }) =>
      Effect.gen(function* () {
        const caller = yield* readCaller;
        const todos = yield* ProjectTodos.ProjectTodos;
        return yield* todos
          .update({ id: todoId, text, status }, caller)
          .pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers },
  ),
  delete_todo: McpToolAccess.writes(
    ({ todoId }) =>
      Effect.gen(function* () {
        const caller = yield* readCaller;
        const todos = yield* ProjectTodos.ProjectTodos;
        return yield* todos.delete(todoId, caller).pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers },
  ),
});
