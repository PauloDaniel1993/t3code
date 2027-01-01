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

type RunUpdate = Extract<FollowedEvent, { readonly type: "run.updated" }>;
/** Not a steer that restarts a turn: its messages had their items from the turn's start. */
const begins = ({ payload: { status, startedAt } }: RunUpdate) =>
  startedAt === null && (status === "preparing" || status === "starting");
/** A queue that a stop held goes on, by itself or because the user sent the message. */
const sentOn = ({ payload: { status, queueHeld } }: RunUpdate) =>
  status === "queued" && queueHeld === false;
/** No agent read the message of such a run. */
const neverStarted = ({ payload: { status, startedAt } }: RunUpdate) =>
  startedAt === null && ENDED.has(status);

/**
 * The few events that move a to-do. This runs for every event, streaming replies included, so it
 * only reads fields.
 */
const follows = (event: FollowedEvent): boolean => {
  switch (event.type) {
    case "message.updated":
      return event.payload.role === "user" && event.payload.context !== undefined;
    case "run.updated":
      // A message steered into a running turn has its own run cancelled, and is published again
      // right after, which links it back. One that has started matters only when it is rewound.
      return (
        event.payload.status === "rolled_back" ||
        begins(event) ||
        sentOn(event) ||
        neverStarted(event)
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
  /** A thread only keeps an item from the others while it is at work. */
  readonly atWork: (threadId: ThreadId) => Effect.Effect<boolean, E>;
  /**
   * The thread's messages that are running or will run by themselves, with the items each carries.
   * One held back by a stop is not among them: it goes only if the user sends it.
   */
  readonly carrying: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProjectTodos.TodoCarrier>, E>;
  /** Whether a run waits for the user to send it on, after a stop. */
  readonly heldBack: (threadId: ThreadId, runId: RunId) => Effect.Effect<boolean, E>;
  /** The project's threads that may be working or have a message waiting. */
  readonly liveIn: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<ThreadId>, E>;
  /** A run's user messages, the one that started it and those steered into it, with their items. */
  readonly runMessages: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<ReadonlyArray<ProjectTodos.TodoCarrier>, E>;
  /** Those of the thread's messages that were not withdrawn or rewound, with their items. */
  readonly standing: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlyArray<ProjectTodos.TodoCarrier>, E>;
}

/** The items a message carries: only a record its text links reaches the agent. */
const todoIdsOf = (message: {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
}): TodoId[] =>
  sentTodoContexts(message.text, message.context?.records ?? []).map((record) => record.todoId);

/** The messages of the project's other live threads, as each model of one send is. */
const carryingElsewhere = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  threadId: ThreadId,
  held: ReadonlyArray<ProjectTodos.HeldTodo>,
) {
  const carriers: ProjectTodos.TodoCarrier[] = [];
  for (const projectId of new Set(held.map((item) => item.projectId))) {
    for (const other of yield* threads.liveIn(projectId)) {
      if (other !== threadId) carriers.push(...(yield* threads.carrying(other)));
    }
  }
  return carriers;
});

/**
 * Gives `held` items to another message that is running or waiting and carries them, of the same
 * thread first, then to one of the `others`, or else back to To do. The carriers are read before
 * anything is written, so a retry starts over.
 */
const giveBack = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  threadId: ThreadId,
  held: ReadonlyArray<ProjectTodos.HeldTodo>,
  at: DateTime.Utc,
  others: ReadonlyArray<ProjectTodos.TodoCarrier> = [],
) {
  if (held.length === 0) return;
  const todos = yield* ProjectTodos.ProjectTodos;
  const own = (yield* threads.carrying(threadId)).filter((carrier) =>
    held.every((item) => item.messageId !== carrier.messageId),
  );
  const left = held.filter(({ id }) => !own.some((carrier) => carrier.todoIds.includes(id)));
  const heirs = [...own, ...(yield* carryingElsewhere(threads, threadId, left)), ...others];
  yield* todos.release({ held, heirs, at });
});

