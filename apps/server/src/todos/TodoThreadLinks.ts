import type {
  ApplicationProjectEvent,
  ApplicationStoredEvent,
} from "@t3tools/contracts/applicationEvent";
import type { MessageId, ProjectId, RunId, ThreadId, TodoId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { sentTodoContexts } from "@t3tools/shared/composerContextReferences";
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

/** How a run that never started can end. */
const NEVER_READ: ReadonlySet<string> = new Set(["cancelled", "failed", "interrupted"]);

/**
 * The few events that move a to-do. This runs for every event, streaming replies included, so it
 * only reads fields.
 */
const follows = (event: FollowedEvent): boolean => {
  switch (event.type) {
    case "message.updated":
      return event.payload.role === "user" && event.payload.context !== undefined;
    case "run.updated":
      // A message no agent read: discarded while it waited, stopped before its provider started,
      // or its provider failed to start. One steered into a running turn instead is cancelled the
      // same way, and its message is published again right after, which links it back. A rewound
      // turn gives its items back too. A run that is preparing may be a failed setup tried again.
      return (
        (NEVER_READ.has(event.payload.status) && event.payload.startedAt === null) ||
        event.payload.status === "rolled_back" ||
        event.payload.status === "preparing"
      );
    case "thread.deleted":
    case "thread.archived":
    // Moving a thread to another project is one of these.
    case "thread.metadata-updated":
      return true;
    default:
      return false;
  }
};

/** What the follower asks about threads. */
export interface Threads<E> {
  /** Null for a thread that is gone, archived or continued on another machine. */
  readonly projectOf: (threadId: ThreadId) => Effect.Effect<ProjectId | null, E>;
  /** The thread's messages that are running or still waiting to run, with the items each carries. */
  readonly carrying: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProjectTodos.TodoCarrier>, E>;
  /** A run's user messages, the one that started it and those steered into it, with their items. */
  readonly runMessages: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<ReadonlyArray<ProjectTodos.TodoCarrier>, E>;
}

/**
 * The items a message takes on. Only a record its text links reaches the agent, and a copy was
 * sent beside the thread that has the item.
 */
const todoIdsOf = (message: {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
}): TodoId[] =>
  sentTodoContexts(message.text, message.context?.records ?? []).flatMap((record) =>
    record.copy ? [] : [record.todoId],
  );

/**
 * Returns a message's items to To do, unless another message of the thread that is running or
 * waiting carries one: that message takes it over, so the item stays in Doing until its last
 * carrier is gone. The carriers are read before anything is written, so a retry starts over.
 * `undone` is a rewound turn, whose items an agent finished go back as well.
 */
const release = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  threadId: ThreadId,
  messageId: MessageId,
  at: DateTime.Utc,
  { stillCarries, undone = false }: { stillCarries?: ReadonlyArray<TodoId>; undone?: boolean } = {},
) {
  const todos = yield* ProjectTodos.ProjectTodos;
  const held = yield* todos.heldByMessage(messageId, stillCarries, undone);
  if (held.length === 0) return;
  const carriers = yield* threads.carrying(threadId);
  const heirs = carriers.filter((carrier) => carrier.messageId !== messageId);
  yield* todos.releaseMessage({ messageId, held, heirs, at, undone });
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
        const todoIds = todoIdsOf(event.payload);
        // An edited queued message may have lost a chip it was sent with.
        yield* release(threads, event.threadId, id, event.occurredAt, { stillCarries: todoIds });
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
      case "run.updated": {
        if (!follows(event)) return;
        const { id, status, userMessageId } = event.payload;
        if (status === "preparing") {
          // Retrying a failed setup reuses its run without publishing its messages again, and
          // the failure gave their items back. A message that still waits takes its items again.
          const carried = yield* threads.runMessages(event.threadId, id);
          if (carried.every(({ todoIds }) => todoIds.length === 0)) return;
          const projectId = yield* threads.projectOf(event.threadId);
          if (projectId === null) return;
          for (const { messageId, todoIds } of carried) {
            yield* todos.linkFromMessage({
              threadId: event.threadId,
              projectId,
              messageId,
              todoIds,
              at: event.occurredAt,
            });
          }
          return;
        }
        // A rewind undoes the whole turn: what its agent completed, whichever message holds
        // that, and the messages steered into it.
        const undone = status === "rolled_back";
        if (undone) yield* todos.reopenCompletedBy(id, event.occurredAt);
        const steered = undone ? yield* threads.runMessages(event.threadId, id) : [];
        for (const messageId of new Set([
          userMessageId,
          ...steered.map((sent) => sent.messageId),
        ])) {
          yield* release(threads, event.threadId, messageId, event.occurredAt, { undone });
        }
        // The thread may have moved to another project since it completed what is its again.
        // Asked on every rewind, so a retry after a failed read still asks it.
        if (undone) {
          const projectId = yield* threads.projectOf(event.threadId);
          yield* todos.releaseThread(event.threadId, projectId ?? undefined);
        }
        return;
      }
      case "thread.deleted":
      case "thread.archived":
        return yield* todos.releaseThread(event.threadId);
      case "thread.metadata-updated":
        // Its agent can no longer complete what it was doing in the project it left, or anything
        // once the thread continues on another machine and only reads here.
        return yield* todos.releaseThread(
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
      carrying: Effect.fn("TodoThreadLinks.carrying")(function* (threadId: ThreadId) {
        const { runs } = yield* engine.getThreadRecords(threadId, ["runs"], {
          runStatuses: ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
        });
        // A started run comes first: its messages were read by the agent, a waiting one may yet go.
        const live = runs
          .toSorted((a, b) => (a.queuePosition ?? -1) - (b.queuePosition ?? -1))
          .map((run) => run.id);
        // By run, not by the run's first message: one steered into a running turn counts too.
        const { messages } = yield* engine.getThreadRecords(threadId, ["messages"], {
          messageRunIds: live,
          messageRoles: ["user"],
        });
        const order = (runId: RunId | null) => (runId === null ? -1 : live.indexOf(runId));
        return messages
          .toSorted((a, b) => order(a.runId) - order(b.runId))
          .map((message) => ({ messageId: message.id, todoIds: todoIdsOf(message) }));
      }),
      runMessages: (threadId, runId) =>
        engine
          .getThreadRecords(threadId, ["messages"], {
            messageRunIds: [runId],
            messageRoles: ["user"],
          })
          .pipe(
            Effect.map(({ messages }) =>
              messages.map((message) => ({
                messageId: message.id,
                todoIds: todoIdsOf(message),
              })),
            ),
          ),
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
