import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type Todo, type TodoError, todoRevision } from "@t3tools/contracts/todo";
import { sliceCodeUnits } from "@t3tools/shared/String";
import { sentTodoContexts } from "@t3tools/shared/composerContextReferences";
import { threadIsAtWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectTodos from "../../../todos/ProjectTodos.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { TodosToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const toFailure = (error: TodoError) => invalid(error.message);

const readThread = Effect.fnUntraced(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  return yield* threads
    .getThreadShell(threadId)
    .pipe(Effect.mapError(() => invalid("Could not read the to-do's thread.")));
});

/** Every tool works on the calling thread's own project, so lists never mix. */
const readCaller = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = scope.thread?.threadId;
  if (threadId === undefined) return yield* invalid("Call this from a T3 Code thread.");
  const thread = yield* readThread(threadId);
  if (thread === null) return yield* invalid("This thread no longer exists.");
  // A background subagent that outlives its run still completes for that run, which the user may
  // have followed with another.
  const outlived = new Set(
    (thread.pendingBackgroundTasks ?? []).flatMap((task) =>
      task.kind === "subagent" ? [task.runId] : [],
    ),
  );
  const [subagentRun] = outlived.size === 1 ? outlived : [];
  const runId = thread.activeRunId ?? subagentRun ?? thread.latestRunId;
  return { threadId, projectId: thread.projectId, runId };
});

/**
 * A finished to-do is only finished again by a turn that was sent it to be redone. That turn may be
 * done before the to-do went back to Doing.
 */
const redoneCompletion = Effect.fnUntraced(function* (
  caller: Effect.Success<typeof readCaller>,
  todo: Todo | null,
) {
  if (todo?.status !== "done" || caller.runId === null) return undefined;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  // Not one steered into the turn that its agent is yet to read.
  const { turnItems } = yield* threads
    .getThreadRecords(caller.threadId, ["turnItems"], {
      turnItemRunIds: [caller.runId],
      turnItemTypes: ["user_message"],
      turnItemStatuses: ["completed"],
    })
    .pipe(Effect.mapError(() => invalid("Could not read the messages of this turn.")));
  return turnItems.some(
    (item) =>
      item.type === "user_message" &&
      sentTodoContexts(item.text, item.context?.records ?? []).some(
        (sent) => sent.todoId === todo.id && sent.completedAt === todo.completedAt,
      ),
  )
    ? todo.completedAt
    : undefined;
});

/** A thread that waits for the user's answer gets no further by itself, so it keeps nothing. */
const keepsTodo = (thread: OrchestrationV2ThreadShell | null) =>
  thread !== null &&
  threadIsAtWork(thread) &&
  (thread.pendingRuntimeRequest === null || thread.pendingRuntimeRequest.blocking === false);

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
        if (todo !== null) return { ...list, todos: [inFull(todo)] };
        return yield* invalid(`This project has no to-do with the id ${todoId}.`);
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
      Effect.gen(function* () {
        const { projectId } = yield* readCaller;
        const todos = yield* ProjectTodos.ProjectTodos;
        return yield* todos
          .add({ projectId, text })
          .pipe(Effect.map(inFull), Effect.mapError(toFailure));
      }),
    { linkedCallers },
  ),
  complete_todo: McpToolAccess.writes(
    ({ todoId, revision }) =>
      Effect.gen(function* () {
        const caller = yield* readCaller;
        const todos = yield* ProjectTodos.ProjectTodos;
        // Sent to several threads, a to-do may be finished by one after the one that has it stopped.
        const todo = yield* todos.find(caller.projectId, todoId).pipe(Effect.mapError(toFailure));
        const holder = todo?.status === "doing" ? todo.threadId : undefined;
        const busy =
          holder === undefined ||
          holder === caller.threadId ||
          keepsTodo(yield* readThread(holder));
        const redoes = yield* redoneCompletion(caller, todo);
        return yield* todos
          .complete(todoId, { ...caller, idleHolder: busy ? undefined : holder, redoes }, revision)
          .pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers },
  ),
});
