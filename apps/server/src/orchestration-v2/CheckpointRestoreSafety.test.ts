import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointScope,
  OrchestrationV2DomainEvent,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import {
  fileRestoreRefusal,
  fileRestoreRefusalMessage,
  restoreIsolationRefusal,
} from "./CheckpointRestoreSafety.ts";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { isCheckpointRestoreIsolated } from "./CheckpointRestoreSafety.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import {
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  checkpointCapturedEvent,
  checkpointScopeCreatedEvent,
  makeCheckpoint,
  makeCheckpointScope,
  makeRollbackAdapter,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";

const NOW = DateTime.makeUnsafe("2026-09-20T00:00:00.000Z");
const DRIVER = ProviderDriverKind.make("codex");

const makeIsolationStoreLayer = () => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const projectionLayer = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(databaseLayer),
  );
  const projectLayer = ProjectStore.layer.pipe(Layer.provide(databaseLayer));
  return Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layerSecureRandom,
    databaseLayer,
    projectionLayer,
    projectLayer,
  );
};

const checkIsolated = (
  thread: { readonly id: ThreadId; readonly worktreePath: string | null },
  scope: { readonly cwd: string },
  taskFolder: {
    readonly repositories: ReadonlyArray<{
      readonly repositoryPath: string;
      readonly worktreePath: string;
      readonly name: string;
    }>;
  } | null = null,
) =>
  Effect.gen(function* () {
    return yield* isCheckpointRestoreIsolated(thread, scope, taskFolder, {
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      projections: yield* ProjectionStore.ProjectionStoreV2,
      projects: yield* ProjectStore.ProjectStoreV2,
    });
  });

const makeSubagentRecord = (
  parentThreadId: ThreadId,
  id: NodeId,
  childThreadId: ThreadId,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent => ({
  id,
  threadId: parentThreadId,
  runId: null,
  parentNodeId: NodeId.make(`parent-node:${id}`),
  origin: "app_owned",
  createdBy: "agent",
  driver: DRIVER,
  providerInstanceId: ProviderInstanceId.make("claude"),
  providerThreadId: null,
  childThreadId,
  nativeTaskRef: { driver: DRIVER, nativeId: "native-task", strength: "strong" },
  prompt: "subagent task",
  title: null,
  model: null,
  status: "completed",
  result: null,
  startedAt: NOW,
  completedAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const subagentUpdatedEvent = (
  eventId: string,
  subagent: OrchestrationV2Subagent,
): Extract<OrchestrationV2DomainEvent, { readonly type: "subagent.updated" }> => ({
  id: EventId.make(eventId),
  type: "subagent.updated",
  threadId: subagent.threadId,
  nodeId: subagent.id,
  driver: subagent.driver,
  providerInstanceId: subagent.providerInstanceId,
  occurredAt: NOW,
  payload: subagent,
});

const initGitRepo = (cwd: string, files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const git = (...args: ReadonlyArray<string>) =>
      vcsProcess
        .run({ operation: "CheckpointRestoreSafety.test.git", command: "git", cwd, args })
        .pipe(Effect.asVoid, Effect.orDie);
    yield* fs.makeDirectory(cwd, { recursive: true });
    for (const [relativePath, content] of Object.entries(files)) {
      const target = path.join(cwd, relativePath);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, content);
    }
    yield* git("init", "-b", "main");
    yield* git("config", "core.autocrlf", "false");
    yield* git("config", "user.email", "restore-safety@test.local");
    yield* git("config", "user.name", "Restore Safety");
    yield* git("add", ".");
    yield* git("commit", "-m", "initial commit");
    return git;
  });

const makeRealGitRollbackLayer = (options: {
  readonly worktreesDir: string;
  readonly instanceId: ProviderInstanceId;
  readonly onRollbackThread?: () => Effect.Effect<void>;
}) => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const serverConfigLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      worktreesDir: options.worktreesDir,
    })),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-restore-safety-" })),
    Layer.provide(NodeServices.layer),
  );
  const vcsProcessLayer = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
  const vcsLayer = Layer.fresh(VcsDriverRegistry.layer).pipe(Layer.provide(vcsProcessLayer));
  const gitDriverLayer = GitVcsDriver.layer.pipe(
    Layer.provide(serverConfigLayer),
    Layer.provide(NodeServices.layer),
  );
  const workflowLayer = GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(vcsLayer),
    Layer.provide(gitDriverLayer),
    Layer.provide(NodeServices.layer),
  );
  const checkpointStoreLayer = Layer.fresh(CheckpointStore.layer).pipe(
    Layer.provide(vcsLayer),
    Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
  const checkpointsLayer = Layer.fresh(CheckpointService.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        NodeServices.layer,
        checkpointStoreLayer,
        workspaceFoldersTestLayer(),
      ),
    ),
    Layer.provide(NodeCrypto.layer),
  );
  const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(databaseLayer));
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-restore-safety" },
    ProviderAdapterRegistry.layerFromAdapters([
      makeRollbackAdapter({
        instanceId: options.instanceId,
        driver: DRIVER,
        ...(options.onRollbackThread === undefined
          ? {}
          : { onRollbackThread: () => options.onRollbackThread!() }),
      }),
    ]),
    {
      databaseLayer,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [options.instanceId]: { driver: DRIVER, enabled: true },
        },
      },
    },
  ).pipe(Layer.provide(NodeCrypto.layer), Layer.provide(NodeServices.layer));

  return Layer.mergeAll(
    NodeServices.layer,
    vcsProcessLayer,
    projectStoreLayer,
    runtimeLayer,
    checkpointsLayer,
    Layer.fresh(CheckpointRollbackService.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          serverConfigLayer,
          ServerSettings.layerTest(),
          ThreadCommandExecutor.layer,
          IdAllocator.layer,
          layerNoTaskFolders,
          workflowLayer,
          projectStoreLayer,
          runtimeLayer,
          checkpointsLayer,
        ),
      ),
      Layer.provide(NodeCrypto.layer),
    ),
  ).pipe(Layer.provideMerge(NodeCrypto.layer));
};

