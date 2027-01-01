import type {
  ApplicationProjectEvent,
  ApplicationStoredEvent,
} from "@t3tools/contracts/applicationEvent";
import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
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

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProjectTodos from "./ProjectTodos.ts";

export type FollowedEvent = OrchestrationV2DomainEvent | ApplicationProjectEvent;

/** An item of the conversation that says an agent received a user's message. */
type Received = Extract<OrchestrationV2TurnItem, { type: "user_message" }> & { runId: RunId };
const isReceived = (item: OrchestrationV2TurnItem): item is Received =>
  item.type === "user_message" &&
  // One steered into a turn is pending until its agent has read it.
  item.status === "completed" &&
  item.runId !== null &&
  item.context?.records.some((record) => record.kind === "todo") === true;

/**
 * The few events that move a to-do. This runs for every event, streaming replies included, so it
 * only reads fields.
 */
const follows = (event: FollowedEvent): boolean => {
  switch (event.type) {
    case "turn-item.updated":
      return isReceived(event.payload);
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
  /** The messages in its queue, first one first. */
  readonly waiting: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<Waiting>, E>;
}
export type Waiting = Pick<OrchestrationV2ConversationMessage, "text" | "context"> & {
  readonly runId: RunId;
};

/** The items a message links, as its run's claim on them. Null when it has none. */
const claim = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  threadId: ThreadId,
  runId: RunId,
  message: Pick<OrchestrationV2ConversationMessage, "text" | "context">,
) {
  // Only a record the text links reaches the agent.
  const records = sentTodoContexts(message.text, message.context?.records ?? []);
  if (records.length === 0) return null;
  // A thread only takes on its own project's items, so lists never mix.
  const projectId = yield* threads.projectOf(threadId);
  if (projectId === null) return null;
  const todos = yield* ProjectTodos.ProjectTodos;
  const sent = yield* Effect.forEach(records, ({ todoId }) => todos.find(projectId, todoId));
  const holders = new Set(
    sent.flatMap((todo) =>
      [todo?.status === "doing" ? todo.threadId : undefined, todo?.queuedIn].filter(
        (holder) => holder !== undefined,
      ),
    ),
  );
  holders.delete(threadId);
  // One that another thread has, or has in its queue, stays there while that thread is at work.
  const idle = yield* Effect.filter([...holders], (holder) =>
    Effect.map(threads.atWork(holder), (busy) => !busy),
  );
  return { threadId, projectId, runId, todos: records, idle };
});

/**
 * Removes a run's notes. An item that another message of the thread's queue links as well goes on
 * to wait there, and is never without a note in between.
 */
const unqueue = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  threadId: ThreadId,
  runId: RunId,
) {
  const todos = yield* ProjectTodos.ProjectTodos;
  if (!(yield* todos.hasQueued(runId))) return;
  const gone = (yield* threads.projectOf(threadId)) === null;
  for (const message of gone ? [] : yield* threads.waiting(threadId)) {
    if (message.runId === runId) continue;
    const next = yield* claim(threads, threadId, message.runId, message);
    if (next !== null) yield* todos.queue({ ...next, leaving: runId });
  }
  yield* todos.unqueue(runId);
});

const isQueued = <E>(threads: Threads<E>, threadId: ThreadId, runId: RunId) =>
  Effect.map(threads.waiting(threadId), (waiting) =>
    waiting.some((message) => message.runId === runId),
  );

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
  const holders = new Set((yield* todos.holders).map(({ threadId }) => threadId));
  yield* releaseGone(threads, [...holders]);
  // Read again: what is left belongs to threads that are still there.
  for (const { threadId, queuedRun } of yield* todos.holders) {
    if (queuedRun !== null && !(yield* isQueued(threads, threadId, queuedRun))) {
      yield* unqueue(threads, threadId, queuedRun);
    }
  }
});

/** Follows threads for the to-do items sent to them. */
export const handle = Effect.fnUntraced(
  function* <E>(event: FollowedEvent, threads: Threads<E>) {
    const todos = yield* ProjectTodos.ProjectTodos;
    switch (event.type) {
      case "turn-item.updated": {
        const { payload: item } = event;
        if (!isReceived(item)) return;
        const claimed = yield* claim(threads, item.threadId, item.runId, item);
        // The item may be written again later; when its agent received it does not change.
        const at = item.completedAt ?? event.occurredAt;
        if (claimed !== null) yield* todos.take({ ...claimed, at });
        return;
      }
      case "message.updated": {
        const { runId } = event.payload;
        if (runId === null) return;
        const claimed = yield* claim(threads, event.threadId, runId, event.payload);
        yield* unqueue(threads, event.threadId, runId);
        if (claimed !== null && (yield* isQueued(threads, event.threadId, runId))) {
          yield* todos.queue(claimed);
        }
        return;
      }
      case "run.updated": {
        yield* unqueue(threads, event.threadId, event.payload.id);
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
        if (runs.length === 0) return [];
        const { messages } = yield* engine.getThreadRecords(threadId, ["messages"], {
          messageIds: runs.map((run) => run.userMessageId),
        });
        return runs.flatMap((run) => {
          const message = messages.find(({ id }) => id === run.userMessageId);
          return message === undefined ? [] : [{ ...message, runId: run.id }];
        });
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
