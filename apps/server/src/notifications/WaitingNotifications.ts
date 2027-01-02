import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { subagentUserWait } from "@t3tools/shared/agentAwareness";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import { forkParked } from "../serverActivation.ts";
import * as PhoneNotifications from "./PhoneNotifications.ts";

/** Long enough to answer a question you are already looking at. */
const ALERT_DELAY = "10 seconds";
/** How often an open thread is checked for a user who has walked away from it. */
const AWAY_CHECK_INTERVAL = "30 seconds";

interface UserWait {
  readonly requestId: string;
  readonly kind: "input" | "approval";
}

function threadUserWait(thread: AgentAwarenessThread): UserWait | null {
  if (thread.archivedAt !== null) return null;
  const nested = subagentUserWait(thread);
  if (nested !== null) {
    return { requestId: nested.id, kind: nested.waitsForInput ? "input" : "approval" };
  }
  if (!isListedThreadLineage(thread.lineage)) return null;
  const request = thread.pendingRuntimeRequest;
  if (request !== null && request.kind !== "auth_refresh") {
    const input = request.kind === "user_input";
    // The agent that delegated this task from another machine answers its ordinary questions.
    if (input && request.userOnly !== true && thread.delegatedFrom != null) return null;
    return { requestId: request.id, kind: input ? "input" : "approval" };
  }
  const marked = (thread.pendingBackgroundTasks ?? [])
    .filter((task) => task.needsUserAction === true)
    .map((task) => `${task.taskId}@${task.needsUserActionAt ?? ""}`)
    .sort();
  return marked.length === 0
    ? null
    : { requestId: `background:${marked.join(",")}`, kind: "input" };
}

function mayStartWait(event: OrchestrationV2DomainEvent): boolean {
  switch (event.type) {
    case "runtime-request.updated":
      return event.payload.status === "pending";
    case "turn-item.updated":
      return event.payload.type === "secret_request" || event.payload.type === "link_request";
    case "provider-thread.updated":
      return (event.payload.pendingBackgroundTasks ?? []).some(
        (task) => task.needsUserAction === true,
      );
    default:
      return false;
  }
}

export class WaitingNotifications extends Context.Service<
  WaitingNotifications,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/notifications/WaitingNotifications") {}

/** Turns thread events into at most one alert per wait. */
export const makeWaitingAlerts = <E>(deps: {
  readonly readThread: (threadId: ThreadId) => Effect.Effect<AgentAwarenessThread | null, E>;
  readonly isViewed: (threadId: ThreadId) => boolean;
  /** Whether someone recently used a visible client, as an open thread may be left unattended. */
  readonly isUserPresent: Effect.Effect<boolean>;
  readonly notify: PhoneNotifications.PhoneNotifications["Service"]["notifyWaiting"];
}) => {
  // The latest wait seen per thread, so each one alerts once.
  const seen = new Map<ThreadId, string>();

  /** Subagents and side chats are not listed, so a tap opens the thread above them. */
  const listedThread = Effect.fnUntraced(function* (thread: AgentAwarenessThread) {
    const visited = new Set<ThreadId>();
    let current: AgentAwarenessThread | null = thread;
    while (
      current !== null &&
      (current.lineage.relationshipToParent === "subagent" || current.lineage.sideChat === true)
    ) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || visited.has(parentId)) return null;
      visited.add(parentId);
      current = yield* deps.readThread(parentId);
    }
    return current;
  });

  const alertIfStillWaiting = Effect.fn("WaitingNotifications.alertIfStillWaiting")(function* (
    threadId: ThreadId,
    requestId: string,
  ) {
    while (true) {
      const thread = yield* deps.readThread(threadId);
      const wait = thread === null ? null : threadUserWait(thread);
      if (thread === null || wait === null || wait.requestId !== requestId) return;
      const listed = yield* listedThread(thread);
      if (listed === null) return;
      const viewed = deps.isViewed(threadId) || deps.isViewed(listed.id);
      if (!viewed || !(yield* deps.isUserPresent)) {
        yield* deps.notify({
          threadId: listed.id,
          threadTitle: listed.title,
          kind: wait.kind,
          requestId,
        });
        return;
      }
      yield* Effect.sleep(AWAY_CHECK_INTERVAL);
    }
  });

  const logFailure = Effect.catchCause((cause: Cause.Cause<unknown>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.void
      : Effect.logWarning("phone alert for a waiting thread failed", {
          cause: Cause.pretty(cause),
        }),
  );

  return Effect.fn("WaitingNotifications.onEvent")(function* (event: OrchestrationV2DomainEvent) {
    if (!mayStartWait(event)) return;
    const thread = yield* deps.readThread(event.threadId);
    const wait = thread === null ? null : threadUserWait(thread);
    if (wait === null || seen.get(event.threadId) === wait.requestId) return;
    seen.set(event.threadId, wait.requestId);
    yield* Effect.sleep(ALERT_DELAY).pipe(
      Effect.andThen(alertIfStillWaiting(event.threadId, wait.requestId)),
      logFailure,
      Effect.forkScoped,
    );
  }, logFailure);
};

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const viewers = yield* ThreadViewers.ThreadViewers;
  const phones = yield* PhoneNotifications.PhoneNotifications;
  const background = yield* BackgroundPolicy.BackgroundPolicy;
  const onEvent = makeWaitingAlerts({
    readThread: (threadId) =>
      threads
        .getAgentAwarenessSnapshot(threadId)
        .pipe(Effect.map((snapshot) => snapshot.threads[0] ?? null)),
    isViewed: viewers.isViewed,
    isUserPresent: background.snapshot.pipe(
      Effect.map(({ leases }) => leases.some((lease) => lease.visible && lease.recentlyInteracted)),
    ),
    notify: phones.notifyWaiting,
  });
  return WaitingNotifications.of({
    start: Effect.fn("WaitingNotifications.start")(function* () {
      yield* forkParked(Stream.runForEach(threads.streamReactorEvents("withTurnItems"), onEvent));
    }),
  });
});

export const layer = Layer.effect(WaitingNotifications, make);
