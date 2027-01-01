import type {
  ApplicationProjectEvent,
  ApplicationStoredEvent,
} from "@t3tools/contracts/applicationEvent";
import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { holdsTodos, sentTodoContexts } from "@t3tools/shared/composerContextReferences";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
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
    case "turn-item.updated":
      // A user's message in the conversation is pending until its agent has read it.
      return (
        event.payload.type === "user_message" &&
        event.payload.status === "completed" &&
        // Resume has no text of its own, and may send again a message that never reached the agent.
        (event.payload.text === "" ||
          event.payload.context?.records.some((record) => record.kind === "todo") === true)
      );
    case "run.updated":
      return event.payload.status === "rolled_back";
    case "thread.deleted":
    case "thread.archived":
    case "thread.settled":
    // Moving a thread to another project is one of these.
    case "thread.metadata-updated":
      return true;
    default:
      return false;
  }
};

/** What the follower asks about threads. */
export interface Threads<E> {
  /** Null for a thread that is gone, archived, settled or continued on another machine. */
  readonly projectOf: (threadId: ThreadId) => Effect.Effect<ProjectId | null, E>;
  /** Whether the others have to leave it the items it is doing. */
  readonly keeps: (threadId: ThreadId) => Effect.Effect<boolean, E>;
  /** The message that this run, started by Resume, sends again. */
  readonly resent: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<
    Pick<OrchestrationV2ConversationMessage, "id" | "text" | "context"> | undefined,
    E
  >;
}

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
  // One that another thread is doing stays there while that thread keeps it.
  const idle = yield* Effect.filter([...holders], (holder) =>
    Effect.map(threads.keeps(holder), (keeps) => !keeps),
  );
  // A thread only takes on its own project's items, so lists never mix.
  return { threadId, projectId, todos: records, idle };
});

/** Gives back what a thread was doing if it is gone, or what is not of the project it is in now. */
const settle = Effect.fnUntraced(function* <E>(threads: Threads<E>, threadId: ThreadId) {
  const todos = yield* ProjectTodos.ProjectTodos;
  yield* todos.release(threadId, (yield* threads.projectOf(threadId)) ?? undefined);
});

/**
 * Run at start: a thread may have been deleted, archived or moved while the server was down, or an
 * event may have failed every retry.
 */
export const catchUp = Effect.fnUntraced(function* <E>(threads: Threads<E>) {
  const todos = yield* ProjectTodos.ProjectTodos;
  for (const threadId of yield* todos.holders) yield* settle(threads, threadId);
});

/** Follows threads for the to-do items sent to them. */
export const handle = Effect.fnUntraced(
  function* <E>(event: FollowedEvent, threads: Threads<E>) {
    const todos = yield* ProjectTodos.ProjectTodos;
    switch (event.type) {
      case "turn-item.updated": {
        const { payload: item } = event;
        if (item.type !== "user_message" || item.status !== "completed" || !item.runId) return;
        const projectId = yield* threads.projectOf(item.threadId);
        if (projectId === null) return;
        const message =
          item.text === ""
            ? yield* threads.resent(item.threadId, item.runId)
            : { ...item, id: item.messageId };
        if (message === undefined) return;
        const left = todos.leftOut.get(message.id) ?? [];
        // Only a record the text links reaches the agent.
        const sent = sentTodoContexts(message.text, message.context?.records ?? []).filter(
          ({ todoId }) => !left.includes(todoId),
        );
        if (sent.length === 0) return;
        const claimed = yield* claim(threads, item.threadId, projectId, sent);
        // The item may be written again later; when its agent received it does not change.
        const at = item.completedAt ?? event.occurredAt;
        return yield* todos.take({ ...claimed, runId: item.runId, at });
      }
      case "run.updated":
        if (event.payload.status !== "rolled_back") return;
        return yield* todos.undo(event.payload.id, event.occurredAt);
      case "thread.deleted":
        yield* todos.forget(event.threadId);
        return yield* settle(threads, event.threadId);
      // Its agent can no longer complete what it was doing in the project it left, or anything once
      // the thread continues on another machine and only reads here. One that is settled is over:
      // what it left undone is to do again.
      case "thread.archived":
      case "thread.settled":
      case "thread.metadata-updated":
        return yield* settle(threads, event.threadId);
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

/**
 * How many events before the last one are read again at start: the server may have stopped before
 * it handled them.
 */
const REPLAYED = 500;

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
              thread.settledOverride === "settled" ||
              thread.handoff?.state === "departed"
                ? null
                : thread.projectId,
            ),
          ),
      keeps: (threadId) => engine.getThreadShell(threadId).pipe(Effect.map(holdsTodos)),
      resent: Effect.fnUntraced(function* (threadId, runId) {
        const { runs, ...rest } = yield* engine.getThreadRecords(threadId, [
          "runs",
          "attempts",
          "providerTurns",
        ]);
        const resumed = runs.find((run) => run.id === runId);
        const source = unsentManualContinuationSource(resumed, { runs, ...rest });
        if (source === undefined) return undefined;
        const messages = yield* engine.getMessagesById(threadId, [source.userMessageId]);
        return messages.get(source.userMessageId);
      }),
    };
    // An event read again may have been handled before: what was done since stands, and its thread
    // takes no task another has, which may have been at work then and have stopped by now.
    let replayed = 0;
    const atReplay: typeof threads = { ...threads, keeps: () => Effect.succeed(true) };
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
            handle(event, sequence > replayed ? threads : atReplay).pipe(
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
        handled === undefined
          ? Effect.map(events.latestApplicationSequence, (latest) => {
              replayed = latest;
              return Math.max(0, latest - REPLAYED);
            })
          : Effect.succeed(handled),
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