/** Gives back a message's items, without those it `stillCarries`. */
const releaseMessage = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  threadId: ThreadId,
  messageId: MessageId,
  at: DateTime.Utc,
  stillCarries?: ReadonlyArray<TodoId>,
) {
  const todos = yield* ProjectTodos.ProjectTodos;
  const held = yield* todos.heldByMessage(messageId, stillCarries);
  yield* giveBack(threads, threadId, held, at);
});

/** Gives back what a thread is doing, or only what is not of the project it `stays` in. */
const releaseThread = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  threadId: ThreadId,
  stays?: ProjectId,
) {
  const todos = yield* ProjectTodos.ProjectTodos;
  const held = yield* todos.heldByThread(threadId, stays);
  if (held.length === 0) return;
  const heirs = yield* carryingElsewhere(threads, threadId, held);
  yield* todos.release({ held, heirs, at: yield* DateTime.now });
});

/**
 * Links a message's items to it, also those left open by a thread that has stopped working. Until
 * then they stay there: the user may go on in that thread.
 */
const link = Effect.fnUntraced(function* <E>(
  threads: Threads<E>,
  message: Parameters<ProjectTodos.ProjectTodos["Service"]["linkFromMessage"]>[0],
) {
  const todos = yield* ProjectTodos.ProjectTodos;
  const carried = yield* Effect.forEach(message.todoIds, (id) => todos.find(message.projectId, id));
  const holders = new Set(
    carried.flatMap((todo) => (todo?.status === "doing" ? (todo.threadId ?? []) : [])),
  );
  holders.delete(message.threadId);
  const idle = yield* Effect.filter([...holders], (holder) =>
    Effect.map(threads.atWork(holder), (busy) => !busy),
  );
  yield* todos.linkFromMessage({ ...message, idle });
});

/**
 * Gives back what a gone thread was doing. Run at start: a thread may have been deleted,
 * archived or moved while the server was down, or its event may have failed every retry.
 */
export const releaseGone = Effect.fnUntraced(function* <E>(threads: Threads<E>) {
  const todos = yield* ProjectTodos.ProjectTodos;
  yield* Effect.forEach(
    yield* todos.heldThreads,
    (threadId) =>
      threads
        .projectOf(threadId)
        .pipe(
          Effect.flatMap((projectId) => releaseThread(threads, threadId, projectId ?? undefined)),
        ),
    { discard: true },
  );
});

