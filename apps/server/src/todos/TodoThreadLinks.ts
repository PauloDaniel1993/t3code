import type {
  ApplicationProjectEvent,
  ApplicationStoredEvent,
} from "@t3tools/contracts/applicationEvent";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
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

/** Follows threads for the to-do items sent to them. */
export const handle = Effect.fnUntraced(
  function* <E>(
    event: FollowedEvent,
    projectOf: (threadId: ThreadId) => Effect.Effect<ProjectId | null, E>,
  ) {
    const todos = yield* ProjectTodos.ProjectTodos;
    switch (event.type) {
      case "message.updated": {
        const { id, role, context } = event.payload;
        if (role !== "user" || context === undefined) return;
        const todoIds = context.records.flatMap((record) =>
          record.kind === "todo" && "todoId" in record ? [record.todoId] : [],
        );
        // An edited queued message may have lost a chip it was sent with.
        yield* todos.releaseMessage(id, event.occurredAt, todoIds);
        if (todoIds.length === 0) return;
        // A thread only takes on its own project's items, so lists never mix.
        const projectId = yield* projectOf(event.threadId);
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
          yield* todos.releaseMessage(event.payload.userMessageId, event.occurredAt);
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
    const projectOf = (threadId: ThreadId) =>
      engine.getThreadShell(threadId).pipe(Effect.map((thread) => thread?.projectId ?? null));
    // A failed stream comes back after the last event handled, so no change is skipped.
    let handled: number | undefined;
    yield* forkParked(
      Effect.suspend(() =>
        handled === undefined ? events.latestApplicationSequence : Effect.succeed(handled),
      ).pipe(
        Effect.flatMap((afterSequence) => {
          handled = afterSequence;
          return events
            .streamProjectedApplicationEvents({
              afterSequence,
              // Filtered before the live buffer, so streaming replies are never queued.
              filter: (stored) => follows(unwrap(stored)),
              project: (stored) => ({ sequence: stored.sequence, event: unwrap(stored) }),
            })
            .pipe(
              Stream.runForEach(({ sequence, event }) =>
                handle(event, projectOf).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      handled = sequence;
                    }),
                  ),
                ),
              ),
            );
        }),
        Effect.tapCause((cause) => Effect.logWarning("to-do thread stream failed", { cause })),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- background follower: tasks stop moving if it stays down; the capped backoff runs until the server stops
        Effect.retry(backoff),
      ),
    );
  }),
);
