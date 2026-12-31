import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ServerSettings from "../serverSettings.ts";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2CheckpointScope,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  RunExecutionServiceV2,
  layer as executionLayer,
  makeProviderEventRoutingState,
} from "./RunExecutionService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import { ProviderEventIngestorV2 } from "./ProviderEventIngestor.ts";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import { RunFinalizationObserver } from "./RunFinalizationService.ts";
import { TurnItemPositionStoreV2 } from "./TurnItemPositionStore.ts";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { layer as idLayer } from "@t3tools/provider-core/server/IdAllocator";
import {
  attachProviderEventFlow,
  configureProviderEventFlow,
  failProviderEventFlow,
  publishProviderEventFlow,
} from "./ProviderEventFlowRuntime.ts";
import { makeProviderEventFlowStage } from "./ProviderEventFlowStage.ts";
import {
  ProviderAdapterEvent,
  type ProviderAdapterSessionRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";

import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const providerSessionId = ProviderSessionId.make("session");
const unused = () => Effect.die("Unused provider operation");
const decodeEvent = Schema.decodeUnknownSync(ProviderAdapterEvent);

function makeSession(now: DateTime.Utc): ProviderAdapterSessionRuntime {
  return {
    instanceId: providerInstanceId,
    providerSessionId,
    providerSession: {
      id: providerSessionId,
      driver,
      providerInstanceId,
      status: "ready",
      cwd: process.cwd(),
      model: "test",
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
    ensureThread: unused,
    resumeThread: unused,
    steerTurn: unused,
    respondToRuntimeRequest: unused,
    readThreadSnapshot: unused,
    rollbackThread: unused,
    forkThread: unused,
    startTurn: unused,
    interruptTurn: unused,
    driver,
    events: Stream.empty,
  };
}

it.effect("filters before coalescing and drains the run before reporting a detached session", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const { exposedRuntime: runtime } = yield* attachProviderEventFlow(
      makeSession(now),
      (session) => session,
      yield* Scope.fork(yield* Effect.scope),
    );
    const identity = {
      threadId: ThreadId.make("thread"),
      runId: RunId.make("run"),
      attemptId: RunAttemptId.make("attempt"),
      providerThreadId: ProviderThreadId.make("pt"),
    };
    const providerTurnId = ProviderTurnId.make("turn");
    const snapshot = {
      type: "message.updated",
      driver,
      message: {
        id: MessageId.make("message"),
        threadId: identity.threadId,
        runId: identity.runId,
        nodeId: null,
        role: "assistant",
        text: "accepted",
        attachments: [],
        streaming: true,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: now,
        updatedAt: now,
      },
    } satisfies ProviderAdapterEvent;
    const rejected = { ...snapshot, message: { ...snapshot.message, text: "rejected" } };
    let snapshots = 0;
    const filtered = yield* runtime.subscribeEvents(
      (event) => event.type !== "message.updated" || ++snapshots === 1,
    );
    const observer = yield* runtime.subscribeEvents();
    yield* publishProviderEventFlow(runtime, snapshot);
    yield* publishProviderEventFlow(runtime, rejected);
    yield* configureProviderEventFlow(
      filtered,
      identity,
      yield* Ref.make(makeProviderEventRoutingState({ identity, providerTurnId })),
    );
    yield* publishProviderEventFlow(runtime, rejected);
    const terminal = {
      type: "turn.terminal",
      driver,
      providerThreadId: identity.providerThreadId,
      providerTurnId,
      runOrdinal: 1,
      status: "completed",
      failure: null,
      threadDisposition: "reusable",
    } satisfies ProviderAdapterEvent;
    yield* publishProviderEventFlow(runtime, terminal);
    const wake = {
      type: "provider_session.updated",
      driver,
      providerSession: runtime.providerSession,
    } satisfies ProviderAdapterEvent;
    yield* publishProviderEventFlow(runtime, wake);
    const swept = yield* Deferred.make<void>();
    yield* failProviderEventFlow(
      runtime,
      "detached",
      Effect.asVoid(Deferred.succeed(swept, undefined)),
      undefined,
      identity.threadId,
    );
    const seen: ProviderAdapterEvent[] = [];
    const failure = yield* filtered.events.pipe(
      Stream.runForEach((event) => Effect.sync(() => seen.push(event))),
      Effect.flip,
    );
    expect(snapshots).toBe(3);
    expect(seen).toEqual([snapshot, terminal, wake]);
    expect(failure).toMatchObject({ raisedByT3: true, detachedThreadId: identity.threadId });
    yield* filtered.close;
    expect(yield* Deferred.isDone(swept)).toBe(false);
    expect(yield* observer.events.pipe(Stream.take(1), Stream.runCollect)).toEqual([rejected]);
    yield* Deferred.await(swept);
  }),
);

