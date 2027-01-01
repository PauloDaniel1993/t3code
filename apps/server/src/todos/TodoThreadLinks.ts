import type {
  ApplicationProjectEvent,
  ApplicationStoredEvent,
} from "@t3tools/contracts/applicationEvent";
import type { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { sentTodoContexts } from "@t3tools/shared/composerContextReferences";
import { threadIsAtWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { isUnreadSteer } from "../orchestration-v2/NotificationMailbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProjectTodos from "./ProjectTodos.ts";

export type FollowedEvent = OrchestrationV2DomainEvent | ApplicationProjectEvent;

const isUnreadUserSteer = (
  item: OrchestrationV2TurnItem,
): item is Extract<OrchestrationV2TurnItem, { type: "user_message" }> =>
  item.type === "user_message" && isUnreadSteer(item);

/** A user's message in the conversation, pending until its agent has read it. */
const linksTodo = (item: OrchestrationV2TurnItem) =>
  item.type === "user_message" &&
  item.context?.records.some((record) => record.kind === "todo") === true;

/**
 * The few events that move a to-do. This runs for every event, streaming replies included, so it
 * only reads fields.
 */
const follows = (event: FollowedEvent): boolean => {
  switch (event.type) {
    case "turn-item.updated":
      return linksTodo(event.payload);
    case "message.updated":
      // Also one without a task: an edit may have taken it out.
      return event.payload.role === "user" && event.payload.runId !== null;
    case "run.updated":
      return event.payload.status === "rolled_back" || leftQueue(event.payload);
    case "thread.deleted":
    case "thread.archived":
    // Moving a thread to another project is one of these.
    case "thread.metadata-updated":
      return true;
    default:
      return false;
  }
};

/** Its turn begins, or it was withdrawn or joined to another turn. */
const leftQueue = ({ status, startedAt }: OrchestrationV2Run) =>
  startedAt === null && status !== "queued";

/** What the follower asks about threads. */
export interface Threads<E> {
  /** Null for a thread that is gone, archived or continued on another machine. */
  readonly projectOf: (threadId: ThreadId) => Effect.Effect<ProjectId | null, E>;
  /** A thread only keeps an item from the others while it is at work. */
  readonly atWork: (threadId: ThreadId) => Effect.Effect<boolean, E>;
  /** The messages its agent does not have yet: in its queue, or steered into its turn and unread. */
  readonly waiting: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<SentMessage>, E>;
}
export type SentMessage = Pick<OrchestrationV2ConversationMessage, "id" | "text" | "context">;

/** Only a record the text links reaches the agent. */
const linked = (message: Pick<SentMessage, "text" | "context">) =>
  sentTodoContexts(message.text, message.context?.records ?? []);

/** The thread's claim on these items. */
const claim = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  threadId: ThreadId,
  projectId: ProjectId,
  records: ProjectTodos.TodoClaim["todos"],
) {
  const todos = yield* ProjectTodos.ProjectTodos;
  const sent = yield* Effect.forEach(records, ({ todoId }) => todos.find(projectId, todoId));
  const holders = new Set(
    sent.flatMap((todo) => (todo?.status === "doing" && todo.threadId ? [todo.threadId] : [])),
  );
  holders.delete(threadId);
  // One that another thread is doing stays there while that thread is at work.
  const idle = yield* Effect.filter([...holders], (holder) =>
    Effect.map(threads.atWork(holder), (busy) => !busy),
  );
  // A thread only takes on its own project's items, so lists never mix.
  return { threadId, projectId, todos: records, idle };
});

/**
 * Notes what waits in a thread, from all its waiting messages: two may link the same item. The one
 * that was just `written` also takes its items from threads that stopped.
 */
const noteWaiting = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  threadId: ThreadId,
  written?: MessageId,
) {
  const todos = yield* ProjectTodos.ProjectTodos;
  const projectId = yield* threads.projectOf(threadId);
  if (projectId === null) return yield* todos.release(threadId);
  const waiting = yield* threads.waiting(threadId);
  const sent = waiting.filter(({ id }) => id === written).flatMap(linked);
  const { idle } = yield* claim(threads, threadId, projectId, sent);
  yield* todos.queue({ threadId, projectId, todos: waiting.flatMap(linked), sent, idle });
});

/** Gives back the items of those of these threads that are gone or in another project. */
const releaseGone = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  holders: ReadonlyArray<ThreadId>,
) {
  const todos = yield* ProjectTodos.ProjectTodos;
  for (const threadId of holders) {
    yield* todos.release(threadId, (yield* threads.projectOf(threadId)) ?? undefined);
  }
});

/**
 * Run at start: a thread may have been deleted, archived or moved while the server was down, a
 * message may have left its queue, or an event may have failed every retry.
 */
export const catchUp = Effect.fnUntraced(function* <E>(threads: Threads<E>) {
  const todos = yield* ProjectTodos.ProjectTodos;
  const holders = yield* todos.holders;
  yield* releaseGone(threads, holders);
  for (const threadId of holders) {
    if (yield* todos.hasQueued(threadId)) yield* noteWaiting(threads, threadId);
  }
});

