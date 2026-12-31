import type {
  ApplicationProjectEvent,
  ApplicationStoredEvent,
} from "@t3tools/contracts/applicationEvent";
import type { MessageId, ProjectId, ThreadId, TodoId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";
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

/**
 * The few events that move a to-do. This runs for every event, streaming replies included, so it
 * only reads fields.
 */
const follows = (event: FollowedEvent): boolean => {
  switch (event.type) {
    case "message.updated":
      return event.payload.role === "user" && event.payload.context !== undefined;
    case "run.updated":
      // A queued message that was discarded. One that is steered into a running turn instead is
      // cancelled the same way, and its message is published again right after, which links it back.
      return event.payload.status === "cancelled" && event.payload.startedAt === null;
    case "thread.deleted":
    case "thread.archived":
    // Moving a thread to another project is one of these.
    case "thread.metadata-updated":
    case "project.deleted":
      return true;
    default:
      return false;
  }
};

/** What the follower asks about threads. */
export interface Threads<E> {
  /** Null for a thread that is gone or archived. */
  readonly projectOf: (threadId: ThreadId) => Effect.Effect<ProjectId | null, E>;
  /** The thread's messages still waiting to run, first to run first, with the items each carries. */
  readonly waiting: (
    threadId: ThreadId,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly messageId: MessageId; readonly todoIds: ReadonlyArray<TodoId> }>,
    E
  >;
}

const todoIdsOf = (context: OrchestrationMessageContext | undefined): TodoId[] =>
  context?.records.flatMap((record) =>
    record.kind === "todo" && "todoId" in record ? [record.todoId] : [],
  ) ?? [];

/**
 * Returns a message's items to To do, unless another message waiting in the same thread carries
 * one: that message takes it over, so the item stays in Doing until its last carrier is gone.
 */
const release = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  threadId: ThreadId,
  messageId: MessageId,
  at: DateTime.Utc,
  stillCarried?: ReadonlyArray<TodoId>,
) {
  const todos = yield* ProjectTodos.ProjectTodos;
  const released = yield* todos.releaseMessage(messageId, at, stillCarried);
  const [first] = released;
  if (first === undefined) return;
  const ids = new Set(released.map((todo) => todo.id));
  for (const next of yield* threads.waiting(threadId)) {
    if (next.messageId === messageId) continue;
    yield* todos.linkFromMessage({
      threadId,
      projectId: first.projectId,
      messageId: next.messageId,
      todoIds: next.todoIds.filter((id) => ids.has(id)),
      at,
    });
  }
});

/**
 * Returns to To do what a gone thread was doing. Run at start: a thread may have been deleted,
 * archived or moved while the server was down, or its event may have failed every retry.
 */
export const releaseGone = Effect.fnUntraced(function* <E>(threads: Threads<E>) {
  const todos = yield* ProjectTodos.ProjectTodos;
  yield* Effect.forEach(
    yield* todos.heldThreads,
    (threadId) =>
      threads
        .projectOf(threadId)
        .pipe(Effect.flatMap((projectId) => todos.releaseThread(threadId, projectId ?? undefined))),
    { discard: true },
  );
});

/** Follows threads for the to-do items sent to them. */
export const handle = Effect.fnUntraced(
  function* <E>(event: FollowedEvent, threads: Threads<E>) {
    const todos = yield* ProjectTodos.ProjectTodos;
    switch (event.type) {
      case "message.updated": {
        const { id, role, context } = event.payload;
        if (role !== "user" || context === undefined) return;
        const todoIds = todoIdsOf(context);
        // An edited queued message may have lost a chip it was sent with.
        yield* release(threads, event.threadId, id, event.occurredAt, todoIds);
        if (todoIds.length === 0) return;
        // A thread only takes on its own project's items, so lists never mix.
        const projectId = yield* threads.projectOf(event.threadId);
        if (projectId === null) return;
        yield* todos.linkFromMessage({
          threadId: event.threadId,
          projectId,
          messageId: id,
          todoIds,
          at: event.occurredAt,
        });
        return;
      }
      case "run.updated":
        if (follows(event)) {
          yield* release(threads, event.threadId, event.payload.userMessageId, event.occurredAt);
        }
        return;
      case "thread.deleted":
      case "thread.archived":
        return yield* todos.releaseThread(event.threadId);
      case "thread.metadata-updated":
        // Its agent can no longer complete what it was doing in the project it left.
        return yield* todos.releaseThread(event.threadId, event.payload.projectId);
      case "project.deleted":
        return yield* todos.deleteProject(event.payload.projectId);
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
              thread === null || thread.archivedAt !== null || thread.deletedAt !== null
                ? null
                : thread.projectId,
            ),
          ),
      waiting: Effect.fn("TodoThreadLinks.waiting")(function* (threadId: ThreadId) {
        const { runs } = yield* engine.getThreadRecords(threadId, ["runs"]);
        const queued = runs
          .filter((run) => run.status === "queued")
          .sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
        const messages = yield* engine.getMessagesById(
          threadId,
          queued.map((run) => run.userMessageId),
        );
        return queued.map((run) => ({
          messageId: run.userMessageId,
          todoIds: todoIdsOf(messages.get(run.userMessageId)?.context),
        }));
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
          return releaseGone(threads).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("releasing the to-dos of gone threads failed", { cause }),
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