it.effect(
  "pressure never finalizes a failed reusable run while its provider is still working",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread");
      const runId = RunId.make("run");
      const providerThreadId = ProviderThreadId.make("pt");
      const providerTurnId = ProviderTurnId.make("turn");
      const attemptId = RunAttemptId.make("attempt");
      const stage = yield* makeProviderEventFlowStage({
        driver,
        providerSessionId,
        maxItems: 2,
        maxBytes: 100,
      });
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const receipts = yield* Queue.unbounded<void>();
      const written: OrchestrationV2DomainEvent[] = [];
      let active = false;
      let interrupts = 0;
      const layer = executionLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
            idLayer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
            ThreadCommandExecutor.layer,
            NodeServices.layer,
            DelegateLaunches.layer,
            ThreadViewers.layer,
            McpAppModelContext.layerEmpty,
            PreviewAgentActivity.layer,
            ServerSettings.layerTest(),
            Layer.mock(TurnItemPositionStoreV2)({
              allocate: () => Effect.die("Unused position allocation"),
            }),
            Layer.mock(EventSinkV2)({
              consumeProviderEvents: (source, process, after) =>
                source.pipe(
                  Stream.mapEffect((event) => process(event).pipe(Effect.andThen(after))),
                  Stream.takeUntil(Boolean),
                  Stream.runDrain,
                ),
              write: () => Effect.succeed([]),
              writeIfRunCurrent: (input) =>
                Effect.sync(() => {
                  written.push(...input.events);
                  return { committed: true, storedEvents: [] };
                }),
              writeWithEffects: (input) =>
                Effect.sync(() => {
                  written.push(...input.events);
                  return [];
                }),
            }),
            Layer.mock(ProviderEventIngestorV2)({
              ingestNormalized: () =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.andThen(Queue.offer(receipts, undefined)),
                  Effect.as([]),
                ),
            }),
            Layer.succeed(RunFinalizationObserver, {
              refresh: () => Effect.void,
              refreshAfterTurn: () => Effect.void,
              refreshRepositories: () => Effect.void,
            }),
          ),
        ),
        Layer.provide(ProviderInstanceRegistry.layerEmpty),
      );
      yield* Effect.gen(function* () {
        const service = yield* RunExecutionServiceV2;
        yield* service.startRootRun({
          commandId: CommandId.make("command"),
          appThread: {
            id: threadId,
            projectId: "project",
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          } as OrchestrationV2AppThread,
          providerSessionId,
          session: {
            ...makeSession(now),
            subscribeEvents: (accept) =>
              (accept === undefined ? Effect.void : stage.filter(accept)).pipe(
                Effect.as({
                  events: stage.events,
                  close: stage.close.pipe(
                    Effect.andThen(Deferred.succeed(closed, undefined)),
                    Effect.asVoid,
                  ),
                }),
              ),
            startTurn: () =>
              Effect.sync(() => {
                active = true;
              }),
            interruptTurn: () =>
              Effect.sync(() => {
                interrupts++;
                active = false;
              }),
          },
          run: { id: runId, threadId, ordinal: 1, providerInstanceId } as OrchestrationV2Run,
          rootNode: { id: "root", providerTurnId } as OrchestrationV2ExecutionNode,
          checkpointScope: { id: "checkpoint" } as OrchestrationV2CheckpointScope,
          providerThread: {
            id: providerThreadId,
            driver,
          } as OrchestrationV2ProviderThread,
          attempt: { id: attemptId, providerTurnId } as OrchestrationV2RunAttempt,
          attemptId,
          providerTurnOrdinal: 1,
          shouldFinalizeRun: () => Effect.succeed(true),
          message: {
            messageId: MessageId.make("message"),
            text: "go",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection: { instanceId: providerInstanceId, model: "test" },
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
            additionalDirectories: [],
            approvalPolicy: "never",
          },
        });
        const event = (i: number, status = "running") =>
          decodeEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: `tool-${i}`,
              threadId,
              runId,
              nodeId: null,
              providerThreadId,
              providerTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: i + 1,
              status,
              title: "Tool",
              type: "command_execution",
              input: "echo",
              output: "progress",
              startedAt: now,
              completedAt: status === "running" ? null : now,
              updatedAt: now,
            },
          });
        yield* stage.offer(event(0));
        yield* Deferred.await(entered);
        yield* stage.offer(event(1));
        yield* stage.offer(event(2));
        yield* Deferred.succeed(release, undefined);
        for (let i = 0; i < 3; i++) yield* Queue.take(receipts);
        expect(written.some((e) => e.type === "run.updated" && e.payload.status === "failed")).toBe(
          false,
        );
        expect(active).toBe(true);
        for (let i = 0; i < 3; i++) yield* stage.offer(event(i, "completed"));
        active = false; // Native provider reports its normal terminal after finishing.
        yield* stage.offer({
          type: "turn.terminal",
          driver,
          providerThreadId,
          providerTurnId,
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Deferred.await(closed);
        expect(written.findLast((e) => e.type === "run.updated")?.payload).toMatchObject({
          status: "completed",
        });
        expect(written.findLast((e) => e.type === "run-attempt.updated")?.payload).toMatchObject({
          status: "completed",
        });
        expect(interrupts).toBe(0);
      }).pipe(Effect.provide(layer));
    }),
);
