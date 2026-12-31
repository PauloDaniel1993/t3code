import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestratorMcpCapabilitiesResult,
} from "@t3tools/contracts/orchestratorMcp";
import {
  ForkTaskModelsResult,
  ForkTaskSummary,
  OrchestratorMcpTaskListResult,
} from "@t3tools/contracts/orchestratorTasks";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { applyClaudePromptEffortPrefix } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ProjectService from "../project/ProjectService.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as WorkspaceFolderFiles from "../workspace/WorkspaceFolderFiles.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as ProviderAdapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { compileClaudeModelSelection } from "../claudeModelOptions.ts";
import { SYNTHETIC_CLAUDE_MODEL_CATALOG } from "../provider/ClaudeModelCatalog.testFixtures.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  OrchestratorProjectionError,
  type OrchestratorV2Shape,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import { McpInvocationContext, type McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcp from "./OrchestratorMcpService.ts";
import { ThreadMetadataMcpService } from "./ThreadMetadataMcpService.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { toolkitRegistration, layerInProcessMcpServer } from "./McpHttpServer.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import {
  TASK_LIST_RESPONSE_MAX_BYTES,
  TASK_LIST_SUMMARY_MAX_CHARS,
  TASK_LIST_SUMMARY_MIN_CHARS,
  taskListResponseBytes,
} from "./OrchestratorTaskList.ts";

const decodeCapabilities = Schema.decodeUnknownEffect(OrchestratorMcpCapabilitiesResult);
const decodeCreatedTask = Schema.decodeUnknownEffect(ForkTaskSummary);
const decodeModels = Schema.decodeUnknownEffect(ForkTaskModelsResult);
const encodeMcpResponse = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeListedTasks = Schema.decodeUnknownEffect(OrchestratorMcpTaskListResult);

const parentId = ThreadId.make("thread:task-restorations:parent");
const otherId = ThreadId.make("thread:task-restorations:other");
const instanceId = ProviderInstanceId.make("codex-custom-instance");
const now = DateTime.makeUnsafe("2026-09-29T12:00:00.000Z");
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:task-restorations"),
  requestNamespace: "session:task-restorations",
  thread: {
    threadId: parentId,
    providerSessionId: "session:task-restorations",
    providerInstanceId: instanceId,
  },
  client: undefined,

  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

function projection(id: ThreadId): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id,
      projectId: ProjectId.make("project:task-restorations"),
      title: id,
      createdBy: "agent",
      creationSource: "mcp",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "custom-model" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: now,
  };
}

