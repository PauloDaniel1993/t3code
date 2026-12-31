import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PullRequestContextMetadata } from "@t3tools/contracts/composerContext";
import { Todo } from "@t3tools/contracts/todo";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const COMPOSER_MENTION_DRAG_TYPE = "application/x-t3code-composer-mention";

export const COMPOSER_PULL_REQUEST_DRAG_TYPE = "application/x-t3code-pull-request";

export const COMPOSER_TODO_DRAG_TYPE = "application/x-t3code-todo";

/** What a dragged item of the project's to-do list carries. */
export type TodoDragItem = Pick<Todo, "id" | "projectId" | "text" | "status" | "threadId">;
const TodoDragPayload = Schema.fromJsonString(
  Schema.Struct({
    id: Todo.fields.id,
    projectId: Todo.fields.projectId,
    text: Todo.fields.text,
    status: Todo.fields.status,
    threadId: Todo.fields.threadId,
  }),
);

export type TodoRefusal = "other-project" | "other-thread";

/**
 * Why a task cannot go into a thread's message: it is on another project's list, or another
 * thread is doing it and has to give it back first.
 */
export function todoRefusal(
  todo: TodoDragItem,
  target: { readonly projectId: ProjectId | null; readonly threadId: ThreadId | null },
): TodoRefusal | null {
  if (todo.projectId !== target.projectId) return "other-project";
  return todo.status === "doing" && todo.threadId !== undefined && todo.threadId !== target.threadId
    ? "other-thread"
    : null;
}
const decodeTodoPayload = Schema.decodeUnknownOption(TodoDragPayload);
export const encodeTodoDragPayload = Schema.encodeSync(TodoDragPayload);

const PullRequestDragPayload = Schema.fromJsonString(PullRequestContextMetadata);
const decodePullRequestPayload = Schema.decodeUnknownOption(PullRequestDragPayload);

export const encodePullRequestDragPayload = Schema.encodeSync(PullRequestDragPayload);

export function composerMentionFromTreePath(treePath: string): string | null {
  const relativePath = treePath.replace(/\/+$/, "");
  if (relativePath.length === 0) {
    return null;
  }
  return serializeComposerFileLink(relativePath);
}

export function dataTransferHasComposerMention(types: ReadonlyArray<string>): boolean {
  return (
    types.includes(COMPOSER_MENTION_DRAG_TYPE) ||
    types.includes(COMPOSER_PULL_REQUEST_DRAG_TYPE) ||
    types.includes(COMPOSER_TODO_DRAG_TYPE)
  );
}

interface ComposerMentionDragTransfer {
  readonly types: ReadonlyArray<string>;
  getData(format: string): string;
  dropEffect: string;
}

interface ComposerMentionDragEvent {
  readonly dataTransfer: ComposerMentionDragTransfer;
  readonly nativeEvent: { stopPropagation(): void };
  preventDefault(): void;
  stopPropagation(): void;
}

/** Insertion focuses next frame; synchronous focus would overwrite the unreconciled mention. */
export interface ComposerMentionDropHost {
  insertMentionAtEnd(text: string): boolean;
  insertPullRequestAtEnd(pullRequest: PullRequestContextMetadata): boolean;
  insertTodoAtEnd(todo: TodoDragItem): "inserted" | "busy" | TodoRefusal;
  setDragActive(active: boolean): void;
  onInsertRejected(reason?: TodoRefusal): void;
}

interface ComposerMentionDragHandlers {
  onDragEnter(event: ComposerMentionDragEvent): void;
  onDragOver(event: ComposerMentionDragEvent): void;
  onDrop(event: ComposerMentionDragEvent): void;
}

export function makeComposerMentionDragHandlers(
  host: ComposerMentionDropHost,
): ComposerMentionDragHandlers {
  // Stop native propagation so the editor cannot process claimed drags.
  const claim = (event: ComposerMentionDragEvent): boolean => {
    if (!dataTransferHasComposerMention(event.dataTransfer.types)) {
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    event.nativeEvent.stopPropagation();
    return true;
  };
  return {
    onDragEnter(event) {
      if (claim(event)) {
        host.setDragActive(true);
      }
    },
    onDragOver(event) {
      if (!claim(event)) {
        return;
      }
      // Tree drags allow only "move"; other drop effects cancel delivery.
      event.dataTransfer.dropEffect = "move";
      host.setDragActive(true);
    },
    onDrop(event) {
      if (!claim(event)) {
        return;
      }
      host.setDragActive(false);
      if (event.dataTransfer.types.includes(COMPOSER_PULL_REQUEST_DRAG_TYPE)) {
        const pullRequest = decodePullRequestPayload(
          event.dataTransfer.getData(COMPOSER_PULL_REQUEST_DRAG_TYPE),
        );
        if (Option.isSome(pullRequest) && !host.insertPullRequestAtEnd(pullRequest.value)) {
          host.onInsertRejected();
        }
        return;
      }
      if (event.dataTransfer.types.includes(COMPOSER_TODO_DRAG_TYPE)) {
        const todo = decodeTodoPayload(event.dataTransfer.getData(COMPOSER_TODO_DRAG_TYPE));
        const outcome = Option.isSome(todo) ? host.insertTodoAtEnd(todo.value) : "inserted";
        if (outcome === "busy") host.onInsertRejected();
        else if (outcome !== "inserted") host.onInsertRejected(outcome);
        return;
      }
      const mention = event.dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE);
      if (mention.length === 0) {
        return;
      }
      if (!host.insertMentionAtEnd(`${mention} `)) {
        host.onInsertRejected();
      }
    },
  };
}
