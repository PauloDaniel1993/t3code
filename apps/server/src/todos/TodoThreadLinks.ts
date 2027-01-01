import type {
  ApplicationProjectEvent,
  ApplicationStoredEvent,
} from "@t3tools/contracts/applicationEvent";
import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { sentTodoContexts } from "@t3tools/shared/composerContextReferences";
import { threadIsAtWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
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

const ENDED: ReadonlySet<string> = new Set(["completed", "cancelled", "failed", "interrupted"]);

type RunState = Pick<OrchestrationV2Run, "status" | "startedAt">;
/** Not a steer that restarts a turn: its messages had their items from the turn's start. */
const begins = ({ status, startedAt }: RunState) =>
  startedAt === null && (status === "preparing" || status === "starting");
/** Its messages are taken back from its agent, or no agent ever read them. */
const undone = ({ status, startedAt }: RunState) =>
  status === "rolled_back" || (startedAt === null && ENDED.has(status));

/**
 * The few events that move a to-do. This runs for every event, streaming replies included, so it
 * only reads fields.
 */
const follows = (event: FollowedEvent): boolean => {
  switch (event.type) {
    case "message.updated":
      return (
        event.payload.role === "user" &&
        event.payload.context?.records.some((record) => record.kind === "todo") === true
      );
    case "run.updated":
      return begins(event.payload) || undone(event.payload);
    case "thread.deleted":
    case "thread.archived":
    // Moving a thread to another project is one of these.
    case "thread.metadata-updated":
      return true;
    default:
      return false;
  }
};

type SentMessage = Pick<OrchestrationV2ConversationMessage, "text" | "context" | "updatedAt">;

/** What the follower asks about threads. */
export interface Threads<E> {
  /** Null for a thread that is gone, archived or continued on another machine. */
  readonly projectOf: (threadId: ThreadId) => Effect.Effect<ProjectId | null, E>;
  /** A thread only keeps an item from the others while it is at work. */
  readonly atWork: (threadId: ThreadId) => Effect.Effect<boolean, E>;
  readonly run: (threadId: ThreadId, runId: RunId) => Effect.Effect<RunState | undefined, E>;
  /** A run's user messages: the one that started it and those steered into it. */
  readonly sentTo: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<ReadonlyArray<SentMessage>, E>;
}

/**
 * Gives a run the items of a message its agent receives. One that another thread has stays there
 * while that thread is at work.
 */
const deliver = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  to: { readonly threadId: ThreadId; readonly runId: RunId; readonly at: DateTime.Utc },
  message: SentMessage,
) {
  // Only a record the text links reaches the agent.
  const todoIds = sentTodoContexts(message.text, message.context?.records ?? []).map(
    (record) => record.todoId,
  );
  if (todoIds.length === 0) return;
  // A thread only takes on its own project's items, so lists never mix.
  const projectId = yield* threads.projectOf(to.threadId);
  if (projectId === null) return;
  const todos = yield* ProjectTodos.ProjectTodos;
  const sent = yield* Effect.forEach(todoIds, (id) => todos.find(projectId, id));
  const holders = new Set(
    sent.flatMap((todo) => (todo?.status === "doing" ? (todo.threadId ?? []) : [])),
  );
  holders.delete(to.threadId);
  const idle = yield* Effect.filter([...holders], (holder) =>
    Effect.map(threads.atWork(holder), (busy) => !busy),
  );
  yield* todos.take({ ...to, projectId, todoIds, writtenAt: message.updatedAt, idle });
});

/**
 * Gives back what gone threads were doing. Run at start: a thread may have been deleted, archived
 * or moved while the server was down, or its event may have failed every retry.
 */
export const releaseGone = Effect.fnUntraced(function* <E>(threads: Threads<E>) {
  const todos = yield* ProjectTodos.ProjectTodos;
  for (const threadId of yield* todos.heldThreads) {
    yield* todos.release(threadId, (yield* threads.projectOf(threadId)) ?? undefined);
  }
});

/** Follows threads for the to-do items sent to them. */
export const handle = Effect.fnUntraced(
  function* <E>(event: FollowedEvent, threads: Threads<E>) {
    const todos = yield* ProjectTodos.ProjectTodos;
    switch (event.type) {
      case "message.updated": {
        const { threadId, occurredAt: at } = event;
        const { runId } = event.payload;
        if (!follows(event) || runId === null) return;
        // One that waits in the queue, or is held there by a stop, is delivered when its run begins.
        const run = yield* threads.run(threadId, runId);
        if (run === undefined || run.status === "queued" || undone(run)) return;
        return yield* deliver(threads, { threadId, runId, at }, event.payload);
      }
      case "run.updated": {
        const { threadId, occurredAt: at } = event;
        const { id: runId } = event.payload;
        if (begins(event.payload)) {
          for (const message of yield* threads.sentTo(threadId, runId)) {
            yield* deliver(threads, { threadId, runId, at }, message);
          }
        } else if (undone(event.payload)) {
          yield* todos.undo(runId, at);
          // An item may be back with a thread that was archived or moved since.
          yield* releaseGone(threads);
        }
        return;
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
      run: (threadId, runId) =>
        engine
          .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
          .pipe(Effect.map(({ runs }) => runs[0])),
      sentTo: (threadId, runId) =>
        engine
          .getThreadRecords(threadId, ["messages"], {
            messageRunIds: [runId],
            messageRoles: ["user"],
          })
          .pipe(Effect.map(({ messages }) => messages)),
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