function run(
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
  ordinal = 1,
): OrchestrationV2Run {
  return {
    id: RunId.make(`run:${threadId}:${ordinal}`),
    threadId,
    ordinal,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "custom-model" },
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${threadId}:${ordinal}`),
    rootNodeId: NodeId.make(`root:${threadId}:${ordinal}`),
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: status === "queued" ? null : now,
    completedAt: status === "running" || status === "queued" ? null : now,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function task(
  suffix: string,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent {
  return {
    id: NodeId.make(`task:${suffix}`),
    threadId: parentId,
    runId: RunId.make("parent-run:original"),
    parentNodeId: NodeId.make("parent-node:original"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: instanceId,
    providerThreadId: null,
    childThreadId: ThreadId.make(`child:${suffix}`),
    nativeTaskRef: null,
    prompt: `Investigate ${suffix}.`,
    title: `Task ${suffix}`,
    model: "custom-model",
    status: "completed",
    result: `Result ${suffix}`,
    completionDelivery: { state: "pending", observedByRunId: null },
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Custom Codex",
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-29T12:00:00.000Z",
  models: [
    {
      slug: "custom-model",
      name: "Custom model",
      isCustom: true,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [{ id: "xhigh", label: "Extra high" }],
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
};

function makeLayer(
  records: Map<ThreadId, OrchestrationV2ThreadProjection>,
  options: {
    reads?: ThreadId[];
    dispatch?: OrchestratorV2Shape["dispatch"];
    providers?: readonly ServerProvider[];
    unreadable?: ThreadId;
  } = {},
) {
  const dispatch =
    options.dispatch ?? (() => Effect.die("Listing must not acknowledge or dispatch."));
  return OrchestratorMcp.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-task-restorations-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        SqlitePersistence.layerMemory,
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        ServerSettings.layerTest({
          providerInstances: Object.fromEntries(
            (options.providers ?? [provider]).map((provider) => [
              provider.instanceId,
              { driver: provider.driver, enabled: provider.enabled, config: {} },
            ]),
          ),
        }),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(PeerForwarding.PeerForwarding)({}),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(PeerLinks.PeerLinks)({}),
        Layer.mock(WorkspaceFolderFiles.WorkspaceFolderFiles)({}),
        Layer.mock(ThreadHandoff.ThreadHandoff)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        NodeCrypto.layer,
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => {
            const record = records.get(id);
            if (record === undefined) return Effect.succeed(null);
            const active = record.runs.find(
              (run) => run.status === "running" || run.status === "waiting",
            );
            return Effect.succeed({
              ...liveThreadShell(id, { activeRunId: active?.id ?? null }),
              ...record.thread,
            });
          },
          listAppOwnedChildThreadIds: (id) =>
            Effect.succeed(
              (records.get(id)?.subagents ?? []).flatMap((task) =>
                task.origin === "app_owned" && task.childThreadId !== null
                  ? [task.childThreadId]
                  : [],
              ),
            ),
          delegatedTaskResultPending: () => Effect.succeed(false),
          delegatedWaitState: (_, { subagents }) =>
            Effect.succeed({ limitedRunIds: new Set(), subagents }),
          recoveredQuestionPending: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          stopDelegatedTasks: () => Effect.void,
          cancelDelegatedTask: ({ command, stopDescendants }) =>
            stopDescendants(dispatch).pipe(
              Effect.andThen(() => dispatch(command)),
              Effect.asVoid,
            ),
          getThreadRecords: (id) =>
            id === options.unreadable
              ? Effect.fail(
                  new OrchestratorProjectionError({
                    cause: new Error("Child projection unreadable"),
                    threadId: id,
                  }),
                )
              : Effect.sync(() => {
                  options.reads?.push(id);
                  const record = records.get(id);
                  if (record === undefined) throw new Error(`Unexpected thread read ${id}`);
                  return record;
                }),
          dispatch,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(options.providers ?? [provider]),
          refreshInstance: () => Effect.succeed(options.providers ?? [provider]),
        }),
        Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({
          list: () =>
            Effect.succeed(
              (options.providers ?? [provider]).map((provider) => provider.instanceId),
            ),
        }),
        Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
      ),
    ),
  );
}

function recordsFor(tasks: readonly OrchestrationV2Subagent[]) {
  const records = new Map<ThreadId, OrchestrationV2ThreadProjection>([
    [parentId, { ...projection(parentId), subagents: tasks }],
    [otherId, projection(otherId)],
  ]);
  for (const child of tasks) {
    if (child.childThreadId !== null) {
      const base = projection(child.childThreadId);
      records.set(child.childThreadId, {
        ...base,
        thread: {
          ...base.thread,
          lineage: {
            parentThreadId: child.threadId,
            relationshipToParent: "subagent",
            rootThreadId: child.threadId,
          },
        },
        runs: [
          run(
            child.childThreadId,
            child.status === "idle" || child.status === "pending" ? "queued" : child.status,
          ),
        ],
      });
    }
  }
  return records;
}

function listFixture(
  records: Map<ThreadId, OrchestrationV2ThreadProjection>,
  input: Parameters<OrchestratorMcp.OrchestratorMcpService["Service"]["listTasks"]>[1],
  options: Parameters<typeof makeLayer>[1] = {},
) {
  return OrchestratorMcp.OrchestratorMcpService.pipe(
    Effect.flatMap((service) => service.listTasks(scope, input)),
    Effect.provide(Layer.fresh(makeLayer(records, options))),
  );
}

describe("task restorations on orchestration v2", () => {
  it.effect("lists remote tasks with the same reference and result as task_status", () => {
    const remoteChild = {
      environmentId: EnvironmentId.make("environment:remote"),
      threadId: ThreadId.make("thread:remote-child"),
      label: "Remote",
    };
    const remote = task("remote", {
      childThreadId: null,
      remoteChild,
      completionDelivery: { state: "disposed", observedByRunId: null },
    });
    const reads: ThreadId[] = [];
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcp.OrchestratorMcpService;
      const status = yield* service.taskStatus(scope, remote.id);
      const listed = yield* service.listTasks(scope, {});
      expect(listed.tasks).toMatchObject([
        {
          taskId: remote.id,
          threadId: null,
          remoteChild: status.remoteChild,
          link: status.link,
          status: "finished",
          result: { summary: remote.result },
        },
      ]);
      yield* decodeListedTasks(listed);
      expect(reads).not.toContain(remoteChild.threadId);
    }).pipe(Effect.provide(makeLayer(recordsFor([remote]), { reads })));
  });

  it.effect.each(
    (["completed", "cancelled", "failed"] as const).flatMap((status) =>
      [null, "Imported task result."].map((result) => ({
        status,
        result,
        label: result === null ? "without" : "with",
      })),
    ),
  )("reads imported $status tasks $label results as settled", ({ status, result }) => {
    const imported = task(`imported-${status}-${result === null ? "empty" : "result"}`, {
      runId: null,
      status,
      result,
      completionDelivery: { state: "disposed", observedByRunId: null },
    });
    const records = recordsFor([imported]);
    const childId = imported.childThreadId!;
    const child = records.get(childId)!;
    records.set(childId, {
      ...child,
      thread: { ...child.thread, historyOrigin: "v1_import" },
      runs: [],
    });
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcp.OrchestratorMcpService;
      const expected = status === "completed" ? "finished" : status;
      const listed = yield* service.listTasks(scope, {});
      expect(listed.tasks).toMatchObject([{ taskId: imported.id, status: expected }]);
      expect((yield* service.listTasks(scope, { status: expected })).tasks).toHaveLength(1);
      expect((yield* service.listTasks(scope, { status: "running" })).tasks).toEqual([]);
      expect(yield* service.taskStatus(scope, imported.id)).toMatchObject({
        status,
        workState: "result_available",
        summary: result,
        childRunId: null,
      });
      expect(yield* service.cancelTask(scope, { taskId: imported.id })).toEqual({
        taskId: imported.id,
        status,
      });
      expect(records.get(parentId)!.subagents).toEqual([imported]);
    }).pipe(
      Effect.provide(
        makeLayer(records, { dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }) }),
      ),
    );
  });

  it.effect("stops a finished task's later work and disposes its pending hand-back", () => {
    const finished = task("finished-pending", { result: null });
    const records = recordsFor([finished]);
    const childId = finished.childThreadId!;
    records.set(childId, {
      ...records.get(childId)!,
      runs: [run(childId, "completed"), run(childId, "running", 2)],
    });
    const commands: Parameters<
      ThreadManagement.ThreadManagementService["Service"]["dispatch"]
    >[0][] = [];
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcp.OrchestratorMcpService;
      expect(yield* service.cancelTask(scope, { taskId: finished.id })).toEqual({
        taskId: finished.id,
        status: "completed",
      });
      expect(commands).toMatchObject([
        { type: "thread.stop", threadId: childId },
        {
          type: "delegated_task.completion-delivery.dispose",
          parentThreadId: parentId,
          taskId: finished.id,
        },
      ]);
      expect(commands).toHaveLength(2);
    }).pipe(
      Effect.provide(
        makeLayer(records, {
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
      ),
    );
  });

  it.effect.each(["completed", "failed", "cancelled", "interrupted"] as const)(
    "keeps %s tasks without result text settled during unrelated child work",
    (status) => {
      const finished = task(`settled-${status}`, {
        status,
        result: null,
        completionDelivery: { state: "disposed", observedByRunId: null },
      });
      const records = recordsFor([finished]);
      const childId = finished.childThreadId!;
      records.set(childId, {
        ...records.get(childId)!,
        runs: [run(childId, status), run(childId, "running", 2)],
      });
      return Effect.gen(function* () {
        const service = yield* OrchestratorMcp.OrchestratorMcpService;
        expect(yield* service.taskStatus(scope, finished.id)).toMatchObject({
          status,
          workState: "result_available",
          summary:
            status === "completed"
              ? "Child task completed without an assistant result."
              : `Child task ended with status ${status}.`,
        });
        const expected =
          status === "completed" ? "finished" : status === "interrupted" ? "cancelled" : status;
        expect((yield* service.listTasks(scope, { status: expected })).tasks).toMatchObject([
          { taskId: finished.id, status: expected },
        ]);
        expect((yield* service.listTasks(scope, { status: "running" })).tasks).toEqual([]);
      }).pipe(Effect.provide(makeLayer(records)));
    },
  );

  it.effect("stops later work without changing a finished task's delivered hand-back", () => {
    const finished = task("finished-delivered", {
      result: null,
      completionDelivery: {
        state: "delivered",
        observedByRunId: null,
        deliveredAt: DateTime.formatIso(now),
      },
    });
    const records = recordsFor([finished]);
    const childId = finished.childThreadId!;
    records.set(childId, {
      ...records.get(childId)!,
      runs: [run(childId, "completed"), run(childId, "running", 2)],
    });
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcp.OrchestratorMcpService;
      expect(yield* service.cancelTask(scope, { taskId: finished.id })).toEqual({
        taskId: finished.id,
        status: "completed",
      });
      expect(records.get(parentId)!.subagents).toEqual([finished]);
    }).pipe(
      Effect.provide(
        makeLayer(records, { dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }) }),
      ),
    );
  });

  it.effect("cancels an already settled task without changing delivered completion state", () => {
    const imported = task("imported-delivered", {
      runId: null,
      status: "cancelled",
      result: null,
      completionDelivery: {
        state: "delivered",
        observedByRunId: null,
        deliveredAt: DateTime.formatIso(now),
      },
    });
    const records = recordsFor([imported]);
    const childId = imported.childThreadId!;
    records.set(childId, { ...records.get(childId)!, runs: [] });
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcp.OrchestratorMcpService;
      expect(yield* service.cancelTask(scope, { taskId: imported.id })).toEqual({
        taskId: imported.id,
        status: "cancelled",
      });
      expect(records.get(parentId)!.subagents[0]!.completionDelivery).toEqual(
        imported.completionDelivery,
      );
    }).pipe(
      Effect.provide(
        makeLayer(records, { dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }) }),
      ),
    );
  });

  it.effect(
    "recovers direct tasks across turns and finished results without acknowledging delivery",
    () => {
      const finished = task("finished", { result: "Full task result. ".repeat(2_000) });
      const active = task("active", {
        result: null,
        status: "running",
        runId: RunId.make("parent-run:later"),
      });
      const native = task("native", { origin: "provider_native" });
      const foreign = task("foreign", { threadId: otherId });
      const unbacked = task("unbacked", { childThreadId: null });
      const reads: ThreadId[] = [];
      return Effect.gen(function* () {
        const service = yield* OrchestratorMcp.OrchestratorMcpService;
        const result = yield* service.listTasks(scope, {});
        expect(result.tasks.map((item) => item.taskId)).toEqual([active.id, finished.id]);
        expect(result.tasks[0]).toMatchObject({
          status: "running",
          result: null,
        });
        expect(result.tasks[1]).toMatchObject({
          title: finished.title,
          status: "finished",
          result: { summaryTruncated: true, summaryChars: finished.result!.length },
        });
        expect(result.nextCursor).toBeNull();
        expect(result.tasks[1]!.result!.summary).toHaveLength(TASK_LIST_SUMMARY_MAX_CHARS);
        expect(result.tasks[1]!.result!.summary).toContain(
          "[shortened; task_status returns full text]",
        );
        expect(reads.filter((id) => id === parentId)).toHaveLength(1);
        expect(reads).not.toContain(native.childThreadId);
        expect(reads).not.toContain(foreign.childThreadId);
        expect(
          (yield* service.listTasks(
            { ...scope, thread: { ...scope.thread!, threadId: otherId } },
            {},
          )).tasks,
        ).toEqual([]);
      }).pipe(
        Effect.provide(
          makeLayer(recordsFor([finished, active, native, foreign, unbacked]), { reads }),
        ),
      );
    },
  );

  it.effect("keeps settled turns with nested work running and exposes later child results", () => {
    const waiting = task("waiting", { result: null, status: "running" });
    const finished = task("finished");
    const records = recordsFor([waiting, finished]);
    const waitingId = waiting.childThreadId!;
    records.set(waitingId, {
      ...records.get(waitingId)!,
      runs: [run(waitingId, "completed")],
      subagents: [task("nested", { status: "running", result: null })],
    });
    const finishedId = finished.childThreadId!;
    const later = run(finishedId, "completed", 2);
    records.set(finishedId, {
      ...records.get(finishedId)!,
      runs: [run(finishedId, "completed"), later],
      messages: [
        {
          id: MessageId.make("message:later-result"),
          threadId: finishedId,
          runId: later.id,
          nodeId: null,
          createdBy: "agent",
          creationSource: "provider",
          role: "assistant",
          text: "Follow-up result",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcp.OrchestratorMcpService;
      const result = yield* service.listTasks(scope, {});
      expect(result.tasks.find((item) => item.taskId === waiting.id)).toMatchObject({
        status: "running",
        workState: "waiting_for_children",
        result: null,
      });
      expect(result.tasks.find((item) => item.taskId === finished.id)).toMatchObject({
        result: { summary: finished.result },
        latestTerminalResult: { summary: "Follow-up result", summaryTruncated: false },
        latestTerminalRunId: later.id,
      });
    }).pipe(Effect.provide(makeLayer(records)));
  });

  it.effect("paginates dozens of tasks with an explicit matching-task limit", () => {
    const tasks = Array.from({ length: 55 }, (_, index) => task(String(index).padStart(3, "0")));
    const reads: ThreadId[] = [];
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcp.OrchestratorMcpService;
      const first = yield* service.listTasks(scope, { limit: 20 });
      expect(first.tasks).toHaveLength(20);
      expect(first.nextCursor).not.toBeNull();
      const second = yield* service.listTasks(scope, { limit: 20, cursor: first.nextCursor! });
      expect(second.tasks).toHaveLength(20);
      const third = yield* service.listTasks(scope, { limit: 20, cursor: second.nextCursor! });
      expect(third.tasks).toHaveLength(15);
      expect(third.nextCursor).toBeNull();
      expect([...first.tasks, ...second.tasks, ...third.tasks].map((item) => item.taskId)).toEqual(
        tasks.map((item) => item.id),
      );
    }).pipe(Effect.provide(makeLayer(recordsFor(tasks), { reads })));
  });

  it.effect(
    "returns failed, cancelled, and interrupted task outcomes alongside completed tasks",
    () => {
      const tasks = (["completed", "failed", "cancelled", "interrupted"] as const).map((status) =>
        task(status, { status, result: `Task ended: ${status}` }),
      );
      return Effect.gen(function* () {
        const service = yield* OrchestratorMcp.OrchestratorMcpService;
        const result = yield* service.listTasks(scope, {});
        for (const expected of tasks) {
          expect(result.tasks.find((item) => item.taskId === expected.id)).toMatchObject({
            status:
              expected.status === "completed"
                ? "finished"
                : expected.status === "interrupted"
                  ? "cancelled"
                  : expected.status,
            result: { summary: expected.result },
          });
        }
      }).pipe(Effect.provide(makeLayer(recordsFor(tasks))));
    },
  );

  it.effect("rejects missing capability before reading state and rejects a foreign cursor", () => {
    const reads: ThreadId[] = [];
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcp.OrchestratorMcpService;
      const denied = yield* service
        .listTasks({ ...scope, capabilities: new Set() }, {})
        .pipe(Effect.flip);
      expect(denied.code).toBe("capability_denied");
      expect(reads).toEqual([]);
      const invalid = yield* service
        .listTasks(scope, { cursor: '{"createdAt":1790683200000,"seen":["task:other-parent"]}' })
        .pipe(Effect.flip);
      expect(invalid.code).toBe("invalid_request");
    }).pipe(Effect.provide(makeLayer(recordsFor([]), { reads })));
  });
});

const declaredResult = (result: McpSchema.CallToolResult) => {
  if (!result.isError) return result;
  const content = result.content[0];
  return {
    ...result,
    structuredContent: content?.type === "text" ? JSON.parse(content.text) : undefined,
  };
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "task-restorations", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "task-restorations", version: "1" },
  },
  getClient: Effect.die("unused"),
});

function makeMcpLayer(
  records: Map<ThreadId, OrchestrationV2ThreadProjection>,
  options: Parameters<typeof makeLayer>[1] = {},
) {
  const parent = records.get(parentId);
  if (parent !== undefined && parent.runs.length === 0) {
    records.set(parentId, { ...parent, runs: [run(parentId, "running")] });
  }
  return toolkitRegistration(OrchestratorToolkit, OrchestratorHandlers.layer).pipe(
    Layer.provideMerge(layerInProcessMcpServer),
    Layer.provide(makeLayer(records, options)),
    Layer.provide(Layer.mock(ThreadMetadataMcpService)({})),
  );
}

it.effect(
  "bounds all MCP pages for 60 long completed results and retrieves full text separately",
  () => {
    const tasks = Array.from({ length: 60 }, (_, index) =>
      task(String(index).padStart(3, "0"), {
        result:
          `Report ${index}: ` +
          (index % 2 === 0 ? "\u0000".repeat(36_000) : '漢字😀"\\\n'.repeat(6_000)),
        completionDelivery: { state: "disposed", observedByRunId: null },
      }),
    );
    const reads: ThreadId[] = [];
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const description = server.tools.find(({ tool }) => tool.name === "task_list")?.tool
        .description;
      expect(description).toContain(
        "page very long results via t3_thread_read with itemId/textOffset",
      );
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const response = yield* server
          .callTool({
            name: "task_list",
            arguments: { status: "finished", ...(cursor === undefined ? {} : { cursor }) },
          })
          .pipe(
            Effect.provideService(McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        const result = yield* decodeListedTasks(response.structuredContent);
        expect(taskListResponseBytes(result)).toBeLessThanOrEqual(TASK_LIST_RESPONSE_MAX_BYTES);
        const encoded = yield* encodeMcpResponse(response);
        expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(
          TASK_LIST_RESPONSE_MAX_BYTES,
        );
        expect(result.tasks.length).toBeGreaterThan(0);
        for (const entry of result.tasks) {
          expect(entry.result?.summary.length).toBeLessThanOrEqual(TASK_LIST_SUMMARY_MAX_CHARS);
          expect(entry.result).toMatchObject({
            summaryTruncated: true,
            summaryChars: tasks.find((task) => task.id === entry.taskId)!.result!.length,
          });
          expect(entry.result?.summary.length).toBeGreaterThanOrEqual(TASK_LIST_SUMMARY_MIN_CHARS);
          expect(entry.result?.summary).toContain("[shortened; task_status returns full text]");
          expect(entry.result!.summary.split("\n[shortened;")[0]!.length).toBeGreaterThanOrEqual(
            100,
          );
          expect(entry.latestTerminalResult).toBeUndefined();
          seen.push(entry.taskId);
        }
        cursor = result.nextCursor ?? undefined;
        expect(seen.length).toBeLessThanOrEqual(60);
      } while (cursor !== undefined);
      expect(seen).toEqual(tasks.map((task) => task.id));
      const full = yield* server
        .callTool({ name: "task_status", arguments: { taskId: tasks[0]!.id } })
        .pipe(
          Effect.provideService(McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(full.structuredContent).toMatchObject({ summary: tasks[0]!.result });
      expect(reads.filter((id) => id === parentId).length).toBeGreaterThan(1);
    }).pipe(Effect.provide(makeMcpLayer(recordsFor(tasks), { reads })));
  },
);

it.effect("returns readable siblings when one child cannot be loaded", () => {
  const tasks = [task("a"), task("b"), task("c")];
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcp.OrchestratorMcpService;
    const result = yield* service.listTasks(scope, {});
    expect(result.tasks.map((entry) => entry.taskId)).toEqual(tasks.map((task) => task.id));
    expect(result.tasks[1]).toMatchObject({
      taskId: tasks[1]!.id,
      status: "unreadable",
      result: null,
      error: expect.stringContaining("Could not read this child"),
    });
    expect(result.tasks[0]?.result?.summary).toBe(tasks[0]!.result);
    expect(result.tasks[2]?.result?.summary).toBe(tasks[2]!.result);
  }).pipe(Effect.provide(makeLayer(recordsFor(tasks), { unreadable: tasks[1]!.childThreadId! })));
});

it.effect("keeps unreadable unresolved tasks visible in every status filter", () => {
  const unknown = task("unreadable", { status: "running", result: null });
  const tasks = [task("finished"), unknown];
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcp.OrchestratorMcpService;
    for (const status of ["queued", "running", "finished", "failed", "cancelled"] as const) {
      const result = yield* service.listTasks(scope, { status });
      expect(result.tasks.find((entry) => entry.taskId === unknown.id)).toMatchObject({
        status: "unreadable",
        result: null,
        error: expect.stringContaining("Could not read this child"),
      });
      expect(result.nextCursor).toBeNull();
    }
  }).pipe(Effect.provide(makeLayer(recordsFor(tasks), { unreadable: unknown.childThreadId! })));
});

it.effect(
  "keeps creation order through updates and continues strictly after timestamp ties",
  () => {
    const firstTask = task("z-old", { startedAt: DateTime.makeUnsafe("2026-09-29T11:00:00Z") });
    const secondTask = task("m-second");
    const lastTask = task("z-last", { startedAt: DateTime.makeUnsafe("2026-09-29T13:00:00Z") });
    const records = recordsFor([lastTask, secondTask, firstTask]);
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcp.OrchestratorMcpService;
      const first = yield* service.listTasks(scope, { limit: 2 });
      expect(first.tasks.map((entry) => entry.taskId)).toEqual([lastTask.id, secondTask.id]);
      const tied = task("a-new-tied");
      const tiedNewest = task("a-new-tied-newest", { startedAt: lastTask.startedAt });
      const newer = task("a-newer", { startedAt: DateTime.makeUnsafe("2026-09-29T14:00:00Z") });
      for (const [id, record] of recordsFor([tied, tiedNewest, newer]))
        if (id !== parentId && id !== otherId) records.set(id, record);
      records.set(parentId, {
        ...records.get(parentId)!,
        subagents: [
          newer,
          tied,
          tiedNewest,
          lastTask,
          { ...secondTask, updatedAt: DateTime.makeUnsafe("2026-09-30T00:00:00Z") },
          firstTask,
        ],
      });
      const second = yield* service.listTasks(scope, { cursor: first.nextCursor! });
      expect(second.tasks.map((entry) => entry.taskId)).toEqual([firstTask.id]);
      const fresh = yield* service.listTasks(scope, {});
      expect(fresh.tasks.map((entry) => entry.taskId)).toEqual([
        newer.id,
        tiedNewest.id,
        lastTask.id,
        tied.id,
        secondTask.id,
        firstTask.id,
      ]);
      expect(second.nextCursor).toBeNull();
    }).pipe(Effect.provide(makeLayer(records)));
  },
);

it.effect(
  "continues the limit-one verification trace without skipping or repeating original tasks",
  () => {
    const at = (hour: number) =>
      DateTime.makeUnsafe(`2026-09-29T${String(hour).padStart(2, "0")}:00:00Z`);
    const [a, b, c] = [
      task("A", { startedAt: at(1) }),
      task("B", { startedAt: at(2) }),
      task("C", { startedAt: at(3) }),
    ];
    const records = recordsFor([a!, b!, c!]);
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcp.OrchestratorMcpService;
      const first = yield* service.listTasks(scope, { limit: 1 });
      expect(first.tasks.map((entry) => entry.taskId)).toEqual([c!.id]);
      const d = task("D", { startedAt: at(5) });
      const e = task("E", { startedAt: at(4) });
      for (const [id, record] of recordsFor([d, e]))
        if (id !== parentId && id !== otherId) records.set(id, record);
      records.set(parentId, { ...records.get(parentId)!, subagents: [a!, b!, c!, d, e] });
      const second = yield* service.listTasks(scope, { limit: 1, cursor: first.nextCursor! });
      const third = yield* service.listTasks(scope, { limit: 1, cursor: second.nextCursor! });
      expect(
        [...first.tasks, ...second.tasks, ...third.tasks].map((entry) => entry.taskId),
      ).toEqual([c!.id, b!.id, a!.id]);
      expect(third.nextCursor).toBeNull();
      const fresh = yield* service.listTasks(scope, {});
      expect(fresh.tasks.map((entry) => entry.taskId)).toEqual([d.id, e.id, c!.id, b!.id, a!.id]);
    }).pipe(Effect.provide(makeLayer(records)));
  },
);

it.effect(
  "filters every fork status before counting limits and never returns an empty continuation",
  () => {
    const tasks = [
      task("a-running", { status: "running", result: null }),
      task("b-queued", { status: "pending", result: null }),
      task("c-completed"),
      task("d-failed", { status: "failed" }),
      task("e-cancelled", { status: "cancelled" }),
      task("f-interrupted", { status: "interrupted" }),
    ];
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcp.OrchestratorMcpService;
      for (const [status, count] of [
        ["queued", 1],
        ["running", 1],
        ["finished", 1],
        ["failed", 1],
        ["cancelled", 2],
      ] as const) {
        const page = yield* service.listTasks(scope, { status });
        expect(page.tasks).toHaveLength(count);
        expect(page.tasks.every((entry) => entry.status === status)).toBe(true);
      }
      const finished = yield* service.listTasks(scope, { status: "finished", limit: 2 });
      expect(finished.tasks.map((entry) => entry.taskId)).toEqual([tasks[2]!.id]);
      expect(finished.nextCursor).toBeNull();
      const absent = yield* service.listTasks(scope, { status: "queued" });
      expect(absent.nextCursor).toBeNull();
      const unreadable = yield* listFixture(
        recordsFor([tasks[2]!]),
        { status: "finished" },
        { unreadable: tasks[2]!.childThreadId! },
      );
      expect(unreadable).toMatchObject({ tasks: [{ status: "unreadable" }], nextCursor: null });
    }).pipe(Effect.provide(makeLayer(recordsFor(tasks))));
  },
);

it.effect(
  "discovers 60 finished long results and 5 running tasks in compact bounded MCP pages",
  () => {
    const tasks = Array.from({ length: 65 }, (_, index) =>
      task(`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, {
        title: `Review component ${index}`,
        startedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(now) + index),
        ...(index < 60
          ? { result: `Report ${index}: ` + "Long completed task result. ".repeat(1_000) }
          : { result: null, status: "running" }),
        completionDelivery: { state: "disposed", observedByRunId: null },
      }),
    );
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const calls: number[] = [];
      for (const filter of [undefined, "running", "finished"] as const) {
        const expected = tasks
          .filter(
            (_, index) => filter === undefined || (filter === "running" ? index >= 60 : index < 60),
          )
          .toReversed();
        const seen: string[] = [];
        let cursor: string | undefined;
        let count = 0;
        do {
          const response = yield* server
            .callTool({
              name: "task_list",
              arguments: {
                ...(filter === undefined ? {} : { status: filter }),
                ...(cursor === undefined ? {} : { cursor }),
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
          const result = yield* decodeListedTasks(response.structuredContent);
          const encoded = yield* encodeMcpResponse(response);
          expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(
            TASK_LIST_RESPONSE_MAX_BYTES,
          );
          expect(result.tasks.length).toBeGreaterThan(0);
          const previewLengths = new Set<number>();
          for (const item of result.tasks) {
            const original = tasks.find((task) => task.id === item.taskId)!;
            expect(item).toMatchObject({
              threadId: original.childThreadId,
              title: original.title,
              status: original.status === "completed" ? "finished" : "running",
              createdBy: "agent",
              context: { kind: "none" },
              createdAt: DateTime.formatIso(original.startedAt!),
            });
            if (item.status === "finished") {
              expect(item.result).toMatchObject({
                summaryTruncated: true,
                summaryChars: original.result!.length,
              });
              expect(item.result!.summary).toContain("[shortened; task_status returns full text]");
              expect(item.result!.summary.length).toBeGreaterThanOrEqual(
                TASK_LIST_SUMMARY_MIN_CHARS,
              );
              previewLengths.add(item.result!.summary.length);
            } else expect(item.result).toBeNull();
            seen.push(item.taskId);
          }
          expect(previewLengths.size).toBeLessThanOrEqual(1);
          cursor = result.nextCursor ?? undefined;
          count++;
          expect(count).toBeLessThanOrEqual(3);
        } while (cursor !== undefined);
        expect(seen).toEqual(expected.map((task) => task.id));
        calls.push(count);
      }
      expect(calls).toEqual([3, 1, 3]);
      const filtered = yield* listFixture(recordsFor(tasks), { status: "running", limit: 2 });
      expect(filtered.tasks).toHaveLength(2);
      const none = yield* listFixture(recordsFor(tasks), { status: "failed" });
      expect(none).toMatchObject({ tasks: [], nextCursor: null });
      // Small threads keep long previews; larger ones shrink before paging.
      const few = yield* listFixture(recordsFor(tasks.slice(0, 3)), {});
      expect(few.tasks).toHaveLength(3);
      expect(few.tasks[0]!.result!.summary).toHaveLength(TASK_LIST_SUMMARY_MAX_CHARS);
      const some = yield* listFixture(recordsFor(tasks.slice(0, 12)), {});
      expect(some.tasks).toHaveLength(12);
      expect(some.nextCursor).toBeNull();
      expect(some.tasks[0]!.result!.summary.length).toBeLessThan(TASK_LIST_SUMMARY_MAX_CHARS);
    }).pipe(Effect.provide(makeMcpLayer(recordsFor(tasks))));
  },
);

