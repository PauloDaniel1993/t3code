import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  EnvironmentId,
  ForwardCompatibleArray,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TodoId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { RepositoryIdentity } from "./environment.ts";

/**
 * A project's to-do list, kept by the user and shared by every thread of that project. It lives on
 * one machine, its home. The machines linked from there keep none and ask for it.
 */

export const TODO_TEXT_MAX_CHARS = 2_000;

/**
 * Every change sends the whole list, so both ends of it are held: with the text limit, the open
 * tasks of a full list come to about 400 KB. Only a task added or reopened in the list counts
 * against it: one that a rewound turn had finished, or that an agent was sent to do again, is
 * open however full the list is.
 */
export const TODO_OPEN_MAX = 200;

export const TodoText = TrimmedNonEmptyString.check(Schema.isMaxLength(TODO_TEXT_MAX_CHARS));

/**
 * A short stamp of a task's words. A task sent to a thread carries it, and the thread passes it
 * back when it completes the task, which tells whether the task was reworded in between.
 */
export const todoRevision = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

export const TodoStatus = Schema.Literals(["todo", "doing", "done"]);
export type TodoStatus = typeof TodoStatus.Type;

export const TodoThread = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** A client may not have loaded the thread. */
  title: Schema.optional(Schema.String),
});
export type TodoThread = typeof TodoThread.Type;

export const Todo = Schema.Struct({
  id: TodoId,
  projectId: ProjectId,
  text: TodoText,
  status: TodoStatus,
  /** Those doing it. In To do, those that began it and stopped. Once done, those that had it. */
  threads: Schema.Array(TodoThread),
  createdAt: IsoDateTime,
  completedAt: Schema.optional(IsoDateTime),
});
export type Todo = typeof Todo.Type;

/** The most completed items one list carries. */
export const TODO_COMPLETED_LIMIT_MAX = 2_000;

export const TodoListInput = Schema.Struct({
  projectId: ProjectId,
  /** How many completed items to send, newest first. 0 sends only their count. */
  completedLimit: Schema.optional(
    NonNegativeInt.check(Schema.isLessThanOrEqualTo(TODO_COMPLETED_LIMIT_MAX)),
  ),
  /**
   * Only these items, however long ago each was completed: one missing from the answer is gone.
   * None of them asks for the counts alone.
   */
  todoIds: Schema.optional(Schema.Array(TodoId).check(Schema.isMaxLength(200))),
});
export type TodoListInput = typeof TodoListInput.Type;

/** A list, or the items a change was made to, with no counts. */
export const TodoListResult = Schema.Struct({
  /** Newest first. Every open item, and only the latest completed ones. */
  todos: ForwardCompatibleArray(Todo),
  openCount: NonNegativeInt,
  completedCount: NonNegativeInt,
  /** The name of the machine that has the list, which does not answer now: nothing else is known. */
  awayOn: Schema.optional(Schema.String),
});
export type TodoListResult = typeof TodoListResult.Type;

export const TodoAddInput = Schema.Struct({ projectId: ProjectId, text: TodoText });
export type TodoAddInput = typeof TodoAddInput.Type;

export const TodoUpdateInput = Schema.Struct({
  id: TodoId,
  text: Schema.optional(TodoText),
  /** The words an edit began from: with others there now, it is refused instead of undoing them. */
  replaces: Schema.optional(TodoText),
  /** Either also takes the item from the threads that are doing it. Only a thread begins one. */
  status: Schema.optional(Schema.Literals(["todo", "done"])),
  /**
   * Sent with new words for an item that was open when its edit began: if it was completed
   * since, it goes back to To do, since nobody did the new words.
   */
  reopen: Schema.optional(Schema.Boolean),
});
export type TodoUpdateInput = typeof TodoUpdateInput.Type;

export const TodoDeleteInput = Schema.Struct({
  id: TodoId,
  /** The words the user confirmed to delete: with others there now, the delete is refused. */
  text: Schema.optional(TodoText),
});
export type TodoDeleteInput = typeof TodoDeleteInput.Type;

/** What a project's list is asked, by a client, an agent, or a thread that got or left an item. */
export const TodoRequest = Schema.Union([
  Schema.Struct({ type: Schema.Literal("list"), ...TodoListInput.fields }),
  Schema.Struct({
    type: Schema.Literal("add"),
    ...TodoAddInput.fields,
    /** Given by the asker, so a request that is delivered twice adds one item. */
    id: Schema.optional(TodoId),
  }),
  Schema.Struct({
    type: Schema.Literal("update"),
    ...TodoUpdateInput.fields,
    status: Schema.optional(TodoStatus),
    /** An agent's change: it began, finished or gave back the item in this thread. */
    thread: Schema.optional(TodoThread),
    /** An agent's change is refused for an item of another project, or with other words by now. */
    projectId: Schema.optional(ProjectId),
    revision: Schema.optional(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("delete"), ...TodoDeleteInput.fields }),
  /** The items a thread's message holds now. One it no longer holds is not the thread's. */
  Schema.Struct({
    type: Schema.Literal("message"),
    thread: TodoThread,
    messageId: MessageId,
    todos: Schema.Array(
      Schema.Struct({
        id: TodoId,
        /** It was finished when it was sent: that completion is asked for again. */
        completedAt: Schema.optional(IsoDateTime),
      }),
    ),
    at: IsoDateTime,
  }),
  /** One that is over does nothing until it goes on again. One that is gone never does. */
  Schema.Struct({
    type: Schema.Literal("thread"),
    threadId: ThreadId,
    state: Schema.Literals(["open", "over", "gone"]),
    at: IsoDateTime,
  }),
]);
export type TodoRequest = typeof TodoRequest.Type;

export class TodoError extends Schema.TaggedError<TodoError>()("TodoError", {
  message: Schema.String,
  todoId: Schema.optional(TodoId),
  /**
   * Why a change was refused, for the client to word: made from older words, a list with no room
   * for one more open task, a task or project that is gone, or a list whose machine does not
   * answer. An agent's change is "kept" then, and made once it does.
   */
  reason: Schema.optional(
    Schema.Literals(["reworded", "full", "missing", "no-project", "away", "kept"]),
  ),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Where the home of a list asks a machine it is linked to for what that one wants of its lists. */
export const PEER_LINK_TODOS_ROUTE = "/api/links/todos";

/** A request on its way home. The home's own project in that repository and folder has the list. */
export const RelayedTodoRequest = Schema.Struct({
  id: Schema.String,
  request: TodoRequest,
  repository: Schema.NullOr(RepositoryIdentity.mapFields(Struct.pick(["canonicalKey", "origin"]))),
  folder: Schema.String,
});
export type RelayedTodoRequest = typeof RelayedTodoRequest.Type;

export const TodoRelayInput = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** A list of the home's has changed since it last asked. */
  changed: Schema.Boolean,
  answers: Schema.Array(
    Schema.Struct({ id: Schema.String, result: Schema.Result(TodoListResult, TodoError) }),
  ),
});
export type TodoRelayInput = typeof TodoRelayInput.Type;

export const TodoRelayResult = Schema.Struct({ requests: Schema.Array(RelayedTodoRequest) });
export type TodoRelayResult = typeof TodoRelayResult.Type;
