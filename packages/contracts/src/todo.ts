import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TodoId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** A project's to-do list, kept by the user and shared by every thread of that project. */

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

export const Todo = Schema.Struct({
  id: TodoId,
  projectId: ProjectId,
  text: TodoText,
  status: TodoStatus,
  /** The thread that is doing it, did it, or began it before it went back to To do. */
  threadId: Schema.optional(ThreadId),
  /** That thread's title: a client may not have loaded the thread. */
  threadTitle: Schema.optional(Schema.String),
  /** A thread put it where it is: took it, completed it or gave it back. If not, the user did. */
  byThread: Schema.optional(Schema.Boolean),
  /** The other threads that are doing it: it was sent to several models at once. */
  otherThreadIds: Schema.optional(Schema.Array(ThreadId)),
  /** The send to several models that thread got it from, as its message's record has it. */
  shared: Schema.optional(Schema.String),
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

export const TodoListResult = Schema.Struct({
  /** Newest first. Every open item, and only the latest completed ones. */
  todos: ForwardCompatibleArray(Todo),
  openCount: NonNegativeInt,
  completedCount: NonNegativeInt,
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

export class TodoError extends Schema.TaggedError<TodoError>()("TodoError", {
  message: Schema.String,
  todoId: Schema.optional(TodoId),
  /**
   * Why a change was refused, for the client to word: made from older words, a list with no room
   * for one more open task, or a task or project that is gone.
   */
  reason: Schema.optional(Schema.Literals(["reworded", "full", "missing", "no-project"])),
  cause: Schema.optional(Schema.Defect()),
}) {}