const seedRealGitRollbackThread = (input: {
  readonly prefix: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly instanceId: ProviderInstanceId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly scopeId: CheckpointScopeId;
  readonly checkpointId: CheckpointId;
  readonly worktreePath: string;
  readonly branch: string | null;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const modelSelection = { instanceId: input.instanceId, model: "test" };
    const nodeId = NodeId.make(`${input.prefix}-node-0`);
    const scope = makeCheckpointScope(input.threadId, input.scopeId, NOW, {
      nodeId,
      providerThreadId: input.providerThreadId,
      cwd: input.worktreePath,
    });
    yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 });
    const baselineRef = yield* CheckpointService.checkpointRefForScopeOrdinal({
      scopeId: input.scopeId,
      ordinalWithinScope: 0,
    });
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:project:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: DateTime.formatIso(NOW),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: "Restore Project",
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(NOW),
        updatedAt: DateTime.formatIso(NOW),
      },
    });
    yield* eventSink.write({
      events: [
        threadCreatedEvent(
          `seed:${input.prefix}:thread`,
          makeThread(input.threadId, NOW, {
            projectId: input.projectId,
            providerInstanceId: input.instanceId,
            modelSelection,
            worktreePath: input.worktreePath,
            branch: input.branch,
            activeProviderThreadId: input.providerThreadId,
          }),
        ),
        providerThreadUpdatedEvent(
          `seed:${input.prefix}:provider-thread`,
          makeProviderThread(input.threadId, input.providerThreadId, NOW, {
            driver: DRIVER,
            providerInstanceId: input.instanceId,
            providerSessionId: input.providerSessionId,
            nativeThreadRef: {
              driver: DRIVER,
              nativeId: `${input.prefix}-native-thread`,
              strength: "strong",
            },
          }),
        ),
        checkpointScopeCreatedEvent(`seed:${input.prefix}:scope`, scope),
        checkpointCapturedEvent(
          `seed:${input.prefix}:checkpoint`,
          makeCheckpoint(input.threadId, input.scopeId, 0, NOW, {
            id: input.checkpointId,
            nodeId,
            ref: baselineRef,
          }),
        ),
        runEvent(
          `seed:${input.prefix}:run`,
          "run.created",
          makeRun(input.threadId, RunId.make("later-run"), NOW, {
            ordinal: 1,
            providerInstanceId: input.instanceId,
            modelSelection,
            providerThreadId: input.providerThreadId,
          }),
        ),
      ],
    });
  });