/** Follows threads for the to-do items sent to them. */
export const handle = Effect.fnUntraced(
  function* <E>(event: FollowedEvent, threads: Threads<E>) {
    const todos = yield* ProjectTodos.ProjectTodos;
    switch (event.type) {
      case "message.updated": {
        const { id, role, context, runId, createdAt, updatedAt } = event.payload;
        if (role !== "user" || context === undefined) return;
        const todoIds = todoIdsOf(event.payload);
        // An edited queued message may have lost a chip it was sent with.
        yield* releaseMessage(threads, event.threadId, id, event.occurredAt, todoIds);
        // Not for a new message, which every send is: this reads the whole table.
        if (!DateTime.Equivalence(createdAt, updatedAt)) yield* todos.keepCarried(id, todoIds);
        if (todoIds.length === 0) return;
        // A thread only takes on its own project's items, so lists never mix.
        const projectId = yield* threads.projectOf(event.threadId);
        if (projectId === null) return;
        yield* link(threads, {
          threadId: event.threadId,
          projectId,
          messageId: id,
          todoIds,
          at: event.occurredAt,
          // No agent gets a message held back by a stop until the user sends it on.
          waits: runId !== null && (yield* threads.heldBack(event.threadId, runId)),
        });
        return;
      }
      case "run.updated": {
        if (!follows(event)) return;
        const { id, userMessageId } = event.payload;
        if (begins(event) || sentOn(event)) {
          // A queued message that starts and a failed setup tried again are not published again,
          // but their items may have been given back or moved meanwhile: the messages take them.
          const carried = yield* threads.runMessages(event.threadId, id);
          if (carried.every(({ todoIds }) => todoIds.length === 0)) return;
          const projectId = yield* threads.projectOf(event.threadId);
          if (projectId === null) return;
          for (const { messageId, todoIds } of carried) {
            yield* link(threads, {
              threadId: event.threadId,
              projectId,
              messageId,
              todoIds,
              at: event.occurredAt,
              starts: true,
            });
          }
          return;
        }
        if (neverStarted(event)) {
          return yield* releaseMessage(threads, event.threadId, userMessageId, event.occurredAt);
        }
        // A rewind takes back what the turn's agent completed. Then the thread keeps only what one
        // of its messages that still stands carries. The rest was sent in this turn, was cancelled
        // or edited away since, or was done for another thread, which may still be waiting.
        yield* todos.reopenCompletedBy(id, event.occurredAt);
        const held = yield* todos.heldByThread(event.threadId);
        const keepers = yield* todos.keepers(event.threadId);
        const standing = (yield* threads.standing(event.threadId, [
          ...new Set(keepers.map(({ messageId }) => messageId)),
        ])).map((sent) => ({
          ...sent,
          todoIds: sent.todoIds.filter((id) =>
            keepers.some((keeper) => keeper.id === id && keeper.messageId === sent.messageId),
          ),
        }));
        const gone = held.filter(
          (item) =>
            !standing.some(
              (sent) => sent.messageId === item.messageId && sent.todoIds.includes(item.id),
            ),
        );
        yield* giveBack(threads, event.threadId, gone, event.occurredAt, standing);
        // The thread may have moved to another project since it completed what is its again.
        // Asked on every rewind, so a retry after a failed read still asks it.
        const projectId = yield* threads.projectOf(event.threadId);
        return yield* releaseThread(threads, event.threadId, projectId ?? undefined);
      }
      case "thread.deleted":
      case "thread.archived":
        return yield* releaseThread(threads, event.threadId);
      case "thread.metadata-updated":
        // Its agent can no longer complete what it was doing in the project it left, or anything
        // once the thread continues on another machine and only reads here.
        return yield* releaseThread(
          threads,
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
      carrying: Effect.fn("TodoThreadLinks.carrying")(function* (threadId: ThreadId) {
        const { runs } = yield* engine.getThreadRecords(threadId, ["runs"], {
          runStatuses: ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
        });
        // A started run comes first: its messages were read by the agent, a waiting one may yet go.
        const live = runs
          .filter((run) => run.queueHeld !== true)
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
          .map((message) => ({ threadId, messageId: message.id, todoIds: todoIdsOf(message) }));
      }),
      heldBack: (threadId, runId) =>
        engine
          .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
          .pipe(
            Effect.map(({ runs }) =>
              runs.some((run) => run.status === "queued" && run.queueHeld === true),
            ),
          ),
      liveIn: (projectId) =>
        engine
          .listActiveThreads(projectId, true)
          .pipe(Effect.map((live) => live.map((thread) => thread.id))),
      standing: Effect.fn("TodoThreadLinks.standing")(function* (threadId, messageIds) {
        if (messageIds.length === 0) return [];
        const { messages } = yield* engine.getThreadRecords(threadId, ["messages"], { messageIds });
        const { runs } = yield* engine.getThreadRecords(threadId, ["runs"], {
          runIds: messages.flatMap((message) => (message.runId === null ? [] : [message.runId])),
        });
        const gone = new Set(
          runs
            .filter(
              ({ status, startedAt }) =>
                status === "rolled_back" || (startedAt === null && ENDED.has(status)),
            )
            .map((run) => run.id),
        );
        return messages
          .filter((message) => message.runId === null || !gone.has(message.runId))
          .map((message) => ({ threadId, messageId: message.id, todoIds: todoIdsOf(message) }));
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
                threadId,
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
