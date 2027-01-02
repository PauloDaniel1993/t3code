import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ThreadId, TodoId } from "@t3tools/contracts/baseSchemas";
import { type Todo, type TodoError, todoRevision } from "@t3tools/contracts/todo";
import { sliceCodeUnits } from "@t3tools/shared/String";
import {
  holdsTodos,
  sentTodoContexts,
  todoThreads,
} from "@t3tools/shared/composerContextReferences";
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
    .pipe(Effect.mapError(() => invalid("Could not read the task's thread.")));
});

/** Every tool works on the calling thread's own project, so lists never mix. */
const readCaller = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = scope.thread?.threadId;
  if (threadId === undefined) return yield* invalid("Call this from a T3 Code thread.");
  const thread = yield* readThread(threadId);
  if (thread === null) return yield* invalid("This thread no longer exists.");
  const runId = thread.activeRunId ?? thread.latestRunId;
  return { threadId, projectId: thread.projectId, runId };
});

/**
 * A to-do as a thread was last sent it: to have a completion redone, or in a message to several
 * models. Its agent may finish it in a later turn, or before the to-do is in Doing.
 */
export const lastSent = Effect.fnUntraced(function* (threadId: ThreadId, todoId: TodoId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { turnItems, runs } = yield* threads
    .getThreadRecords(threadId, ["turnItems", "runs"], {
      turnItemTypes: ["user_message"],
      runStatuses: ["rolled_back"],
    })
    .pipe(Effect.mapError(() => invalid("Could not read this thread's messages.")));
  const rewound = new Set<string | null>(runs.map((run) => run.id));
  let resumed = false;
  for (const item of turnItems.toReversed()) {
    if (item.type !== "user_message" || rewound.has(item.runId)) continue;
    // A pending one is a steer that its agent is yet to read. One that never reached it is
    // cancelled, and stays so when Resume, a message without text, sends it again.
    const { status, messageId, runId } = item;
    const reached: boolean = status !== "pending" && (status !== "cancelled" || resumed);
    resumed = item.text === "" && reached;
    const sent = reached
      ? sentTodoContexts(item.text, item.context?.records ?? []).find((to) => to.todoId === todoId)
      : undefined;
    if (sent !== undefined) return { ...sent, messageId, runId };
  }
  return undefined;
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

export const layer = McpToolAccess.toLayer(TodosToolkit, {
  list_todos: McpToolAccess.reads(({ includeCompleted, todoId }) =>
    Effect.gen(function* () {
      const { projectId } = yield* readCaller;
      const todos = yield* ProjectTodos.ProjectTodos;
      const list = yield* todos
        .list({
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
        const todo = yield* todos.find(caller.projectId, todoId).pipe(Effect.mapError(toFailure));
        const holders = todoThreads(todo);
        const own = holders.includes(caller.threadId);
        const idle = own
          ? []
          : yield* Effect.filter(holders, (holder) =>
              Effect.map(readThread(holder), (thread) => !holdsTodos(thread)),
            );
        const sent = own ? undefined : yield* lastSent(caller.threadId, todoId);
        return yield* todos
          .complete(todoId, { ...caller, idle, sent }, revision)
          .pipe(Effect.mapError(toFailure));
      }),
    { linkedCallers },
  ),
});