it.effect.each([
  "nested",
  "ancestor",
  "provider",
  "sibling",
  "shared-provider",
  "conversation",
] as const)("preserves overlapping workspace files, owner=%s", (owner) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-" }),
    );
    const repoDir = path.join(parent, "repo");
    const worktreesDir = path.join(parent, "worktrees");
    const cwd = path.join(worktreesDir, "worktree");
    const nested = path.join(cwd, "nested");
    const sibling = path.join(worktreesDir, "worktree2");
    const otherFile = path.join(nested, "other-thread.txt");
    const threadId = ThreadId.make("restore-current");
    const otherId = ThreadId.make("restore-other");
    const projectId = ProjectId.make("restore-project");
    const providerThreadId = ProviderThreadId.make("restore-provider");
    const providerSessionId = ProviderSessionId.make("restore-session");
    const otherProviderThreadId = ProviderThreadId.make("restore-other-provider");
    const otherProviderSessionId = ProviderSessionId.make("restore-other-session");
    const instanceId = ProviderInstanceId.make("restore-instance");
    const checkpointId = CheckpointId.make("restore-checkpoint");
    const scopeId = CheckpointScopeId.make("restore-scope");
    let providerRollbackCalls = 0;
    const otherWorktreePath =
      owner === "ancestor" || owner === "conversation"
        ? worktreesDir
        : owner === "nested"
          ? nested
          : sibling;
    const layerTest = makeRealGitRollbackLayer({
      worktreesDir,
      instanceId,
      // Provider rollback must run before filesystem restore removes the uncommitted marker.
      onRollbackThread: () =>
        Effect.gen(function* () {
          providerRollbackCalls += 1;
          assert.equal(
            yield* fs.readFileString(otherFile).pipe(Effect.orDie),
            "other thread's uncommitted work",
          );
        }),
    });
    const restoreFiles = owner !== "conversation";
    const rejected = !["sibling", "shared-provider", "conversation"].includes(owner);

    yield* Effect.gen(function* () {
      const git = yield* initGitRepo(repoDir, { "README.md": "start\n" });
      yield* fs.makeDirectory(worktreesDir, { recursive: true });
      yield* git("worktree", "add", "-b", "feature", cwd);
      yield* fs.makeDirectory(sibling, { recursive: true });

      yield* seedRealGitRollbackThread({
        prefix: "current",
        threadId,
        projectId,
        workspaceRoot: repoDir,
        instanceId,
        providerThreadId,
        providerSessionId,
        scopeId,
        checkpointId,
        worktreePath: cwd,
        branch: "feature",
      });

      // Write the overlapping uncommitted file after the baseline checkpoint was captured.
      yield* fs.makeDirectory(nested, { recursive: true });
      yield* fs.writeFileString(otherFile, "other thread's uncommitted work");

      const eventSink = yield* EventSink.EventSinkV2;
      yield* eventSink.write({
        events: [
          threadCreatedEvent(
            "seed:other:thread",
            makeThread(otherId, NOW, {
              projectId,
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "test" },
              worktreePath: otherWorktreePath,
              ...(owner === "provider" || owner === "shared-provider"
                ? { activeProviderThreadId: otherProviderThreadId }
                : {}),
            }),
          ),
          ...(owner === "provider" || owner === "shared-provider"
            ? ([
                {
                  id: EventId.make("seed:other:provider-session"),
                  type: "provider-session.attached",
                  threadId: otherId,
                  occurredAt: NOW,
                  payload: makeProviderSession(otherProviderSessionId, NOW, {
                    driver: DRIVER,
                    providerInstanceId: instanceId,
                    status: "running",
                    cwd: owner === "shared-provider" ? cwd : nested,
                    model: "test",
                    capabilities: {
                      ...CodexProviderCapabilities,
                      sessions: {
                        ...CodexProviderCapabilities.sessions,
                        supportsMultipleProviderThreadsPerSession: owner === "shared-provider",
                      },
                    },
                  }),
                },
                providerThreadUpdatedEvent(
                  "seed:other:provider-thread",
                  makeProviderThread(otherId, otherProviderThreadId, NOW, {
                    driver: DRIVER,
                    providerInstanceId: instanceId,
                    providerSessionId: otherProviderSessionId,
                    nativeThreadRef: {
                      driver: DRIVER,
                      nativeId: "restore-other-native-thread",
                      strength: "strong",
                    },
                  }),
                ),
              ] as const)
            : []),
        ],
      });

      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      if (rejected) {
        const error = yield* service
          .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles })
          .pipe(Effect.flip);
        assert.equal(error.reason, "file-restore-refused");
        assert.match(
          error.message,
          /File restore requires (an isolated worktree|isolated worktrees)/,
        );
        assert.equal(CheckpointRollbackService.rollbackFailureClientMessage(error), error.message);
        assert.equal(providerRollbackCalls, 0);
        assert.equal(yield* fs.readFileString(otherFile), "other thread's uncommitted work");
      } else {
        yield* service.execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles });
        assert.equal(providerRollbackCalls, 1);
        assert.equal(yield* fs.exists(otherFile), !restoreFiles);
      }
    }).pipe(Effect.provide(layerTest));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "ends work an earlier rewind kept", kept: true, rollbacks: 1 },
  { name: "leaves work no rewind kept running", kept: false, rollbacks: 0 },
])("restoring files with no run to discard $name", ({ kept, rollbacks }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-kept-" }),
    );
    const repoDir = path.join(parent, "repo");
    const worktreesDir = path.join(parent, "worktrees");
    const worktreePath = path.join(worktreesDir, "worktree");
    const readme = path.join(worktreePath, "README.md");
    const threadId = ThreadId.make("restore-kept");
    const providerThreadId = ProviderThreadId.make("restore-provider");
    const providerSessionId = ProviderSessionId.make("restore-session");
    const instanceId = ProviderInstanceId.make("restore-instance");
    const checkpointId = CheckpointId.make("restore-checkpoint");
    const scopeId = CheckpointScopeId.make("restore-scope");
    let providerRollbackCalls = 0;

    yield* Effect.gen(function* () {
      const git = yield* initGitRepo(repoDir, { "README.md": "start\n" });
      yield* fs.makeDirectory(worktreesDir, { recursive: true });
      yield* git("worktree", "add", "-b", "feature", worktreePath);
      yield* seedRealGitRollbackThread({
        prefix: "kept",
        threadId,
        projectId: ProjectId.make("restore-project"),
        workspaceRoot: repoDir,
        instanceId,
        providerThreadId,
        providerSessionId,
        scopeId,
        checkpointId,
        worktreePath,
        branch: "feature",
      });
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          runEvent(
            "seed:kept:run-discarded",
            "run.updated",
            makeRun(threadId, RunId.make("later-run"), NOW, {
              ordinal: 1,
              status: "rolled_back",
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "test" },
              providerThreadId,
            }),
          ),
          providerThreadUpdatedEvent(
            "seed:kept:provider-thread-working",
            makeProviderThread(threadId, providerThreadId, NOW, {
              driver: DRIVER,
              providerInstanceId: instanceId,
              providerSessionId,
              nativeThreadRef: {
                driver: DRIVER,
                nativeId: "kept-native-thread",
                strength: "strong",
              },
              pendingBackgroundTasks: [{ taskId: "review", kind: "subagent" }],
              ...(kept ? { rollbackKeptBackgroundWork: true } : {}),
            }),
          ),
        ],
      });
      yield* fs.writeFileString(readme, "dirty\n");

      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      yield* service.execute({
        threadId,
        providerThreadId,
        checkpointId,
        scopeId,
        restoreFiles: true,
      });
      assert.equal(providerRollbackCalls, rollbacks);
      assert.equal(yield* fs.readFileString(readme), "start\n");
    }).pipe(
      Effect.provide(
        makeRealGitRollbackLayer({
          worktreesDir,
          instanceId,
          onRollbackThread: () =>
            Effect.sync(() => {
              providerRollbackCalls += 1;
            }),
        }),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  // A thread's own nested members never conflict with each other.
  { owner: "none", nested: true, shared: [] },
  { owner: "extra-directory", nested: false, shared: ["lib"] },
  { owner: "root-folder", nested: false, shared: ["lib"] },
  { owner: "member", nested: false, shared: ["app"] },
  // Where the other thread's runs checkpoint.
  { owner: "scope-part", nested: false, shared: ["lib"] },
  // lib is restored in place, outside the thread's own worktrees.
  { owner: "foreign-part", nested: false, shared: ["lib"] },
  // Windows paths name one place however they are cased.
  { owner: "case", nested: false, shared: [] },
] as const)(
  "restores only parts no other thread reaches, owner=$owner",
  ({ owner, nested, shared }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-parts-" });
      const session = path.join(parent, "session");
      const app = path.join(session, "app");
      const lib = nested ? path.join(app, "lib") : path.join(session, "lib");
      const otherRoot = path.join(parent, "other-source");
      const otherWorktree = path.join(parent, "other-worktree");
      for (const directory of [app, lib, path.join(lib, "sub"), otherRoot, otherWorktree]) {
        yield* fs.makeDirectory(directory, { recursive: true });
      }
      const projectId = ProjectId.make("restore-parts-project");
      const otherId = ThreadId.make("restore-parts-other");
      const member = (worktree: string) => ({
        repositoryRoot: path.join(parent, "source", path.basename(worktree)),
        path: worktree,
        branch: "feature",
      });
      const otherThread = {
        id: otherId,
        projectId,
        deletedAt: null,
        worktreePath: owner === "root-folder" ? null : otherWorktree,
        ...(owner === "member" ? { worktrees: [member(app)] } : {}),
        ...(owner === "root-folder"
          ? {
              workspaceFolders: [
                { path: otherRoot, name: "other", label: "other" },
                { path: path.join(lib, "sub"), name: "sub", label: "sub" },
              ],
            }
          : {}),
      };
      const projections = ProjectionStore.ProjectionStoreV2.of({
        getRestoreIsolationThreads: () =>
          Effect.succeed({
            threads: ["none", "foreign-part", "case"].includes(owner) ? [] : [otherThread],
            peers: [],
          }),
        getCheckpointScopeCwds: () =>
          Effect.succeed(
            new Map([
              [
                otherThread.id,
                [{ cwd: otherWorktree }, ...(owner === "scope-part" ? [{ cwd: lib }] : [])],
              ],
            ]),
          ),
        getLiveSessionCwds: () =>
          Effect.succeed(
            new Map([
              [
                otherThread.id,
                owner === "extra-directory"
                  ? [{ cwd: otherWorktree }, { cwd: path.join(lib, "sub") }]
                  : [],
              ],
            ]),
          ),
      } as never);
      const refusal = yield* restoreIsolationRefusal(
        {
          id: ThreadId.make("restore-parts-current"),
          worktreePath: app,
          worktrees:
            owner === "foreign-part"
              ? [member(app)]
              : [
                  member(app),
                  member(owner === "case" && isWindowsAbsolutePath(lib) ? lib.toUpperCase() : lib),
                ],
        },
        [
          { cwd: app, folders: [{ folderPath: "/source/app", label: "app", relativePath: "" }] },
          { cwd: lib, folders: [{ folderPath: "/source/lib", label: "lib", relativePath: "" }] },
        ],
        {
          fileSystem: fs,
          path,
          projections,
          projects: ProjectStore.ProjectStoreV2.of({
            get: () => Effect.succeedSome({ workspaceRoot: otherRoot } as never),
          } as never),
        },
      );
      assert.deepStrictEqual(
        refusal,
        shared.length === 0 ? undefined : { reason: "shared", folders: shared },
      );
      if (refusal !== undefined) {
        assert.equal(
          fileRestoreRefusalMessage(refusal),
          `File restore requires isolated worktrees. ${shared.join(", ")} may contain changes from another thread or a side chat. Rewind the conversation without restoring files instead, or delete side chats you no longer need.`,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])("lets rollback recreate removed worktrees, set=%s", (set) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-removed-" });
    const worktreePath = path.join(parent, "app");
    const libPath = path.join(parent, "lib");
    const refusal = yield* restoreIsolationRefusal(
      {
        id: ThreadId.make("restore-removed"),
        worktreePath,
        ...(set
          ? {
              worktrees: [
                {
                  repositoryRoot: path.join(parent, "source-app"),
                  path: worktreePath,
                  branch: "feature",
                },
                {
                  repositoryRoot: path.join(parent, "source-lib"),
                  path: libPath,
                  branch: "feature",
                },
              ],
            }
          : {}),
      },
      [{ cwd: worktreePath, folders: [] }, ...(set ? [{ cwd: libPath, folders: [] }] : [])],
      {
        fileSystem,
        path,
        projections: {
          getRestoreIsolationThreads: () => Effect.succeed({ threads: [], peers: [] }),
          getCheckpointScopeCwds: () => Effect.succeed(new Map()),
          getLiveSessionCwds: () => Effect.succeed(new Map()),
        } as never,
        projects: {} as never,
      },
    );
    assert.isUndefined(refusal);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses a single-folder checkpoint in a multi-folder scope", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-before-move-" });
    const thread = { id: ThreadId.make("restore-before-move"), worktreePath: cwd };
    const now = yield* DateTime.now;
    const scope = {
      id: CheckpointScopeId.make("restore-before-move-scope"),
      threadId: thread.id,
      runId: null,
      nodeId: NodeId.make("restore-before-move-node"),
      parentScopeId: null,
      providerThreadId: null,
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd,
      parts: ["app", "lib"].map((label) => ({
        key: label,
        cwd: label === "app" ? cwd : path.join(cwd, label),
        vcs: "git" as const,
        pathspecs: ["."],
        folders: [{ folderPath: path.join(cwd, label), relativePath: "", label }],
      })),
      createdAt: now,
    } satisfies OrchestrationV2CheckpointScope;
    const checkpoint = {
      id: CheckpointId.make("restore-before-move-checkpoint"),
      threadId: thread.id,
      scopeId: scope.id,
      runId: null,
      nodeId: scope.nodeId,
      parentCheckpointId: null,
      ordinalWithinScope: 0,
      appRunOrdinal: null,
      ref: CheckpointRef.make("refs/t3/checkpoint/before-move"),
      status: "ready",
      files: [],
      capturedAt: now,
    } satisfies OrchestrationV2Checkpoint;
    const refusal = yield* fileRestoreRefusal(thread, scope, checkpoint, {
      fileSystem,
      path,
      projects: {} as never,
      projections: {
        getRestoreIsolationThreads: () => Effect.succeed({ threads: [], peers: [] }),
        getCheckpointScopeCwds: () => Effect.succeed(new Map()),
        getLiveSessionCwds: () => Effect.succeed(new Map()),
      } as never,
      checkpoints: { preflightRestore: () => Effect.undefined },
    });
    assert.deepEqual(refusal, { reason: "not-ready", folders: ["app", "lib"] });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("checks removed members' refs at their sources only during admission", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-admission-" });
    const members = ["app", "lib"].map((name) => ({
      repositoryRoot: path.join(parent, `source-${name}`),
      path: path.join(parent, name),
      branch: "feature",
    }));
    const parts = members.map((member, index) => ({
      key: String(index),
      cwd: member.path,
      vcs: "git" as const,
      pathspecs: ["."],
      folders: [{ folderPath: member.repositoryRoot, relativePath: "", label: String(index) }],
      ref: CheckpointRef.make(`refs/t3/checkpoint/${index}`),
      status: "ready" as const,
    }));
    const checked: string[][] = [];
    const dependencies = {
      fileSystem,
      path,
      projections: {
        getRestoreIsolationThreads: () => Effect.succeed({ threads: [], peers: [] }),
        getCheckpointScopeCwds: () => Effect.succeed(new Map()),
        getLiveSessionCwds: () => Effect.succeed(new Map()),
      } as never,
      projects: {} as never,
      checkpoints: {
        preflightRestore: ({
          checkpoint,
        }: {
          checkpoint: Pick<OrchestrationV2Checkpoint, "parts">;
        }) => {
          const locations = checkpoint.parts!.map((part) => part.cwd);
          checked.push(locations);
          return Effect.succeed(
            locations.every((cwd) => members.some((member) => member.repositoryRoot === cwd))
              ? undefined
              : { reason: "missing-checkout" as const, folders: ["0", "1"] },
          );
        },
      },
    };
    const thread = {
      id: ThreadId.make("restore-admission"),
      worktreePath: members[0]!.path,
      worktrees: members,
    };
    const scope = { cwd: members[0]!.path } as OrchestrationV2CheckpointScope;
    const checkpoint = {
      id: CheckpointId.make("restore-admission-checkpoint"),
      threadId: thread.id,
      scopeId: CheckpointScopeId.make("restore-admission-scope"),
      runId: null,
      nodeId: NodeId.make("restore-admission-node"),
      parentCheckpointId: null,
      ordinalWithinScope: 0,
      appRunOrdinal: null,
      ref: parts[0]!.ref,
      status: "ready",
      files: [],
      parts,
      capturedAt: yield* DateTime.now,
    } satisfies OrchestrationV2Checkpoint;
    assert.isUndefined(yield* fileRestoreRefusal(thread, scope, checkpoint, dependencies));
    assert.deepEqual(checked, [
      members.map((member) => member.path),
      members.map((member) => member.repositoryRoot),
    ]);
    checked.length = 0;
    assert.equal(
      (yield* fileRestoreRefusal(thread, scope, checkpoint, {
        ...dependencies,
        allowMissingWorktrees: false,
      }))?.reason,
      "missing-checkout",
    );
    assert.deepEqual(checked, [members.map((member) => member.path)]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "checks a removed singular worktree's refs using its frozen binding: %s",
  (frozen) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-frozen-" });
      const original = path.join(parent, "original");
      const relinked = path.join(parent, "relinked");
      const cwd = path.join(parent, "removed-worktree");
      const thread = { id: ThreadId.make("restore-frozen"), worktreePath: cwd };
      const scope = { cwd } as OrchestrationV2CheckpointScope;
      const checkpoint = {
        ref: CheckpointRef.make("refs/t3/checkpoint/frozen"),
      } as OrchestrationV2Checkpoint;
      const checked: string[][] = [];
      const refusal = yield* fileRestoreRefusal(thread, scope, checkpoint, {
        fileSystem,
        path,
        projects: { get: () => Effect.succeedSome({ workspaceRoot: relinked }) } as never,
        projections: {
          getThread: () =>
            Effect.succeed({
              projectId: ProjectId.make("restore-frozen-project"),
              ...(frozen ? { workspaceFolders: [{ path: original, label: "original" }] } : {}),
            }),
          getRestoreIsolationThreads: () => Effect.succeed({ threads: [], peers: [] }),
          getCheckpointScopeCwds: () => Effect.succeed(new Map()),
          getLiveSessionCwds: () => Effect.succeed(new Map()),
        } as never,
        checkpoints: {
          preflightRestore: ({ checkpoint }) => {
            const locations = checkpoint.parts?.map((part) => part.cwd) ?? [cwd];
            checked.push(locations);
            return Effect.succeed(
              locations[0] === (frozen ? original : relinked)
                ? undefined
                : { reason: "missing-checkout" as const, folders: [] },
            );
          },
        },
      });
      assert.isUndefined(refusal);
      assert.deepEqual(checked, [[cwd], [frozen ? original : relinked]]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("counts a task folder's repository worktrees as part of what a restore changes", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-task-folder-" }),
    );
    // The worktrees directory is reached through a symlink; the other thread holds the real path.
    const real = path.join(parent, "real", "task");
    const named = path.join(parent, "linked", "task");
    yield* fileSystem.makeDirectory(path.join(real, "shop"), { recursive: true });
    yield* fileSystem.makeDirectory(path.join(real, "web"));
    yield* fileSystem.symlink(path.join(parent, "real"), path.join(parent, "linked"));
    const worktreePath = path.join(named, "shop");
    const otherId = ThreadId.make("restore-task-folder-other");
    yield* projections.apply(
      threadCreatedEvent(
        "seed:task-folder:other",
        makeThread(otherId, NOW, {
          projectId: ProjectId.make("restore-project"),
          worktreePath: path.join(real, "web"),
        }),
      ),
    );
    const isolated = (repositories: ReadonlyArray<string>) =>
      checkIsolated(
        { id: ThreadId.make("restore-task-folder"), worktreePath },
        { cwd: path.join(real, "shop") },
        {
          repositories: repositories.map((folder) => ({
            repositoryPath: "/tracked/web",
            worktreePath: folder,
            name: "web",
          })),
        },
      );

    assert.isTrue(yield* isolated([]));
    assert.isFalse(yield* isolated([path.join(named, "web")]));
  }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect("counts another thread's checkpoint scope folders as shared", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-scope-cwd-" }),
    );
    const restored = path.join(parent, "restored");
    const otherWorktree = path.join(parent, "other");
    yield* fileSystem.makeDirectory(restored);
    yield* fileSystem.makeDirectory(otherWorktree);
    const otherId = ThreadId.make("restore-scope-cwd-other");
    yield* projections.apply(
      threadCreatedEvent(
        "seed:scope-cwd:other",
        makeThread(otherId, NOW, {
          projectId: ProjectId.make("restore-project"),
          worktreePath: otherWorktree,
          // Archived threads keep their checkouts, so their folders still count.
          archivedAt: NOW,
        }),
      ),
    );
    const check = checkIsolated(
      { id: ThreadId.make("restore-scope-cwd"), worktreePath: restored },
      { cwd: restored },
    );

    assert.isTrue(yield* check);
    yield* projections.apply(
      checkpointScopeCreatedEvent(
        "seed:scope-cwd:other:scope",
        makeCheckpointScope(otherId, CheckpointScopeId.make("restore-scope-cwd-other"), NOW, {
          cwd: restored,
        }),
      ),
    );
    assert.isFalse(yield* check);
  }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect("reads other threads' folders in bulk for restore checks", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-bulk-" }),
    );
    const at = (name: string) => path.join(parent, name);
    const names = ["scope-part", "extra-directory", "member", "root-folder"];
    for (const name of names) yield* fileSystem.makeDirectory(at(name));
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projectId = ProjectId.make("restore-bulk-project");
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make("seed:bulk:project"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(NOW),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Restore Project",
        workspaceRoot: at("project"),
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(NOW),
        updatedAt: DateTime.formatIso(NOW),
      },
    });
    yield* projections.apply(
      threadCreatedEvent(
        "seed:bulk:root",
        makeThread(ThreadId.make("restore-bulk-root"), NOW, {
          projectId,
          worktreePath: null,
          workspaceFolders: [
            { path: at("project"), name: "project", label: "project" },
            { path: at("root-folder"), name: "root-folder", label: "root-folder" },
          ],
        }),
      ),
    );
    const otherId = ThreadId.make("restore-bulk-other");
    yield* projections.apply(
      threadCreatedEvent(
        "seed:bulk:other",
        makeThread(otherId, NOW, {
          projectId: ProjectId.make("restore-project"),
          worktreePath: at("other"),
          worktrees: [{ repositoryRoot: at("source"), path: at("member"), branch: "feature" }],
        }),
      ),
    );
    yield* projections.apply(
      checkpointScopeCreatedEvent(
        "seed:bulk:scope",
        makeCheckpointScope(otherId, CheckpointScopeId.make("restore-bulk-scope"), NOW, {
          cwd: at("other"),
          parts: [{ key: "lib", cwd: at("scope-part"), vcs: "git", pathspecs: ["."], folders: [] }],
        }),
      ),
    );
    yield* projections.apply({
      id: EventId.make("seed:bulk:session"),
      type: "provider-session.attached",
      threadId: otherId,
      occurredAt: NOW,
      payload: makeProviderSession(ProviderSessionId.make("restore-bulk-session"), NOW, {
        driver: DRIVER,
        providerInstanceId: ProviderInstanceId.make("restore-instance"),
        status: "running",
        cwd: at("other"),
        additionalDirectories: [at("extra-directory")],
        capabilities: {
          ...CodexProviderCapabilities,
          sessions: {
            ...CodexProviderCapabilities.sessions,
            supportsMultipleProviderThreadsPerSession: false,
          },
        },
      }),
    });
    const oldPart = {
      key: "history",
      cwd: at("history"),
      vcs: "git" as const,
      pathspecs: ["."],
      folders: [],
      ref: CheckpointRef.make("refs/t3/test/history"),
      status: "ready" as const,
    };
    yield* projections.apply(
      checkpointCapturedEvent(
        "seed:bulk:checkpoint",
        makeCheckpoint(otherId, CheckpointScopeId.make("restore-bulk-scope"), 0, NOW, {
          parts: [oldPart],
        }),
      ),
    );
    const perThreadRead = () => Effect.die("restore checks must not read threads one by one");
    // Folders only an old checkpoint names are history: a later thread may own them now.
    for (const name of [...names, "history", "free"]) {
      const isolated = yield* isCheckpointRestoreIsolated(
        { id: ThreadId.make("restore-bulk"), worktreePath: at(name) },
        { cwd: at(name) },
        null,
        {
          fileSystem,
          path,
          projects,
          projections: {
            ...projections,
            getThread: perThreadRead,
            getCheckpointContext: perThreadRead,
            getThreadProviderContext: perThreadRead,
          },
        },
      );
      assert.equal(isolated, !names.includes(name), name);
    }
  }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect("builds full thread shells only for threads in the restored worktree", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-shells-" }),
    );
    const worktreePath = path.join(parent, "restored");
    yield* fileSystem.makeDirectory(worktreePath);
    const parentId = ThreadId.make("restore-shells-parent");
    yield* projections.apply(
      threadCreatedEvent(
        "seed:shells:side-chat",
        makeThread(ThreadId.make("restore-shells-side-chat"), NOW, {
          projectId: ProjectId.make("restore-project"),
          worktreePath,
          lineage: {
            parentThreadId: parentId,
            relationshipToParent: "fork",
            rootThreadId: parentId,
            sideChat: true,
          },
        }),
      ),
    );
    for (const [index, archived] of [false, false, true].entries()) {
      yield* projections.apply(
        threadCreatedEvent(
          `seed:shells:other:${index}`,
          makeThread(ThreadId.make(`restore-shells-other-${index}`), NOW, {
            projectId: ProjectId.make("restore-project"),
            worktreePath: path.join(parent, `other-${index}`),
            archivedAt: archived ? NOW : null,
          }),
        ),
      );
    }
    let shellsBuilt = 0;
    const isolated = yield* isCheckpointRestoreIsolated(
      { id: parentId, worktreePath },
      { cwd: worktreePath },
      null,
      {
        fileSystem,
        path,
        projects: yield* ProjectStore.ProjectStoreV2,
        projections: {
          ...projections,
          getShellSnapshot: (options) =>
            projections.getShellSnapshot(options).pipe(
              Effect.tap((snapshot) =>
                Effect.sync(() => {
                  shellsBuilt += snapshot.threads.length + snapshot.archivedThreads.length;
                }),
              ),
            ),
          getRestoreIsolationThreads: (threadId, peerPath) =>
            projections.getRestoreIsolationThreads(threadId, peerPath).pipe(
              Effect.tap(({ peers }) =>
                Effect.sync(() => {
                  shellsBuilt += peers.length;
                }),
              ),
            ),
        },
      },
    );
    assert.isTrue(isolated);
    assert.equal(shellsBuilt, 1, "full shells built for threads outside the restored worktree");
  }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect.each([
  { sideChat: "answering questions", running: false, toolItems: 0, isolated: true },
  { sideChat: "running", running: true, toolItems: 0, isolated: false },
  { sideChat: "after running tools", running: false, toolItems: 1, isolated: false },
] as const)(
  "a side chat $sideChat shares the parent's worktree: $isolated",
  ({ running, toolItems, isolated }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const worktreePath = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-v2-restore-side-chat-",
      });
      const parentId = ThreadId.make("restore-side-chat-parent");
      const sideChatId = ThreadId.make("restore-side-chat");
      yield* projections.apply(
        threadCreatedEvent(
          "seed:side-chat:thread",
          makeThread(sideChatId, NOW, {
            projectId: ProjectId.make("restore-project"),
            worktreePath,
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "fork",
              rootThreadId: parentId,
              sideChat: true,
            },
          }),
        ),
      );
      if (running) {
        yield* projections.apply(
          runEvent(
            "seed:side-chat:run",
            "run.created",
            makeRun(sideChatId, RunId.make("side-chat-run"), NOW, { status: "running" }),
          ),
        );
      }
      for (let index = 0; index < toolItems; index++) {
        yield* projections.apply(
          turnItemUpdatedEvent(`seed:side-chat:tool:${index}`, {
            id: TurnItemId.make(`side-chat-tool-${index}`),
            type: "command_execution",
            threadId: sideChatId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index + 1,
            status: "completed",
            title: null,
            input: "ls",
            startedAt: NOW,
            completedAt: NOW,
            updatedAt: NOW,
          }),
        );
      }
      const result = yield* checkIsolated({ id: parentId, worktreePath }, { cwd: worktreePath });
      assert.equal(result, isolated);
    }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect.each([
  { name: "completed child", isolated: true },
  { name: "completed native child", isolated: true },
  { name: "interrupted native child", isolated: true },
  { name: "interrupted child with running file change", isolated: false },
  { name: "native child with provider background task", isolated: false },
  { name: "native child with parent background task", isolated: false },
  { name: "native child with another provider parent task", isolated: true },
  { name: "missing task record", isolated: false },
  { name: "completed child with pending task", isolated: false },
  { name: "grandchild through fork", isolated: false },
  { name: "completed grandchild", isolated: true },
  { name: "unrelated child", isolated: false },
  { name: "running child", isolated: false },
  { name: "held queue", isolated: false },
  { name: "failed child", isolated: false },
] as const)("parent file restore with $name: $isolated", ({ name, isolated }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const worktreePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-child-" });
    const projectId = ProjectId.make("restore-project");
    const parentId = ThreadId.make("restore-parent");
    const childId = ThreadId.make("restore-child");
    const ancestorId = ThreadId.make("restore-ancestor");
    const childTaskNodeId = NodeId.make("child-task");
    const ancestorTaskNodeId = NodeId.make("ancestor-task");
    const isNative = name.includes("native child");
    const hasAncestor = name === "completed grandchild" || name === "grandchild through fork";
    const childParentId = hasAncestor
      ? ancestorId
      : name === "unrelated child"
        ? ThreadId.make("another-parent")
        : parentId;

    yield* projections.apply(
      threadCreatedEvent("seed:parent", makeThread(parentId, NOW, { projectId, worktreePath })),
    );
    if (hasAncestor) {
      yield* projections.apply(
        threadCreatedEvent(
          "seed:ancestor",
          makeThread(ancestorId, NOW, {
            projectId,
            worktreePath,
            creationSource: "mcp",
            forkedFrom: { type: "node", nodeId: ancestorTaskNodeId },
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: name === "grandchild through fork" ? "fork" : "subagent",
              rootThreadId: parentId,
            },
          }),
        ),
      );
      yield* projections.apply(
        runEvent(
          "seed:ancestor:run",
          "run.created",
          makeRun(ancestorId, RunId.make("ancestor-run"), NOW, { status: "completed" }),
        ),
      );
      yield* projections.apply(
        subagentUpdatedEvent(
          "seed:parent:ancestor-task",
          makeSubagentRecord(parentId, ancestorTaskNodeId, ancestorId),
        ),
      );
    }

    yield* projections.apply(
      threadCreatedEvent(
        "seed:child",
        makeThread(childId, NOW, {
          projectId,
          worktreePath,
          creationSource: isNative ? "provider" : "mcp",
          forkedFrom: { type: "node", nodeId: childTaskNodeId },
          lineage: {
            parentThreadId: childParentId,
            relationshipToParent: "subagent",
            rootThreadId: parentId,
          },
        }),
      ),
    );
    if (!isNative) {
      const childRunStatus =
        name === "running child"
          ? "running"
          : name === "failed child"
            ? "failed"
            : name === "interrupted child with running file change"
              ? "interrupted"
              : "completed";
      yield* projections.apply(
        runEvent(
          "seed:child:run",
          "run.created",
          makeRun(childId, RunId.make("child-run"), NOW, { status: childRunStatus }),
        ),
      );
      if (name === "held queue") {
        yield* projections.apply(
          runEvent(
            "seed:child:queued-run",
            "run.created",
            makeRun(childId, RunId.make("child-run-queued"), NOW, {
              ordinal: 2,
              status: "queued",
            }),
          ),
        );
      }
    }
    if (name !== "missing task record") {
      yield* projections.apply(
        subagentUpdatedEvent(
          "seed:child:task",
          makeSubagentRecord(childParentId, childTaskNodeId, childId, {
            origin: isNative ? "provider_native" : "app_owned",
            status:
              name === "completed child with pending task"
                ? "running"
                : name.startsWith("interrupted")
                  ? "interrupted"
                  : "completed",
          }),
        ),
      );
    }
    if (name === "interrupted child with running file change") {
      yield* projections.apply(
        turnItemUpdatedEvent("seed:child:file-change", {
          id: TurnItemId.make("child-file-change"),
          type: "file_change",
          threadId: childId,
          runId: RunId.make("child-run"),
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          fileName: TrimmedNonEmptyString.make("src/app.ts"),
          startedAt: NOW,
          completedAt: null,
          updatedAt: NOW,
        }),
      );
    }
    if (name === "native child with provider background task") {
      yield* projections.apply(
        providerThreadUpdatedEvent(
          "seed:child:provider-thread",
          makeProviderThread(childId, ProviderThreadId.make("child-provider-thread"), NOW, {
            providerInstanceId: ProviderInstanceId.make("claude"),
            pendingBackgroundTasks: [{ taskId: "background", kind: "command" }],
          }),
        ),
      );
    }
    if (
      name === "native child with parent background task" ||
      name === "native child with another provider parent task"
    ) {
      yield* projections.apply(
        providerThreadUpdatedEvent(
          "seed:parent:provider-thread",
          makeProviderThread(parentId, ProviderThreadId.make("parent-provider-thread"), NOW, {
            providerInstanceId: ProviderInstanceId.make(
              name === "native child with another provider parent task"
                ? "other-provider"
                : "claude",
            ),
            pendingBackgroundTasks: [{ taskId: "background", kind: "command" }],
          }),
        ),
      );
    }

    const result = yield* checkIsolated({ id: parentId, worktreePath }, { cwd: worktreePath });
    assert.equal(result, isolated);
  }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect(
  "keeps ignored files when a file rewind recreates a worktree that lost its checkout",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-leftover-" }),
      );
      const repoDir = path.join(parent, "repo");
      const worktreesDir = path.join(parent, "worktrees");
      const worktreePath = path.join(worktreesDir, "repo", "feature");
      const threadId = ThreadId.make("restore-leftover");
      const projectId = ProjectId.make("restore-project");
      const providerThreadId = ProviderThreadId.make("restore-provider");
      const providerSessionId = ProviderSessionId.make("restore-session");
      const instanceId = ProviderInstanceId.make("restore-instance");
      const checkpointId = CheckpointId.make("restore-checkpoint");
      const scopeId = CheckpointScopeId.make("restore-scope");
      const layerTest = makeRealGitRollbackLayer({ worktreesDir, instanceId });

      yield* Effect.gen(function* () {
        const git = yield* initGitRepo(repoDir, {
          ".gitignore": ".env.local\n",
          "README.md": "start\n",
        });
        yield* fs.makeDirectory(path.dirname(worktreePath), { recursive: true });
        yield* git("worktree", "add", "-b", "feature", worktreePath);

        // Give the captured checkpoint content distinct from the branch tip to prove restore ran.
        yield* fs.writeFileString(path.join(worktreePath, "README.md"), "checkpoint\n");
        yield* seedRealGitRollbackThread({
          prefix: "leftover",
          threadId,
          projectId,
          workspaceRoot: repoDir,
          instanceId,
          providerThreadId,
          providerSessionId,
          scopeId,
          checkpointId,
          worktreePath,
          branch: "feature",
        });

        // The removal that stopped partway took `.git`; the ignored file is still there.
        yield* fs.writeFileString(path.join(worktreePath, "README.md"), "dirty\n");
        yield* fs.remove(path.join(worktreePath, ".git"), { recursive: true, force: true });
        yield* fs.writeFileString(path.join(worktreePath, ".env.local"), "SECRET=1\n");

        const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        yield* service.execute({
          threadId,
          providerThreadId,
          checkpointId,
          scopeId,
          restoreFiles: true,
        });
        assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
        assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env.local")), "SECRET=1\n");
        assert.equal(
          yield* fs.readFileString(path.join(worktreePath, "README.md")),
          "checkpoint\n",
        );
      }).pipe(Effect.provide(layerTest));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { mode: "missing-ref", restoreFiles: true },
  { mode: "index-lock", restoreFiles: true },
  { mode: "conversation-only", restoreFiles: false },
] as const)(
  "validates restore preconditions before provider rollback, mode=$mode",
  ({ mode, restoreFiles }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: `t3-v2-restore-${mode}-` }),
      );
      const repoDir = path.join(parent, "repo");
      const worktreesDir = path.join(parent, "worktrees");
      const worktreePath = path.join(worktreesDir, "worktree");
      const readme = path.join(worktreePath, "README.md");
      const threadId = ThreadId.make(`restore-${mode}`);
      const providerThreadId = ProviderThreadId.make("restore-provider");
      const instanceId = ProviderInstanceId.make("restore-instance");
      const checkpointId = CheckpointId.make("restore-checkpoint");
      const scopeId = CheckpointScopeId.make("restore-scope");
      let providerRollbackCalls = 0;

      yield* Effect.gen(function* () {
        const git = yield* initGitRepo(repoDir, { "README.md": "start\n" });
        yield* fs.makeDirectory(worktreesDir, { recursive: true });
        yield* git("worktree", "add", "-b", "feature", worktreePath);
        yield* seedRealGitRollbackThread({
          prefix: mode,
          threadId,
          projectId: ProjectId.make("restore-project"),
          workspaceRoot: repoDir,
          instanceId,
          providerThreadId,
          providerSessionId: ProviderSessionId.make("restore-session"),
          scopeId,
          checkpointId,
          worktreePath,
          branch: "feature",
        });

        const baselineRef = yield* CheckpointService.checkpointRefForScopeOrdinal({
          scopeId,
          ordinalWithinScope: 0,
        });
        if (mode === "missing-ref" || mode === "conversation-only") {
          yield* git("update-ref", "-d", baselineRef);
        }
        let indexLockPath: string | undefined;
        if (mode === "index-lock" || mode === "conversation-only") {
          indexLockPath = path.join(repoDir, ".git", "worktrees", "worktree", "index.lock");
          yield* fs.writeFileString(indexLockPath, "locked");
        }
        yield* fs.writeFileString(readme, "dirty\n");

        const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        const input = { threadId, providerThreadId, checkpointId, scopeId, restoreFiles };
        if (!restoreFiles) {
          yield* service.execute(input);
          assert.equal(providerRollbackCalls, 1);
          assert.equal(yield* fs.readFileString(readme), "dirty\n");
          return;
        }

        const error = yield* service.execute(input).pipe(Effect.flip);
        const message = CheckpointRollbackService.rollbackFailureClientMessage(error);
        if (mode === "index-lock") {
          assert.equal(error.reason, "unexpected-failure");
          assert.equal(message, VcsProcess.GIT_INDEX_LOCKED_DETAIL);
        } else {
          assert.equal(error.reason, "file-restore-refused");
          assert.include(message, "That checkpoint is no longer available.");
        }
        assert.equal(providerRollbackCalls, 0);
        assert.equal(yield* fs.readFileString(readme), "dirty\n");

        if (indexLockPath !== undefined) {
          yield* fs.remove(indexLockPath, { force: true });
          yield* service.execute(input);
          assert.equal(providerRollbackCalls, 1);
          assert.equal(yield* fs.readFileString(readme), "start\n");
        }
      }).pipe(
        Effect.provide(
          makeRealGitRollbackLayer({
            worktreesDir,
            instanceId,
            onRollbackThread: () =>
              Effect.sync(() => {
                providerRollbackCalls += 1;
              }),
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