it.effect("bounds child reads for 120 tasks, filtered discovery, and complete pagination", () => {
  const tasks = Array.from({ length: 120 }, (_, index) =>
    task(`00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, {
      title: "Review component and report findings.",
      startedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(now) + index),
      ...(index < 110
        ? { result: `Report ${index}: ` + "Long completed task result. ".repeat(1_000) }
        : { result: null, status: "running" }),
    }),
  );
  const records = recordsFor(tasks);
  const reads: ThreadId[] = [];
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcp.OrchestratorMcpService;
    const running = yield* service.listTasks(scope, { status: "running" });
    expect(running.tasks.map((entry) => entry.taskId)).toEqual(
      tasks
        .slice(110)
        .toReversed()
        .map((entry) => entry.id),
    );
    expect(running.nextCursor).toBeNull();
    expect(reads).toHaveLength(11);
    expect(reads.filter((id) => id === parentId)).toHaveLength(1);
    for (const settled of tasks.slice(0, 110)) expect(reads).not.toContain(settled.childThreadId);
    reads.length = 0;
    const first = yield* service.listTasks(scope, {});
    expect(first.nextCursor).not.toBeNull();
    expect(first.tasks.length).toBeLessThan(120);
    expect(reads).toHaveLength(1 + first.tasks.length + 1);

    const seen = first.tasks.map((entry) => entry.taskId);
    let cursor = first.nextCursor;
    let pages = 1;
    while (cursor !== null) {
      const page = yield* service.listTasks(scope, { cursor });
      expect(page.tasks.length).toBeGreaterThan(0);
      expect(taskListResponseBytes(page)).toBeLessThanOrEqual(TASK_LIST_RESPONSE_MAX_BYTES);
      seen.push(...page.tasks.map((entry) => entry.taskId));
      cursor = page.nextCursor;
      pages++;
    }
    expect(seen).toEqual(tasks.toReversed().map((entry) => entry.id));
    expect(reads).toHaveLength(120 + (pages - 1) + pages);
    expect({
      firstPageTasks: first.tasks.length,
      firstPageReads: 1 + first.tasks.length + 1,
      pages,
      totalReads: reads.length,
    }).toEqual({ firstPageTasks: 23, firstPageReads: 25, pages: 6, totalReads: 131 });
    expect(reads.filter((id) => id === parentId)).toHaveLength(pages);
    reads.length = 0;
    const limited = yield* service.listTasks(scope, { limit: 1 });
    expect(limited.tasks).toHaveLength(1);
    expect(reads).toHaveLength(3);
  }).pipe(Effect.provide(makeLayer(records, { reads })));
});

it.effect(
  "passes Claude ultrathink to the adapter so the child prompt gets exactly one prefix",
  () => {
    const activeProvider: ServerProvider = {
      ...provider,
      driver: ProviderDriverKind.make("claudeCode"),
      models: SYNTHETIC_CLAUDE_MODEL_CATALOG.models.map((entry) => entry.model),
    };
    const model = activeProvider.models[0]!;
    const child = task("ultrathink", { status: "running", result: null });
    const records = recordsFor([child]);
    records.set(parentId, { ...records.get(parentId)!, runs: [run(parentId, "running")] });
    const commands: Parameters<
      ThreadManagement.ThreadManagementService["Service"]["dispatch"]
    >[0][] = [];
    const prompt = "Review the module.";
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (name: string, args: Record<string, unknown>) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.map(declaredResult),
            Effect.provideService(McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const catalog = yield* decodeModels((yield* call("task_models", {})).structuredContent);
      expect(catalog.instances[0]!.models[0]!.reasoningLevels).toContainEqual({
        id: "ultrathink",
        label: "Ultrathink",
        isDefault: false,
        promptInjected: true,
      });
      yield* decodeCreatedTask(
        (yield* call("task_create", {
          title: "Review",
          prompt,
          context: "none",
          model: { instanceId, model: model.slug },
          reasoning: "ultrathink",
        })).structuredContent,
      );
      expect(commands).toHaveLength(1);
      const command = commands[0]!;
      expect(command.type).toBe("delegated_task.request");
      if (command.type !== "delegated_task.request")
        throw new Error("Expected a delegated task request");
      expect(command.task).toBe(prompt);
      expect(command.modelSelection.options).toContainEqual({ id: "effort", value: "ultrathink" });
      const compiled = compileClaudeModelSelection(
        command.modelSelection,
        SYNTHETIC_CLAUDE_MODEL_CATALOG,
      );
      expect(compiled.promptEffort).toBe("ultrathink");
      const childPrompt = applyClaudePromptEffortPrefix(command.task, compiled.promptEffort);
      expect(childPrompt).toBe(`Ultrathink:\n${prompt}`);
      expect(childPrompt.match(/ultrathink/gi)).toHaveLength(1);
    }).pipe(
      Effect.provide(
        makeMcpLayer(records, {
          providers: [activeProvider],
          dispatch: (command) => {
            commands.push(command);
            return Effect.succeed({
              sequence: 1,
              storedEvents: [
                {
                  sequence: 1,
                  commandId: command.commandId,
                  event: {
                    id: EventId.make("event:ultrathink"),
                    threadId: parentId,
                    type: "subagent.updated",
                    occurredAt: now,
                    payload: child,
                  },
                },
              ],
            });
          },
        }),
      ),
    );
  },
);

it.effect.each(["codex", "claudeCode"] as const)(
  "preserves %s parent options for reasoning changes and uses another model's defaults",
  (driver) => {
    const reasoningId = driver === "codex" ? "reasoningEffort" : "effort";
    const extraId = driver === "codex" ? "serviceTier" : "contextWindow";
    const extraDefault = driver === "codex" ? "standard" : "200k";
    const extraParent = driver === "codex" ? "fast" : "1m";
    const descriptors = [
      {
        id: reasoningId,
        label: "Reasoning",
        type: "select" as const,
        options: [
          { id: "low", label: "Low", isDefault: true },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra high" },
        ],
      },
      {
        id: extraId,
        label: extraId,
        type: "select" as const,
        options: [
          { id: extraDefault, label: extraDefault, isDefault: true },
          { id: extraParent, label: extraParent },
        ],
      },
      { id: "thinking", label: "Thinking", type: "boolean" as const, currentValue: false },
    ];
    const activeProvider: ServerProvider = {
      ...provider,
      driver: ProviderDriverKind.make(driver),
      models: [
        {
          slug: "custom-model",
          name: "Current",
          isCustom: false,
          isDefault: true,
          capabilities: { optionDescriptors: descriptors },
        },
        {
          slug: "other-model",
          name: "Other",
          isCustom: false,
          capabilities: { optionDescriptors: descriptors },
        },
        {
          slug: "no-reasoning",
          name: "No reasoning",
          isCustom: false,
          capabilities: { optionDescriptors: [] },
        },
      ],
    };
    const disabled = {
      ...activeProvider,
      instanceId: ProviderInstanceId.make(`${driver}-disabled`),
      enabled: false,
      status: "disabled" as const,
    };
    const child = task("created", { status: "running", result: null });
    const remote: ServerProvider = {
      ...activeProvider,
      instanceId: ProviderInstanceId.make(`${driver}-remote`),
      driver: ProviderDriverKind.make("acpRegistry"),
      models: [
        {
          slug: "remote-model",
          name: "Remote",
          isCustom: true,
          capabilities: {
            optionDescriptors: [{ ...descriptors[0]!, id: "session/reasoning_effort" }],
          },
        },
      ],
    };
    const records = recordsFor([child]);
    records.set(parentId, {
      ...records.get(parentId)!,
      thread: {
        ...records.get(parentId)!.thread,
        modelSelection: {
          instanceId,
          model: "custom-model",
          options: [
            { id: reasoningId, value: "high" },
            { id: extraId, value: extraParent },
            { id: "thinking", value: true },
          ],
        },
      },
      runs: [run(parentId, "running")],
    });
    const commands: Parameters<
      ThreadManagement.ThreadManagementService["Service"]["dispatch"]
    >[0][] = [];
    const layer = makeMcpLayer(records, {
      providers: [activeProvider, disabled, remote],
      dispatch: (command) => {
        commands.push(command);
        return Effect.succeed({
          sequence: 1,
          storedEvents: [
            {
              sequence: 1,
              commandId: command.commandId,
              event: {
                id: EventId.make("event:options"),
                threadId: parentId,
                type: "subagent.updated",
                occurredAt: now,
                payload: child,
              },
            },
          ],
        });
      },
    });
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (name: string, args: Record<string, unknown>) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.map(declaredResult),
            Effect.provideService(McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const catalog = yield* decodeModels((yield* call("task_models", {})).structuredContent);
      expect(catalog.current).toEqual({ instanceId, model: "custom-model", reasoning: "high" });
      expect(catalog.instances.map((instance) => instance.ready)).toEqual([true, false, true]);
      expect(catalog.instances[0]?.models[0]).toMatchObject({
        isDefault: true,
        reasoningLevels: [
          { id: "low", isDefault: true },
          { id: "high", isDefault: false },
          { id: "xhigh", isDefault: false },
        ],
      });
      expect(
        (yield* decodeModels(
          (yield* call("task_models", { instanceId: disabled.instanceId })).structuredContent,
        )).instances.map((instance) => instance.instanceId),
      ).toEqual([disabled.instanceId]);
      const input = {
        title: "Review",
        prompt: "Review the module.",
        context: "none",
        reasoning: "xhigh",
      };
      yield* call("task_create", input);
      yield* call("task_create", { ...input, model: { instanceId, model: "custom-model" } });
      yield* call("task_create", {
        ...input,
        model: { instanceId, model: "other-model" },
        reasoning: "Extra High",
      });
      const requestedModels = commands
        .filter((command) => command.type === "delegated_task.request")
        .map((command) => command.modelSelection);
      expect(requestedModels).toHaveLength(3);
      for (const selection of requestedModels.slice(0, 2)) {
        expect(selection).toMatchObject({ instanceId, model: "custom-model" });
        expect(selection.options?.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
          [
            { id: extraId, value: extraParent },
            { id: "thinking", value: true },
            { id: reasoningId, value: "xhigh" },
          ].toSorted((a, b) => a.id.localeCompare(b.id)),
        );
      }
      expect(requestedModels[2]).toMatchObject({
        instanceId,
        model: "other-model",
      });
      expect(requestedModels[2]!.options?.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
        [
          { id: extraId, value: extraDefault },
          { id: "thinking", value: false },
          { id: reasoningId, value: "xhigh" },
        ].toSorted((a, b) => a.id.localeCompare(b.id)),
      );
      expect(
        (yield* call("task_create", { ...input, model: { instanceId, model: "no-reasoning" } }))
          .structuredContent,
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("has no reasoning levels"),
      });
      expect(
        (yield* call("task_create", {
          ...input,
          model: { instanceId: disabled.instanceId, model: "custom-model" },
        })).structuredContent,
      ).toMatchObject({ code: "provider_unavailable" });
      yield* call("task_create", {
        ...input,
        model: { instanceId: remote.instanceId, model: "remote-model" },
      });
      expect(commands[3]).toMatchObject({
        modelSelection: {
          instanceId: remote.instanceId,
          model: "remote-model",
          options: [{ id: "session/reasoning_effort", value: "xhigh" }],
        },
      });
      expect(commands).toHaveLength(4);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("resolves an explicit reasoning model beyond the bounded default catalog", () => {
  const child = task("unlisted-model", { status: "running", result: null });
  const records = recordsFor([child]);
  const parent = records.get(parentId)!;
  records.set(parentId, {
    ...parent,
    thread: { ...parent.thread, modelSelection: { instanceId, model: "catalog-0" } },
  });
  const catalogProvider: ServerProvider = {
    ...provider,
    driver: ProviderDriverKind.make("opencode"),
    models: Array.from({ length: 12 }, (_, index) => ({
      ...provider.models[0]!,
      slug: `catalog-${index}`,
      name: `Catalog ${index}`,
      isCustom: false,
    })),
  };
  const commands: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0][] =
    [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.map(declaredResult),
          Effect.provideService(McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const catalog = yield* decodeCapabilities(
      (yield* call("orchestrator_capabilities", {})).structuredContent,
    );
    expect(catalog.providers[0]!.models).toHaveLength(8);
    expect(catalog.providers[0]!.omittedModels).toBe(4);
    expect(catalog.providers[0]!.models[0]!.options).toEqual([
      { id: "reasoningEffort", values: ["xhigh"] },
    ]);
    const aliases = yield* decodeModels((yield* call("task_models", {})).structuredContent);
    expect(aliases.instances[0]!.models).toHaveLength(8);
    expect(aliases.instances[0]).toMatchObject({ omittedModels: 4 });
    expect(aliases.instances[0]!.models.some((model) => model.model === "catalog-11")).toBe(false);
    const broadSearch = yield* decodeModels(
      (yield* call("task_models", { instanceId, search: "catalog" })).structuredContent,
    );
    expect(broadSearch.instances).toHaveLength(1);
    expect(broadSearch.instances[0]!.models).toHaveLength(8);
    expect(broadSearch.instances[0]).toMatchObject({ omittedModels: 4 });
    const targetedSearch = yield* decodeModels(
      (yield* call("task_models", { instanceId, search: "  CATALOG 11  " })).structuredContent,
    );
    expect(targetedSearch.current).toEqual(aliases.current);
    expect(targetedSearch.instances).toEqual([
      {
        instanceId,
        provider: "opencode",
        displayName: "Custom Codex",
        ready: true,
        models: [
          {
            model: "catalog-11",
            name: "Catalog 11",
            isDefault: false,
            reasoningLevels: [
              { id: "xhigh", label: "Extra high", isDefault: false, promptInjected: false },
            ],
          },
        ],
      },
    ]);
    const noMatches = yield* decodeModels(
      (yield* call("task_models", { search: "not-a-model" })).structuredContent,
    );
    expect(noMatches.instances).toMatchObject([{ models: [] }]);
    yield* decodeCreatedTask(
      (yield* call("task_create", {
        title: "Review",
        prompt: "Review the module.",
        context: "none",
        model: { instanceId, model: "catalog-11" },
        reasoning: "Extra high",
      })).structuredContent,
    );
    expect(commands).toMatchObject([
      {
        type: "delegated_task.request",
        modelSelection: {
          instanceId,
          model: "catalog-11",
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        },
      },
    ]);
  }).pipe(
    Effect.provide(
      makeMcpLayer(records, {
        providers: [catalogProvider],
        dispatch: (command) =>
          Effect.sync(() => {
            commands.push(command);
            return {
              sequence: 1,
              storedEvents: [
                {
                  sequence: 1,
                  commandId: command.commandId,
                  event: {
                    id: EventId.make("event:unlisted-model"),
                    threadId: parentId,
                    type: "subagent.updated" as const,
                    occurredAt: now,
                    payload: child,
                  },
                },
              ],
            };
          }),
      }),
    ),
  );
});

it.effect(
  "accepts exact fork calls through MCP while retaining native delegation and cancellation",
  () => {
    const child = task("created", {
      result: null,
      status: "running",
      title: "x".repeat(512),
    });
    const records = recordsFor([child]);
    records.set(parentId, { ...records.get(parentId)!, runs: [run(parentId, "running")] });
    const commands: Parameters<
      ThreadManagement.ThreadManagementService["Service"]["dispatch"]
    >[0][] = [];
    const layer = toolkitRegistration(OrchestratorToolkit, OrchestratorHandlers.layer).pipe(
      Layer.provideMerge(layerInProcessMcpServer),
      Layer.provide(
        makeLayer(records, {
          dispatch: (command) => {
            commands.push(command);
            return Effect.succeed({
              sequence: 1,
              storedEvents: [
                {
                  sequence: 1,
                  commandId: command.commandId,
                  event: {
                    id: EventId.make("event:created-task"),
                    threadId: parentId,
                    type: "subagent.updated",
                    occurredAt: now,
                    payload: child,
                  },
                },
              ],
            });
          },
        }),
      ),
      Layer.provide(Layer.mock(ThreadMetadataMcpService)({})),
    );
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (name: string, args: Record<string, unknown>, caller = scope) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.map(declaredResult),
            Effect.provideService(McpInvocationContext, caller),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const models = yield* call("task_models", {});
      const canonicalModels = yield* call("orchestrator_capabilities", {});
      const catalog = yield* decodeCapabilities(canonicalModels.structuredContent);
      expect(catalog.providers[0]?.models[0]?.options?.[0]?.id).toBe("reasoningEffort");
      const forkCatalog = yield* decodeModels(models.structuredContent);
      expect(forkCatalog.current).toEqual({ instanceId, model: "custom-model", reasoning: null });
      expect(forkCatalog.instances[0]).toMatchObject({
        instanceId,
        ready: true,
        models: [
          {
            model: "custom-model",
            reasoningLevels: [
              { id: "xhigh", label: "Extra high", isDefault: false, promptInjected: false },
            ],
          },
        ],
      });
      expect((yield* call("task_models", { instanceId })).structuredContent).toEqual(
        models.structuredContent,
      );
      const input = {
        title: "x".repeat(512),
        prompt: "Implement the feature.",
        context: "none",
        model: { instanceId, model: "custom-model" },
        reasoning: "xhigh",
        clientRequestId: "same-request",
      };
      const created = yield* call("task_create", input);
      const canonicalCreated = yield* call("delegate_task", {
        task: input.prompt,
        title: input.title,
        target: {
          providerInstanceId: instanceId,
          model: "custom-model",
          options: { reasoningEffort: "xhigh" },
        },
        clientRequestId: input.clientRequestId,
      });
      expect(canonicalCreated.structuredContent).toMatchObject({
        taskId: child.id,
        childThreadId: child.childThreadId,
        status: "running",
        next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
      });
      expect(commands[0]?.commandId).toEqual(commands[1]?.commandId);
      expect(commands[0]).toMatchObject({
        type: "delegated_task.request",
        parentThreadId: parentId,
        task: input.prompt,
        title: input.title,
        modelSelection: {
          instanceId,
          model: "custom-model",
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        },
        completionWake: "always",
      });
      const createdTask = yield* decodeCreatedTask(created.structuredContent);
      expect(createdTask).toMatchObject({
        threadId: child.childThreadId,
        title: child.title,
        status: "running",
        context: { kind: "none" },
        next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
      });
      const listed = yield* call("task_list", {});
      expect((yield* decodeListedTasks(listed.structuredContent)).tasks[0]?.taskId).toBe(
        createdTask.taskId,
      );
      expect((yield* decodeListedTasks(listed.structuredContent)).tasks[0]).toMatchObject({
        next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
      });
      for (const name of ["task_create", "task_models", "task_list"]) {
        const denied = yield* call(name, name === "task_create" ? input : {}, {
          ...scope,
          capabilities: new Set(),
        });
        expect(denied.structuredContent).toMatchObject({ code: "capability_denied" });
      }
      const invalid = yield* call("task_create", {
        ...input,
        reasoning: "unsupported",
      });
      expect(invalid.structuredContent).toMatchObject({ code: "invalid_request" });
      const unavailable = yield* call("task_create", {
        ...input,
        model: { instanceId, model: "unadvertised-model" },
      });
      expect(unavailable.structuredContent).toMatchObject({ code: "model_unavailable" });
      const wrongSession = yield* call("task_create", input, {
        ...scope,
        thread: { ...scope.thread!, providerInstanceId: ProviderInstanceId.make("other-instance") },
      });
      expect(wrongSession.structuredContent).toMatchObject({ code: "parent_not_active" });
      const idle = yield* call("task_create", input, {
        ...scope,
        thread: { ...scope.thread!, threadId: otherId },
      });
      expect(idle.structuredContent).toMatchObject({ code: "parent_not_active" });
      records.set(parentId, {
        ...records.get(parentId)!,
        thread: { ...records.get(parentId)!.thread, runtimeMode: "approval-required" },
      });
      const escalated = yield* call("delegate_task", {
        task: input.prompt,
        runtimeMode: "full-access",
      });
      expect(escalated.structuredContent).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(commands).toHaveLength(2);
      for (const context of ["full-thread", "selected-messages"]) {
        const rejected = yield* call("task_create", {
          ...input,
          context,
          messageIds: ["message:first"],
        });
        expect(rejected.structuredContent).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("supported context value is 'none'"),
        });
      }
      const filtered = yield* call("task_list", { status: "finished" });
      expect((yield* decodeListedTasks(filtered.structuredContent)).tasks).toEqual([]);
      const deniedCancellation = yield* call("task_cancel", { threadId: createdTask.threadId });
      expect(deniedCancellation.structuredContent).toMatchObject({
        code: "runtime_mode_escalation_denied",
      });
      records.set(parentId, {
        ...records.get(parentId)!,
        thread: { ...records.get(parentId)!.thread, runtimeMode: "full-access" },
      });
      const cancelled = yield* call("task_cancel", { threadId: createdTask.threadId });
      expect(cancelled.structuredContent).toMatchObject({
        threadId: child.childThreadId,
        title: child.title,
        status: "running",
      });
      const nativeCancelled = yield* call("task_cancel", { taskId: child.id });
      expect(nativeCancelled.structuredContent).toEqual({
        taskId: child.id,
        status: "cancel_requested",
      });
      const foreignCancelled = yield* call("task_cancel", { threadId: otherId });
      expect(foreignCancelled.structuredContent).toMatchObject({ code: "task_not_found" });
      const interrupted = commands.filter((command) => command.type === "thread.stop");
      expect(interrupted).toHaveLength(2);
      expect(interrupted[0]).toMatchObject({ threadId: child.childThreadId });
      const ended = {
        ...child,
        status: "interrupted" as const,
        result: "Task interrupted.",
        completionDelivery: { state: "disposed" as const, observedByRunId: null },
      };
      records.set(parentId, { ...records.get(parentId)!, subagents: [ended] });
      const terminalCancelled = yield* call("task_cancel", { threadId: createdTask.threadId });
      expect(terminalCancelled.structuredContent).toMatchObject({
        threadId: child.childThreadId,
        status: "cancelled",
        result: { outcome: "cancelled", summary: ended.result },
      });
      expect((yield* call("task_cancel", { taskId: child.id })).structuredContent).toEqual({
        taskId: child.id,
        status: "interrupted",
      });
    }).pipe(Effect.provide(layer));
  },
);

it.effect("task aliases refuse external callers without changing owned tasks", () => {
  const records = recordsFor([task("external-check")]);
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const externalScope: McpInvocationScope = {
      ...scope,
      requestNamespace: "client:external",
      thread: undefined,
      client: { sessionId: "external", label: "External agent", access: "full-access" },
    };
    for (const [name, args] of [
      ["task_models", {}],
      ["task_list", {}],
      ["task_create", { title: "Review", prompt: "Review the module.", context: "none" }],
      ["task_cancel", { threadId: "child:external-check" }],
    ] as const) {
      const denied = yield* server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext, externalScope),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.flip,
        );
      expect(denied).toMatchObject({ _tag: "InvalidParams", message: `Tool '${name}' not found` });
    }
    expect(records.get(parentId)!.subagents[0]!.completionDelivery?.state).toBe("pending");
  }).pipe(Effect.provide(makeMcpLayer(records)));
});
