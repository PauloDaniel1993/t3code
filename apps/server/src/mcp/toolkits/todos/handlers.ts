import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type Todo, type TodoError, type TodoRequest, todoRevision } from "@t3tools/contracts/todo";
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
  const { environmentId, thread: caller } = yield* McpInvocationContext.McpInvocationContext;
  if (caller === undefined) return yield* invalid("Call this from a T3 Code thread.");
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const thread = yield* threads
    .getThreadShell(caller.threadId)
    .pipe(Effect.mapError(() => invalid("Could not read this thread.")));
  if (thread === null) return yield* invalid("This thread no longer exists.");
  const { projectId, title } = thread;
  return { projectId, thread: { environmentId, threadId: caller.threadId, title } };
});

const linkedCallers = { refused: "change this project's tasks" } as const;

/**
 * The words of one list are held to about 6,000 tokens of its caller's context: past that, the
 * longest texts are cut to one length, which is what the shorter ones leave of it. The marker is
 * part of that length, so a cut text is always shorter than it was and stays a valid task text.
 * A row's id, state, dates and thread add about 60 tokens.
 */
const LIST_TEXT_BUDGET = 24_000;
const CUT = "… [cut; list_todos with this todoId returns it in full]";
const cut = (text: string, at: number) =>
  `${sliceCodeUnits(text, Math.max(0, at - CUT.length)).trimEnd()}${CUT}`;
const cutLength = (lengths: ReadonlyArray<number>) => {
  let left = LIST_TEXT_BUDGET;
  for (const [index, length] of lengths.toSorted((a, b) => a - b).entries()) {
    const share = Math.floor(left / (lengths.length - index));
    if (length > share) return share;
    left -= length;
  }
  return Number.POSITIVE_INFINITY;
};

const inFull = (todo: Todo) => ({ ...todo, revision: todoRevision(todo.text) });

/** Makes a change, now or once the machine that has the list is back. */
const change = Effect.fnUntraced(function* (request: TodoRequest) {
  const todos = yield* ProjectTodos.ProjectTodos;
  return yield* todos.run(request, { keep: true }).pipe(
    Effect.map((changed) => ({ todo: changed.todos.map(inFull)[0] })),
    Effect.catchIf(
      ({ reason }) => reason === "kept",
      ({ message }) => Effect.succeed({ note: message }),
    ),
    Effect.mapError(toFailure),
  );
});

export const layer = McpToolAccess.toLayer(TodosToolkit, {
  list_todos: McpToolAccess.reads(({ includeCompleted, todoId }) =>
    Effect.gen(function* () {
      const { projectId } = yield* readCaller;
      const todos = yield* ProjectTodos.ProjectTodos;
      const list = yield* todos
        .run({
          type: "list",
          projectId,
          ...(todoId === undefined ? {} : { todoIds: [todoId] }),
          ...(includeCompleted ? {} : { completedLimit: 0 }),
        })
        .pipe(Effect.mapError(toFailure));
      if (todoId !== undefined) {
        if (list.todos.length > 0) return { ...list, todos: list.todos.map(inFull) };
        return yield* invalid(`This project has no task with the id ${todoId}.`);
      }
      const at = cutLength(list.todos.map((todo) => todo.text.length));
      return {
        ...list,
        todos: list.todos.map((todo) =>
          todo.text.length > at ? { ...todo, text: cut(todo.text, at) } : inFull(todo),
        ),
      };
    }),
  ),
  add_todo: McpToolAccess.writes(
    ({ text }) =>
      Effect.flatMap(readCaller, ({ projectId }) => change({ type: "add", projectId, text })),
    { linkedCallers },
  ),
  update_todo: McpToolAccess.writes(
    ({ todoId, ...changes }) =>
      Effect.flatMap(readCaller, (caller) =>
        change({ type: "update", id: todoId, ...caller, ...changes }),
      ),
    { linkedCallers },
  ),
});
