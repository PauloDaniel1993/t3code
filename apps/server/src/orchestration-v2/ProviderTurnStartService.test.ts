import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import type { ProjectSetupScriptRunnerInput } from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as WorkspaceFolderResolver from "../project/WorkspaceFolderResolver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as WorktreeRestore from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { withCheckpointRestoreReservation } from "../workspace/workspaceLease.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { makeManagedWorktreeRecreation } from "./managedWorktreeRecreation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { layerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
);

const layerWorkspace = Layer.merge(
  WorktreeRestore.layerThreadWorktreeRestore,
  WorkspaceFolders.layer,
).pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService.pipe(Layer.provide(layerProjectMetadata))),
  Layer.provide(
    TaskFolders.layer.pipe(
      Layer.provide(Layer.merge(ProjectionStore.layer, LayoutCommandApprovals.layer)),
      Layer.provide(ManagedPolicy.layerTest()),
    ),
  ),
  Layer.provide(WorkspaceFolderResolver.layer),
  Layer.provideMerge(Layer.merge(ProjectStore.layer, TaskFolderStore.layer)),
  Layer.provideMerge(layerRealGit),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

const fixture = Effect.fn("TurnStartWorkspace.fixture")(function* (tracked = false) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir, worktreesDir } = yield* ServerConfig.ServerConfig;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectId = ProjectId.make("project:turn-start");
  const workspaceRoot = path.join(baseDir, "project");
  const lib = path.join(baseDir, "lib");
  yield* fs.makeDirectory(workspaceRoot);
  const at = "2026-03-24T00:00:00.000Z";
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    sequence: 1,
    occurredAt: at,
    eventId: EventId.make("project:created"),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Workspace",
      workspaceRoot,
      trackedFolders: tracked ? [{ name: "lib", path: lib }] : [],
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  const thread = {
    id: ThreadId.make("thread:turn-start"),
    projectId,
    worktreePath: path.join(worktreesDir, "project", "session"),
    branch: "feature",
  };
  return { fs, path, workspaceRoot, lib, thread };
});

