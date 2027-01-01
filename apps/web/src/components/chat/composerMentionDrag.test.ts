import { describe, expect, it } from "@effect/vitest";

import {
  COMPOSER_MENTION_DRAG_TYPE,
  COMPOSER_TODO_DRAG_TYPE,
  type ComposerMentionDropHost,
  encodeTodoDragPayload,
  makeComposerMentionDragHandlers,
} from "./composerMentionDrag.ts";
import { todoRefusal } from "@t3tools/client-runtime/project-todos";
import { ProjectId, ThreadId, TodoId } from "@t3tools/contracts/baseSchemas";

const makeDragEvent = (options?: {
  mention?: string;
  types?: ReadonlyArray<string>;
  format?: string;
}) => {
  const mention = options?.mention ?? "[index.md](docs/index.md)";
  const format = options?.format ?? COMPOSER_MENTION_DRAG_TYPE;
  const calls: Array<string> = [];
  const event = {
    dataTransfer: {
      types: options?.types ?? [format, "text/plain"],
      getData: (requested: string) => (requested === format ? mention : ""),
      dropEffect: "none",
    },
    nativeEvent: {
      stopPropagation: () => void calls.push("nativeStopPropagation"),
    },
    preventDefault: () => void calls.push("preventDefault"),
    stopPropagation: () => void calls.push("stopPropagation"),
  };
  return { event, calls };
};

const makeHost = (insertResult = true) => {
  const log: Array<string> = [];
  const host: ComposerMentionDropHost = {
    insertMentionAtEnd: (text) => {
      log.push(`insert:${text}`);
      return insertResult;
    },
    insertPullRequestAtEnd: (pullRequest) => {
      log.push(`pr:${pullRequest.number}`);
      return insertResult;
    },
    insertTodoAtEnd: (todo) => {
      const refusal = todoRefusal(
        todo,
        {
          projectId: ProjectId.make("project-app"),
          threadId: ThreadId.make("thread-a"),
          answeringQuestion: false,
        },
        (threadId) => threadId !== "stopped",
      );
      if (refusal) return refusal;
      log.push(`todo:${todo.id}:${todo.text}`);
      return insertResult ? "inserted" : "busy";
    },
    setDragActive: (active) => void log.push(`active:${active}`),
    onInsertRejected: (reason) => void log.push(reason ?? "rejected"),
  };
  return { host, log };
};

describe("makeComposerMentionDragHandlers", () => {
  it("leaves drags without the mention payload alone", () => {
    const { host, log } = makeHost();
    const handlers = makeComposerMentionDragHandlers(host);
    const { event, calls } = makeDragEvent({ types: ["Files"] });
    handlers.onDragEnter(event);
    handlers.onDragOver(event);
    handlers.onDrop(event);
    expect(calls).toEqual([]);
    expect(log).toEqual([]);
  });
});

it("inserts a dropped to-do as its own item, unless another project or thread has it", () => {
  const { host, log } = makeHost();
  const drop = (
    projectId: string,
    held?: { status: "doing"; threadId: ThreadId; otherThreadIds?: ReadonlyArray<ThreadId> },
  ) => {
    const { event, calls } = makeDragEvent({
      format: COMPOSER_TODO_DRAG_TYPE,
      mention: encodeTodoDragPayload({
        id: TodoId.make("todo:1"),
        projectId: ProjectId.make(projectId),
        text: "Fix the sidebar",
        status: "todo",
        ...held,
      }),
    });
    makeComposerMentionDragHandlers(host).onDrop(event);
    return calls;
  };
  expect(drop("project-app")).toContain("preventDefault");
  drop("project-game");
  // Its own thread may send it again; another thread has to wait until it is given back.
  drop("project-app", { status: "doing", threadId: ThreadId.make("thread-a") });
  drop("project-app", { status: "doing", threadId: ThreadId.make("thread-b") });
  // So may each of several models it was sent to, and one that works keeps it from the rest.
  for (const [first, second] of [
    ["thread-b", "thread-a"],
    ["stopped", "thread-b"],
  ] as const) {
    const otherThreadIds = [ThreadId.make(second)];
    drop("project-app", { status: "doing", threadId: ThreadId.make(first), otherThreadIds });
  }
  expect(log).toEqual([
    "active:false",
    "todo:todo:1:Fix the sidebar",
    "active:false",
    "other-project",
    "active:false",
    "todo:todo:1:Fix the sidebar",
    "active:false",
    "other-thread",
    "active:false",
    "todo:todo:1:Fix the sidebar",
    "active:false",
    "other-thread",
  ]);
});
