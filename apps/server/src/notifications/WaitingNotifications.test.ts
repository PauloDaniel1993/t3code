import { assert, it } from "@effect/vitest";
import { ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import { makeWaitingAlerts } from "./WaitingNotifications.ts";

const THREAD = ThreadId.make("thread");
const CHILD = ThreadId.make("child");
const NOW = DateTime.makeUnsafe("2027-01-01T12:00:00.000Z");

const question = (id: string, overrides: { readonly userOnly?: true } = {}) => ({
  id: RuntimeRequestId.make(id),
  kind: "user_input" as const,
  createdAt: NOW,
  ...overrides,
});
const approval = (id: string) => ({
  id: RuntimeRequestId.make(id),
  kind: "command" as const,
  createdAt: NOW,
});

const thread = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  ({
    id: THREAD,
    projectId: ProjectId.make("project"),
    title: "Parent",
    lineage: { rootThreadId: THREAD, parentThreadId: null, relationshipToParent: null },
    creationSource: "web",
    activityRunStatus: "running",
    status: "running",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    archivedAt: null,
    updatedAt: NOW,
    ...overrides,
  }) as AgentAwarenessThread;

const child = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  thread({
    id: CHILD,
    title: "Child",
    creationSource: "mcp",
    lineage: { rootThreadId: THREAD, parentThreadId: THREAD, relationshipToParent: "subagent" },
    ...overrides,
  });

/** Feeds the alerts threads a test changes, and returns what reached the phone. */
const run = (
  test: (world: {
    readonly set: (next: AgentAwarenessThread) => Effect.Effect<void, never, Scope.Scope>;
    readonly viewed: Set<ThreadId>;
    readonly user: { present: boolean };
    readonly alerts: ReadonlyArray<string>;
  }) => Effect.Effect<void, never, Scope.Scope>,
) => {
  const threads = new Map([[THREAD, thread()]]);
  const viewed = new Set<ThreadId>();
  const user = { present: true };
  const alerts: string[] = [];
  const onEvent = makeWaitingAlerts({
    readThread: (threadId) => Effect.sync(() => threads.get(threadId) ?? null),
    isViewed: (threadId) => viewed.has(threadId),
    isUserPresent: Effect.sync(() => user.present),
    notify: (input) =>
      Effect.sync(() => {
        alerts.push(`${input.threadTitle}:${input.kind}:${input.requestId}`);
      }),
  });
  return test({
    alerts,
    viewed,
    user,
    set: (next) => {
      threads.set(next.id, next);
      return onEvent({
        type: "runtime-request.updated",
        threadId: next.id,
        payload: { status: "pending" },
      } as OrchestrationV2DomainEvent);
    },
  }).pipe(Effect.scoped);
};

it.effect("alerts once for an unanswered question, and again for the next one", () =>
  run(({ set, alerts }) =>
    Effect.gen(function* () {
      yield* set(thread({ pendingRuntimeRequest: question("q1") }));
      yield* TestClock.adjust("9 seconds");
      assert.isEmpty(alerts);
      yield* set(thread({ pendingRuntimeRequest: question("q1") }));
      yield* TestClock.adjust("1 minute");
      yield* set(thread({ pendingRuntimeRequest: approval("a1") }));
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(alerts, ["Parent:input:q1", "Parent:approval:a1"]);
    }),
  ),
);

it.effect("stays quiet when the question is answered in time or the thread is open", () =>
  run(({ set, viewed, alerts }) =>
    Effect.gen(function* () {
      yield* set(thread({ pendingRuntimeRequest: question("q1") }));
      yield* TestClock.adjust("5 seconds");
      yield* set(thread());
      yield* TestClock.adjust("1 minute");
      viewed.add(THREAD);
      yield* set(thread({ pendingRuntimeRequest: question("q2") }));
      yield* TestClock.adjust("1 minute");
      assert.isEmpty(alerts);
    }),
  ),
);

it.effect("alerts once for an open thread after its user walks away", () =>
  run(({ set, viewed, user, alerts }) =>
    Effect.gen(function* () {
      viewed.add(THREAD);
      yield* set(thread({ pendingRuntimeRequest: question("q1") }));
      yield* TestClock.adjust("2 minutes");
      assert.isEmpty(alerts);
      user.present = false;
      yield* TestClock.adjust("5 minutes");
      assert.deepStrictEqual(alerts, ["Parent:input:q1"]);
    }),
  ),
);

it.effect("stays quiet when an open thread is answered before its user walks away", () =>
  run(({ set, viewed, user, alerts }) =>
    Effect.gen(function* () {
      viewed.add(THREAD);
      yield* set(thread({ pendingRuntimeRequest: question("q1") }));
      yield* TestClock.adjust("1 minute");
      yield* set(thread());
      user.present = false;
      yield* TestClock.adjust("5 minutes");
      assert.isEmpty(alerts);
    }),
  ),
);

it.effect("opens the parent for a subagent's approval and leaves its questions to the parent", () =>
  run(({ set, alerts }) =>
    Effect.gen(function* () {
      yield* set(child({ pendingRuntimeRequest: question("child-question") }));
      yield* TestClock.adjust("1 minute");
      assert.isEmpty(alerts);
      yield* set(child({ pendingRuntimeRequest: approval("child-approval") }));
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(alerts, ["Parent:approval:child-approval"]);
    }),
  ),
);

it.effect("leaves ordinary questions of work delegated from another machine to its agent", () =>
  run(({ set, alerts }) =>
    Effect.gen(function* () {
      const delegatedFrom = {} as NonNullable<OrchestrationV2ThreadShell["delegatedFrom"]>;
      yield* set(thread({ delegatedFrom, pendingRuntimeRequest: question("q1") }));
      yield* TestClock.adjust("1 minute");
      assert.isEmpty(alerts);
      yield* set(
        thread({ delegatedFrom, pendingRuntimeRequest: question("login", { userOnly: true }) }),
      );
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(alerts, ["Parent:input:login"]);
    }),
  ),
);
