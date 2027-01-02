import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { TodoRequest } from "@t3tools/contracts/todo";
import { sentTodoContexts } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProjectTodos from "./ProjectTodos.ts";

const unwrap = (stored: ApplicationStoredEvent) => ("event" in stored ? stored.event : stored);

const sentWith = ({
  text,
  context,
}: Pick<OrchestrationV2ConversationMessage, "text" | "context">) =>
  sentTodoContexts(text, context?.records ?? []).map(({ todoId: id, completedAt }) => ({
    id,
    ...(completedAt === undefined ? {} : { completedAt }),
  }));

/** Tells the lists what happens to the threads of this machine that have their tasks. */
const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const todos = yield* ProjectTodos.ProjectTodos;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  /** What was last told of each message with tasks, as it is written again for other reasons. */
  const told = new Map<MessageId, string>();

  /** This runs for every event, streaming replies included, so it only reads fields. */
  const follows = (event: ReturnType<typeof unwrap>): event is OrchestrationV2DomainEvent => {
    switch (event.type) {
      case "message.updated":
        return (
          event.payload.role === "user" &&
          (told.has(event.payload.id) ||
            event.payload.context?.records.some((record) => record.kind === "todo") === true)
        );
      case "run.updated":
        return event.payload.status === "rolled_back" || event.payload.status === "cancelled";
      case "thread.deleted":
      case "thread.archived":
      case "thread.unarchived":
      case "thread.settled":
      case "thread.unsettled":
      // These two reopen a settled thread.
      case "thread.pinned":
      case "thread.guest-share-updated":
        return true;
      default:
        return false;
    }
  };

  const requestsOf = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    const { threadId } = event;
    const at = DateTime.formatIso(event.occurredAt);
    const thread = { environmentId, threadId };
    if (event.type === "message.updated") {
      const sent = sentWith(event.payload);
      const key = sent.map(({ id, completedAt }) => `${id} ${completedAt}`).join();
      if ((told.get(event.payload.id) ?? "") === key) return [];
      const title = (yield* engine.getThreadShell(threadId))?.title;
      told.set(event.payload.id, key);
      return [
        {
          type: "message" as const,
          thread: { ...thread, title },
          messageId: event.payload.id,
          todos: sent,
          at,
        },
      ];
    }
    if (event.type === "run.updated") {
      const { messages } = yield* engine.getThreadRecords(threadId, ["messages"]);
      return messages
        .filter(
          ({ runId, ...message }) => runId === event.payload.id && sentWith(message).length > 0,
        )
        .map(({ id }) => ({ type: "message" as const, thread, messageId: id, todos: [], at }));
    }
    if (!("settledOverride" in event.payload)) return [];
    const { deletedAt, archivedAt, settledOverride, handoff } = event.payload;
    const over =
      archivedAt !== null || settledOverride === "settled" || handoff?.state === "departed";
    const state = deletedAt !== null ? "gone" : over ? "over" : "open";
    return [{ type: "thread" as const, threadId, state, at } as const];
  });

  const handle = (event: OrchestrationV2DomainEvent) =>
    requestsOf(event).pipe(
      Effect.flatMap(
        Effect.forEach((request: TodoRequest) =>
          todos.run(request, { keep: true, within: 0 }).pipe(
            Effect.catchIf(
              ({ reason }) => reason === "kept",
              () => Effect.void,
            ),
            // A busy database gets a few more tries; after that the follower moves on, so one
            // event that cannot be handled never stops the ones behind it.
            Effect.retry({ times: 3, schedule: Schedule.exponential("1 second") }),
          ),
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("following a to-do's thread failed", { type: event.type, cause }),
      ),
    );
  return { follows, handle };
});

const backoff = Schedule.exponential("5 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const { follows, handle } = yield* make;
    // A failed stream comes back after the last event handled, so no change is skipped.
    let handled: number | undefined;
    yield* forkParked(
      Effect.suspend(() =>
        handled === undefined ? events.latestApplicationSequence : Effect.succeed(handled),
      ).pipe(
        Effect.flatMap((afterSequence) =>
          events
            .streamProjectedApplicationEvents({
              afterSequence,
              // Filtered before the live buffer, so streaming replies are never queued.
              filter: (stored) => follows(unwrap(stored)),
              project: (stored) => ({ sequence: stored.sequence, event: unwrap(stored) }),
            })
            .pipe(
              Stream.runForEach(({ sequence, event }) =>
                (follows(event) ? handle(event) : Effect.void).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      handled = sequence;
                    }),
                  ),
                ),
              ),
            ),
        ),
        Effect.tapCause((cause) => Effect.logWarning("to-do thread stream failed", { cause })),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- background follower: tasks stop moving if it stays down; the capped backoff runs until the server stops
        Effect.retry(backoff),
      ),
    );
  }),
);