it.effect.each([
  "snapshot",
  "tracked",
  "supported",
  "unavailable",
  "restored after relink",
  "stopped during restore",
  "task repository restored",
] as const)("checks the run's workspace scope before opening a provider (%s)", (kind) =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, lib, thread } = yield* fixture(kind === "tracked");
    const docs = path.join(workspaceRoot, "docs");
    yield* fs.makeDirectory(docs);
    if (kind !== "unavailable") yield* fs.makeDirectory(lib);
    const threadId = thread.id;
    const restored = kind === "restored after relink";
    const repositoryRestored = kind === "task repository restored";
    let repositoryPresent = false;
    let restoreSteps = 0;
    const environmentReads: boolean[] = [];
    const restore = yield* WorktreeRestore.ThreadWorktreeRestore;
    const setup: ProjectSetupScriptRunnerInput[] = [];
    if (restored) {
      yield* fs.makeDirectory(thread.worktreePath, { recursive: true });
      yield* restore.markSetupPending(thread.worktreePath);
    }
    if (repositoryRestored) yield* fs.makeDirectory(thread.worktreePath, { recursive: true });
    const instanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    const opened: Array<ProviderAdapter.ProviderAdapterRuntimePolicy> = [];
    const registry = ProviderAdapterRegistry.layerSingle({
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: ({ runtimePolicy, providerSessionId }) => {
        opened.push(runtimePolicy);
        return Effect.fail(
          new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver,
            providerSessionId,
            requiresSignIn: true,
          }),
        );
      },
    });
    const workspaceFolderAccess =
      kind === "supported" || kind === "stopped during restore" || repositoryRestored
        ? "supported"
        : "unverified";
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const runtimePolicyLayer = RuntimePolicy.layerFromProjectStore.pipe(
      Layer.provide(
        Layer.succeed(AgentSourceControlEnvironment.AgentSourceControlEnvironment, {
          forCheckout: () =>
            Effect.sync(() => {
              environmentReads.push(repositoryPresent);
              return {};
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(
          WorkspaceFolders.WorkspaceFolders,
          repositoryRestored
            ? {
                ...workspaceFolders,
                forThread: () =>
                  Effect.succeed(
                    repositoryPresent
                      ? {
                          folders: [{ name: "lib", path: lib, isGitRepository: true }],
                          extraRoots: [lib],
                        }
                      : { folders: [], extraRoots: [] },
                  ),
              }
            : workspaceFolders,
        ),
      ),
      Layer.provide(Layer.succeed(ProjectStore.ProjectStoreV2, yield* ProjectStore.ProjectStoreV2)),
      Layer.provide(
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: () =>
            Effect.succeed({
              snapshot: {
                getSnapshot: Effect.succeed({ workspaceFolderAccess } as ServerProvider),
              },
            } as ProviderInstance),
          listInstances: Effect.succeed([]),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.never,
        }),
      ),
    );
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "turn-start-folders" },
      registry,
      {
        runEffectWorker: false,
        runtimePolicyLayer,
        settings: { providerInstances: { [instanceId]: { driver, enabled: true } } },
        worktreeSetup: {
          // Read right after the restore step, which brings a task folder's repository back.
          pending: (target) => {
            repositoryPresent = true;
            restoreSteps += 1;
            return restore.pendingSetup(target);
          },
          run: (input) =>
            Effect.gen(function* () {
              setup.push(input);
              yield* restore.setupDone(input.worktreePath).pipe(Effect.orDie);
              return { status: "no-script" as const };
            }),
        },
      },
    );
    const folder = (name: string, location: string) => ({
      name,
      label: name,
      path: location,
      checkoutRoot: null,
    });
    const projection = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: thread.projectId,
        title: "Workspace access",
        modelSelection: { instanceId, model: "test-model" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: restored ? thread.branch : null,
        worktreePath: restored || repositoryRestored ? thread.worktreePath : null,
        ...(kind === "tracked" || repositoryRestored
          ? {}
          : restored
            ? { workspaceFolders: [folder("original", lib)] }
            : {
                workspaceFolders: [
                  folder("app", workspaceRoot),
                  folder("docs", docs),
                  folder("lib", lib),
                ],
              }),
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send"),
        threadId,
        messageId: MessageId.make("message"),
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      // A run keeps the folders it was admitted with, even if a missing one returns.
      if (kind === "unavailable") yield* fs.makeDirectory(lib);
      if (kind === "stopped during restore") {
        const { tracker, awaitIdle, snapshot } = Quiescence.makeController();
        const startup = yield* withCheckpointRestoreReservation(
          fs,
          path,
          lib,
          Effect.gen(function* () {
            const starting = yield* tracker
              .busy(worker.drain())
              .pipe(
                Effect.provideService(Quiescence.Quiescence, tracker),
                Effect.forkChild({ startImmediately: true }),
              );
            yield* awaitIdle;
            assert.equal(snapshot().waiting, 1);
            // The secondary sorts first, so waiting on it must leave the primary free.
            yield* withCheckpointRestoreReservation(fs, path, workspaceRoot, Effect.void).pipe(
              Effect.provideService(Quiescence.Quiescence, {
                ...tracker,
                waiting: () => Effect.die("Turn start reserved the primary out of order"),
              }),
            );
            yield* orchestrator.dispatch({
              type: "thread.stop",
              threadId,
              commandId: CommandId.make("stop"),
            });
            return starting;
          }),
        );
        yield* Fiber.join(startup);
      } else {
        yield* worker.drain();
      }
      return yield* orchestrator.getThreadProjection(threadId);
    }).pipe(Effect.provide(runtime));

    if (restored) {
      assert.lengthOf(setup, 1);
      assert.equal(setup[0]?.worktreePath, thread.worktreePath);
      assert.equal(setup[0]?.projectCwd, lib);
      assert.equal(setup[0]?.project?.workspaceRoot, lib);
      assert.equal(opened[0]?.cwd, thread.worktreePath);
      return;
    }
    if (repositoryRestored) {
      assert.lengthOf(opened, 1);
      assert.deepEqual(ProviderAdapter.runtimeWorkspaceExtraRoots(opened[0]), [lib]);
      assert.equal(restoreSteps, 2, "starts again to lease the restored folder");
      assert.notInclude(environmentReads, false, "reads the login only after the restore");
      return;
    }
    if (kind === "supported" || kind === "unavailable") {
      assert.lengthOf(opened, 1);
      assert.equal(opened[0]?.cwd, workspaceRoot);
      assert.deepEqual(
        ProviderAdapter.runtimeWorkspaceExtraRoots(opened[0]),
        kind === "supported" ? [lib] : [],
      );
      return;
    }
    assert.isEmpty(opened);
    const run = projection.runs[0]!;
    if (kind === "stopped during restore") {
      assert.equal(run.status, "interrupted");
      return;
    }
    assert.equal(run.status, "failed");
    assert.equal(
      projection.attempts.find((attempt) => attempt.id === run.activeAttemptId)?.status,
      "failed",
    );
    assert.equal(projection.nodes.find((node) => node.id === run.rootNodeId)?.status, "failed");
    const error = projection.turnItems.find((item) => item.type === "error");
    assert.equal(error?.runId, run.id);
    assert.equal(error?.title, "Provider can't reach every workspace folder");
    assert.equal(error?.failure.class, "validation_error");
    assert.isFalse(error?.failure.retryable);
  }).pipe(Effect.provide(layerWorkspace)),
);

