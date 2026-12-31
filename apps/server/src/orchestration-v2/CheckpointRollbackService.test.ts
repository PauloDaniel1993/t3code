import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Checkpoint,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { restoreIsolationRefusal } from "./CheckpointRestoreSafety.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { layerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const layerTest = Layer.mergeAll(
  CheckpointService.layer,
  EventSink.layer,
  RuntimePolicy.layerFromProjectStore,
  TaskFolders.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provideMerge(WorkspaceFolders.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      CheckpointStore.layer.pipe(Layer.provide(VcsDriverRegistry.layer)),
      EventStore.layer,
      IdAllocator.layer,
      LayoutCommandApprovals.layer,
      ManagedPolicy.layerTest(),
      ProjectionStore.layer,
      ProjectStore.layer,
      ProviderInstanceRegistry.layerEmpty,
      ServerSettings.layerTest(),
      TaskFolderStore.layer,
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(layerRealGit),
  Layer.provide(AgentSourceControlEnvironment.layerNone),
);

const threadId = ThreadId.make("rewind-folders");
const providerThreadId = ProviderThreadId.make("rewind-provider");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const runId = RunId.make("rewind-run");
const nodeId = NodeId.make("rewind-node");
const checkpointId = CheckpointId.make("rewind-start");
const ref = CheckpointRef.make("refs/t3/rewind/start");

