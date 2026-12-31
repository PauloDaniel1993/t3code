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
  /** The thread that last got this item in a message. */
  threadId: Schema.optional(ThreadId),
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
  /** Only these items, however long ago each was completed: one missing from the answer is gone. */
  todoIds: Schema.optional(Schema.Array(TodoId).check(Schema.isMaxLength(200))),
});
export type TodoListInput = typeof TodoListInput.Type;

export const TodoListResult = Schema.Struct({
  /** Newest first. Every open item, and only the latest completed ones. */
  todos: ForwardCompatibleArray(Todo),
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
  /** `todo` also drops the item's thread. Only a message puts an item in Doing. */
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
  /** The change was made from older words, so the client says what to do about the new ones. */
  reworded: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {}