it.effect("restores nested worktrees parent first and queues setup once at the primary", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, thread } = yield* fixture();
    const restore = yield* WorktreeRestore.ThreadWorktreeRestore;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const git = (...args: string[]) =>
      driver.execute({ operation: "test.nestedRestore", cwd: workspaceRoot, args });
    yield* git("init", "-b", "main");
    yield* git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    );
    yield* git("branch", "parent");
    yield* git("branch", "child");
    const parent = { path: thread.worktreePath, repositoryRoot: workspaceRoot, branch: "parent" };
    const child = {
      path: path.join(parent.path, "libs", "child"),
      repositoryRoot: workspaceRoot,
      branch: "child",
    };
    const primary = {
      ...thread,
      worktreePath: child.path,
      branch: child.branch,
      worktrees: [child, parent],
    };
    yield* restore.restore(primary);
    assert.isTrue(yield* fs.exists(path.join(parent.path, ".git")));
    assert.isTrue(yield* fs.exists(path.join(child.path, ".git")));
    assert.equal((yield* restore.pendingSetup(primary))?.worktreePath, child.path);
    assert.isUndefined(yield* restore.pendingSetup(thread));
    yield* restore.setupDone(child.path);

    // From the parent's thread, only the secondary checkout needs to be restored.
    yield* git("worktree", "remove", child.path);
    yield* restore.restore({ ...thread, branch: parent.branch, worktrees: [parent, child] });
    assert.isTrue(yield* fs.exists(path.join(child.path, ".git")));
    assert.isUndefined(yield* restore.pendingSetup(primary));
    assert.equal((yield* restore.pendingSetup(thread))?.worktreePath, parent.path);
  }).pipe(Effect.provide(layerWorkspace)),
);

it.effect("a shared checkout retries unfinished setup but never runs it twice", () =>
  Effect.gen(function* () {
    const { thread } = yield* fixture();
    const { worktreePath } = thread;
    const restore = yield* WorktreeRestore.ThreadWorktreeRestore;
    yield* restore.markSetupPending(worktreePath);
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const first = yield* restore
      .runSetupOnce(
        worktreePath,
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        { recreated: false },
      )
      .pipe(Effect.forkChild());
    yield* Deferred.await(entered);
    assert.isUndefined(yield* restore.pendingSetup(thread));
    const retry = restore.runSetupOnce(
      worktreePath,
      restore.setupDone(worktreePath).pipe(Effect.as("done")),
      { recreated: false },
    );
    assert.isUndefined(yield* retry);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(first);
    assert.equal((yield* restore.pendingSetup(thread))?.worktreePath, worktreePath);
    assert.equal(yield* retry, "done");
    assert.isUndefined(yield* retry);
    assert.isUndefined(yield* restore.pendingSetup(thread));
  }).pipe(Effect.provide(layerWorkspace)),
);

it.effect("leaves a missing task folder owned by another project alone", () =>
  Effect.gen(function* () {
    const { fs, workspaceRoot, thread } = yield* fixture();
    const taskFolders = yield* TaskFolderStore.TaskFolderStore;
    const restore = yield* WorktreeRestore.ThreadWorktreeRestore;
    yield* taskFolders.put({
      root: thread.worktreePath,
      projectId: ProjectId.make("project:other"),
      projectRoot: workspaceRoot,
      projectPath: thread.worktreePath,
      anchor: workspaceRoot,
      projectIsWorktree: true,
      repositories: [],
    });
    yield* restore.restore(thread);
    assert.isFalse(yield* fs.exists(thread.worktreePath));
    assert.isUndefined(yield* restore.pendingSetup(thread));
  }).pipe(Effect.provide(layerWorkspace)),
);

it.effect("only recreates set members whose real paths stay inside the managed checkout", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, lib, thread } = yield* fixture();
    const alias = path.join(thread.worktreePath, "escape");
    const member = (location: string) => ({
      repositoryRoot: workspaceRoot,
      path: location,
      branch: thread.branch,
    });
    const retained = member(path.join(thread.worktreePath, "packages", "lib"));
    const escaped = member(path.join(alias, "repo"));
    const outside = member(path.join(lib, "other"));
    yield* fs.makeDirectory(lib);
    const recreate = yield* makeManagedWorktreeRecreation.pipe(
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          realPath: (target) => fs.realPath(target === alias ? lib : target),
        }),
      ),
    );
    const recreated: string[] = [];
    yield* recreate(
      { ...thread, worktreePath: retained.path, worktrees: [retained, escaped, outside] },
      (managed) =>
        Effect.sync(() => {
          for (const checkout of managed.worktrees ?? []) recreated.push(checkout.path);
        }),
    );
    assert.deepEqual(recreated, [retained.path]);
  }).pipe(Effect.provide(layerWorkspace)),
);