// The provider is the external boundary. A retry reads the first attempt's real SQLite commits.
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-rewind-" }));
  const app = path.join(root, "app");
  const lib = path.join(root, "lib");
  for (const cwd of [app, lib]) yield* fs.makeDirectory(cwd);
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const now = yield* DateTime.now;
  const thread: OrchestrationV2AppThread = {
    id: threadId,
    createdBy: "user",
    creationSource: "web",
    projectId: ProjectId.make("rewind-project"),
    title: "Rewind",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: app,
    workspaceFolders: [app, lib].map((cwd) => ({
      path: cwd,
      name: path.basename(cwd),
      label: path.basename(cwd),
      checkoutRoot: cwd,
      checkoutPrefix: "",
    })),
    worktrees: [app, lib].map((cwd) => ({ repositoryRoot: cwd, path: cwd, branch: "main" })),
    activeProviderThreadId: providerThreadId,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  const scope = yield* checkpoints.prepareRootRunScope({
    threadId,
    providerThreadId,
    runId,
    rootNodeId: nodeId,
    cwd: app,
    thread,
    createdAt: now,
  });
  const target: OrchestrationV2Checkpoint = {
    id: checkpointId,
    threadId,
    scopeId: scope.id,
    runId: null,
    nodeId,
    parentCheckpointId: null,
    ordinalWithinScope: 0,
    appRunOrdinal: null,
    ref,
    status: "ready",
    parts: scope.parts!.map((part) => ({ ...part, ref, status: "ready" })),
    files: [],
    capturedAt: now,
  };
  const later = {
    ...target,
    id: CheckpointId.make("rewind-later"),
    runId,
    ordinalWithinScope: 1,
    appRunOrdinal: 1,
    status: "error" as const,
    parts: target.parts!.map((part) => ({ ...part, ref: null, status: "error" as const })),
  };
  const run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection: thread.modelSelection,
    providerThreadId,
    userMessageId: MessageId.make("rewind-message"),
    rootNodeId: nodeId,
    activeAttemptId: null,
    status: "completed" as const,
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: later.id,
    contextHandoffId: null,
  };
  let sequence = 0;
  type Input<E = OrchestrationV2DomainEvent> = E extends OrchestrationV2DomainEvent
    ? Omit<E, "id" | "occurredAt" | "threadId">
    : never;
  const apply = (event: Input) =>
    store.apply({
      ...event,
      id: EventId.make(`rewind-event-${sequence++}`),
      threadId,
      occurredAt: now,
    } as OrchestrationV2DomainEvent);
  yield* apply({ type: "thread.created", payload: thread });
  yield* apply({
    type: "provider-thread.updated",
    payload: {
      id: providerThreadId,
      driver,
      providerInstanceId,
      providerSessionId: ProviderSessionId.make("rewind-session"),
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* apply({ type: "checkpoint-scope.created", payload: scope });
  yield* apply({ type: "checkpoint.captured", payload: target });
  yield* apply({ type: "run.created", payload: run });
  yield* apply({ type: "checkpoint.captured", payload: later });

  const opened: ProviderAdapter.ProviderAdapterRuntimePolicy[] = [];
  let rewinds = 0;
  let onRollbackThread = Effect.void as Effect.Effect<void>;
  const rollbackThread: ProviderAdapter.ProviderAdapterSessionRuntime["rollbackThread"] = ({
    providerThread,
  }) =>
    Effect.gen(function* () {
      rewinds++;
      yield* onRollbackThread;
      return { providerThread, messages: [], runtimeRequests: [] };
    });
  const open: ProviderSessionManager.ProviderSessionManagerV2["Service"]["open"] = (input) =>
    Effect.sync(() => {
      opened.push(input.runtimePolicy);
      return { rollbackThread } as ProviderAdapter.ProviderAdapterSessionRuntime;
    });
  const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2.pipe(
    Effect.provide(CheckpointRollbackService.layer),
    Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, {
      open,
    } as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
  );
  const request = { threadId, providerThreadId, scopeId: scope.id, checkpointId };
  const rewind = service.execute(request);
  const conversationOnly = service.execute({ ...request, restoreFiles: false });
  const records = store.getThreadRecords(threadId, ["runs", "checkpoints"]);
  return {
    app,
    lib,
    apply,
    thread,
    run,
    target,
    opened,
    rewinds: () => rewinds,
    setOnRollbackThread: (effect: Effect.Effect<void>) => {
      onRollbackThread = effect;
    },
    rewind,
    conversationOnly,
    service,
    records,
  };
});

it.effect("refuses an incomplete folder snapshot but allows a conversation-only rewind", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.apply({
      type: "checkpoint.captured",
      payload: {
        ...f.target,
        status: "error",
        parts: f.target.parts!.map((part) =>
          part.cwd === f.lib ? { ...part, status: "error" } : part,
        ),
      },
    });
    const refused = yield* Effect.flip(f.rewind);
    assert.equal(refused.reason, "file-restore-refused");
    assert.include(CheckpointRollbackService.rollbackFailureClientMessage(refused), "Files in lib");
    assert.isEmpty(f.opened);
    assert.equal((yield* f.records).runs[0]?.status, "completed");
    yield* f.conversationOnly;
    assert.equal(f.rewinds(), 1);
    assert.deepEqual(f.opened[0]?.additionalDirectories, []);
    const { runs, checkpoints } = yield* f.records;
    assert.equal(runs[0]?.status, "rolled_back");
    assert.equal(checkpoints.find((c) => c.runId === runId)?.status, "stale");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("never restores another project's task folder, even when the thread has parts", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const folders = yield* TaskFolderStore.TaskFolderStore;
    yield* folders.put({
      root: f.app,
      projectId: ProjectId.make("original-owner"),
      projectRoot: f.app,
      projectPath: f.app,
      anchor: f.app,
      projectIsWorktree: true,
      repositories: [],
    });
    assert.equal((yield* Effect.flip(f.rewind)).reason, "file-restore-refused");
    assert.isEmpty(f.opened);
    yield* f.conversationOnly;
    assert.equal(f.rewinds(), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rechecks the active run and provider before opening a rewind session", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.apply({ type: "run.updated", payload: { ...f.run, status: "running" } });
    assert.equal((yield* Effect.flip(f.conversationOnly)).reason, "rollback-target-invalid");
    yield* f.apply({ type: "run.updated", payload: f.run });
    yield* f.apply({
      type: "thread.metadata-updated",
      payload: { ...f.thread, activeProviderThreadId: ProviderThreadId.make("other-provider") },
    });
    assert.equal((yield* Effect.flip(f.conversationOnly)).reason, "active-provider-changed");
    yield* f.apply({
      type: "thread.metadata-updated",
      payload: {
        ...f.thread,
        modelSelection: {
          ...f.thread.modelSelection,
          instanceId: ProviderInstanceId.make("other"),
        },
      },
    });
    assert.equal((yield* Effect.flip(f.conversationOnly)).reason, "active-provider-changed");
    assert.isEmpty(f.opened);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rejects a rewind to a run whose provider turn is unavailable", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.apply({
      type: "run.created",
      payload: {
        ...f.run,
        id: RunId.make("next-run"),
        ordinal: 2,
        userMessageId: MessageId.make("next-message"),
        rootNodeId: NodeId.make("next-node"),
        checkpointId: null,
      },
    });
    const failure = yield* Effect.flip(
      f.service.execute({
        threadId,
        providerThreadId,
        checkpointId: f.run.checkpointId,
        scopeId: f.target.scopeId,
        restoreFiles: false,
      }),
    );
    assert.equal(failure.reason, "provider-turn-unavailable");
    assert.isEmpty(f.opened);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(!symlinksSupported)(
  "recognizes an archived thread's missing checkout below a symlink to a secondary folder",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const alias = path.join(path.dirname(f.lib), "alias");
      yield* fileSystem.symlink(f.lib, alias);
      const archivedId = ThreadId.make("archived");
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("create-archived"),
        type: "thread.created",
        threadId: archivedId,
        occurredAt: now,
        payload: {
          ...f.thread,
          id: archivedId,
          activeProviderThreadId: null,
          lineage: { ...f.thread.lineage, rootThreadId: archivedId },
          archivedAt: now,
          worktreePath: path.join(alias, "removed"),
          worktrees: [],
          workspaceFolders: [],
        },
      });
      const refusal = yield* restoreIsolationRefusal(f.thread, f.target.parts!, {
        fileSystem,
        path,
        projections,
        projects: yield* ProjectStore.ProjectStoreV2,
      });
      assert.deepEqual(refusal, { reason: "shared", folders: ["lib"] });
    }).pipe(Effect.provide(layerTest)),
);