/** Follows threads for the to-do items sent to them. */
export const handle = Effect.fnUntraced(
  function* <E>(event: FollowedEvent, threads: Threads<E>) {
    const todos = yield* ProjectTodos.ProjectTodos;
    switch (event.type) {
      case "turn-item.updated": {
        const { payload: item } = event;
        if (item.type !== "user_message") return;
        const projectId = yield* threads.projectOf(item.threadId);
        if (item.status === "completed" && item.runId !== null && projectId !== null) {
          const claimed = yield* claim(threads, item.threadId, projectId, linked(item));
          // The item may be written again later; when its agent received it does not change.
          const at = item.completedAt ?? event.occurredAt;
          yield* todos.take({ ...claimed, runId: item.runId, at });
        }
        return yield* noteWaiting(threads, item.threadId);
      }
      case "message.updated":
        if (linked(event.payload).length > 0 || (yield* todos.hasQueued(event.threadId))) {
          yield* noteWaiting(threads, event.threadId, event.payload.id);
        }
        return;
      case "run.updated": {
        if (yield* todos.hasQueued(event.threadId)) yield* noteWaiting(threads, event.threadId);
        if (event.payload.status !== "rolled_back") return;
        const holders = yield* todos.undo(event.payload.id, event.occurredAt);
        // An item may be back with a thread that was archived or moved since.
        return yield* releaseGone(threads, holders);
      }
      case "thread.deleted":
      case "thread.archived":
        return yield* todos.release(event.threadId);
      case "thread.metadata-updated":
        // Its agent can no longer complete what it was doing in the project it left, or anything
        // once the thread continues on another machine and only reads here.
        return yield* todos.release(
          event.threadId,
          event.payload.handoff?.state === "departed" ? undefined : event.payload.projectId,
        );
    }
  },
  (effect, event) =>
    effect.pipe(
      // A busy database gets a few more tries; after that the follower moves on, so one event
      // that cannot be handled never stops the ones behind it.
      Effect.retry({ times: 3, schedule: Schedule.exponential("1 second") }),
      Effect.catchCause((cause) =>
        Effect.logWarning("following a to-do's thread failed", { type: event.type, cause }),
      ),
    ),
);

const backoff = Schedule.exponential("5 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
);

const unwrap = (stored: ApplicationStoredEvent): FollowedEvent =>
  "event" in stored ? stored.event : stored;

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const threads: Threads<Orchestrator.OrchestratorV2Error> = {
      projectOf: (threadId) =>
        engine
          .getThreadShell(threadId)
          .pipe(
            Effect.map((thread) =>
              thread === null ||
              thread.archivedAt !== null ||
              thread.deletedAt !== null ||
              thread.handoff?.state === "departed"
                ? null
                : thread.projectId,
            ),
          ),
      atWork: (threadId) =>
        engine
          .getThreadShell(threadId)
          .pipe(Effect.map((thread) => thread !== null && threadIsAtWork(thread))),
      waiting: Effect.fnUntraced(function* (threadId) {
        const { runs } = yield* engine.getThreadRecords(threadId, ["runs"], {
          runStatuses: ["queued"],
        });
        const { messages } = yield* engine.getThreadRecords(threadId, ["messages"], {
          messageIds: runs.map((run) => run.userMessageId),
        });
        const { turnItems } = yield* engine.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["user_message"],
          turnItemStatuses: ["pending"],
        });
        const steers = turnItems.filter(isUnreadUserSteer);
        return [...messages, ...steers.map((steer) => ({ ...steer, id: steer.messageId }))];
      }),
    };
    // A failed stream comes back after the last event handled, so no change is skipped.
    let handled: number | undefined;
    const follow = (afterSequence: number) =>
      events
        .streamProjectedApplicationEvents({
          afterSequence,
          // Filtered before the live buffer, so streaming replies are never queued.
          filter: (stored) => follows(unwrap(stored)),
          project: (stored) => ({ sequence: stored.sequence, event: unwrap(stored) }),
        })
        .pipe(
          Stream.runForEach(({ sequence, event }) =>
            handle(event, threads).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  handled = sequence;
                }),
              ),
            ),
          ),
        );
    yield* forkParked(
      Effect.suspend(() =>
        handled === undefined ? events.latestApplicationSequence : Effect.succeed(handled),
      ).pipe(
        Effect.flatMap((afterSequence) => {
          handled = afterSequence;
          return catchUp(threads).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("catching up with the to-dos of threads failed", { cause }),
            ),
            Effect.andThen(follow(afterSequence)),
          );
        }),
        Effect.tapCause((cause) => Effect.logWarning("to-do thread stream failed", { cause })),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- background follower: tasks stop moving if it stays down; the capped backoff runs until the server stops
        Effect.retry(backoff),
      ),
    );
  }),
);