it.live("retries a failed file restore without rewinding the provider a second time", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const f = yield* fixture;
    const file = (cwd: string) => path.join(cwd, "file.txt");
    for (const cwd of [f.app, f.lib]) {
      yield* fs.writeFileString(file(cwd), "before");
      for (const args of [
        ["init", "-b", "main"],
        ["config", "user.email", "rewind@example.test"],
        ["config", "user.name", "Rewind"],
        ["add", "."],
        ["commit", "-m", "initial"],
        ["update-ref", ref, "HEAD"],
      ]) {
        yield* git.execute({ operation: "rewind-test", cwd, args });
      }
      yield* fs.writeFileString(file(cwd), "after");
    }

    const lock = path.join(f.lib, ".git", "index.lock");
    f.setOnRollbackThread(fs.writeFileString(lock, "").pipe(Effect.orDie));
    const partial = yield* Effect.flip(f.rewind);
    assert.equal(partial.reason, "files-not-restored");
    assert.include(partial.message, "files in app, lib couldn't be restored");
    assert.equal(yield* fs.readFileString(file(f.app)), "after");
    assert.equal(yield* fs.readFileString(file(f.lib)), "after");
    const midway = yield* f.records;
    assert.equal(midway.runs[0]?.status, "rolled_back");
    assert.equal(midway.checkpoints.find((c) => c.runId === runId)?.status, "error");
    yield* fs.remove(lock);

    const moved = f.lib + "-moved";
    yield* fs.rename(f.lib, moved);
    const refused = yield* Effect.flip(f.rewind);
    assert.equal(refused.reason, "files-not-restored");
    assert.include(refused.message, "The checkout for lib no longer exists");
    yield* fs.rename(moved, f.lib);
    yield* f.rewind;
    assert.equal(yield* fs.readFileString(file(f.app)), "before");
    assert.equal(yield* fs.readFileString(file(f.lib)), "before");
    assert.equal(f.rewinds(), 1);
    assert.lengthOf(f.opened, 1);
    assert.equal((yield* f.records).checkpoints.find((c) => c.runId === runId)?.status, "stale");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it("keeps a fixed message for failures that aren't about files", () => {
  assert.equal(
    CheckpointRollbackService.rollbackFailureMessage(Cause.fail(new Error("socket closed"))),
    CheckpointRollbackService.ROLLBACK_FAILED_MESSAGE,
  );
});

it("keeps index-lock diagnostics when a multi-part file restore fails", () => {
  const error = new CheckpointRollbackService.CheckpointRollbackExecutionError({
    reason: "files-not-restored",
    threadId: ThreadId.make("locked-restore"),
    providerThreadId: ProviderThreadId.make("locked-provider"),
    checkpointId: CheckpointId.make("locked-checkpoint"),
    detail: "The conversation was rewound, but files in lib couldn't be restored.",
    cause: new CheckpointService.CheckpointRestoreError({
      scopeId: CheckpointScopeId.make("locked-scope"),
      checkpointId: CheckpointId.make("locked-checkpoint"),
      restoredFolders: ["app"],
      unrestoredFolders: ["lib"],
      cause: new VcsProcessExitError({
        operation: "restore",
        command: "git restore",
        cwd: "/worktrees/lib",
        exitCode: 128,
        detail: GIT_INDEX_LOCKED_DETAIL,
      }),
    }),
  });
  assert.equal(
    CheckpointRollbackService.rollbackFailureClientMessage(error),
    GIT_INDEX_LOCKED_DETAIL,
  );
  assert.equal(
    CheckpointRollbackService.rollbackFailureMessage(Cause.fail(error)),
    GIT_INDEX_LOCKED_DETAIL,
  );
});
