import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  MessageId,
  PROVIDER_WORKSPACE_FOLDER_ACCESS_MESSAGE,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderWorkspaceFolderAccess,
  type ServerProvider,
  ThreadId,
  WorkspaceFileUnavailableError,
  WorkspacePrimaryFolderUnavailableError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorkspaceFolderResolver from "../project/WorkspaceFolderResolver.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as WorktreeSet from "./WorktreeSetService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly snapshotWorkspaceFolders?: ProjectService.ProjectService["Service"]["snapshotWorkspaceFolders"];
  readonly workspaceFolderAccess?: ProviderWorkspaceFolderAccess;
  readonly trackedWorkspace?: WorkspaceFolders.ThreadWorkspace;
  readonly generateThreadTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    ...(options.snapshotWorkspaceFolders === undefined
      ? {}
      : { workspaceFile: `${options.workspaceRoot}/team.code-workspace` }),
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerDb = SqlitePersistence.layerMemory;
  const layerConfig = ServerConfig.layerTest(options.workspaceRoot, {
    prefix: "t3-launch-test-",
  }).pipe(Layer.provide(layerNode));
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(layerNode),
  );
  const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer.pipe(Layer.provide(layerNode))),
    Layer.provide(layerConfig),
    Layer.provide(layerNode),
  );
  // The Git-only layer omits localStatus, which sets use to choose each secondary's base.
  const layerGitWorkflow = Layer.effect(
    GitWorkflow.GitWorkflowService,
    Effect.gen(function* () {
      const workflow = yield* GitWorkflow.GitWorkflowService;
      const git = yield* GitVcsDriver.GitVcsDriver;
      return GitWorkflow.GitWorkflowService.of({ ...workflow, localStatus: git.status });
    }),
  ).pipe(
    Layer.provide(GitWorkflow.layerGitOnly),
    Layer.provide(layerGit),
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(layerNode),
  );
  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(layerGit),
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(layerNode),
  );
  const layerTerminalManager = Layer.effect(
    TerminalManager.TerminalManager,
    Effect.flatMap(ServerConfig.ServerConfig, (config) =>
      TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter: { spawn: () => Effect.die("unused pty") },
      }),
    ),
  ).pipe(Layer.provide(ProcessRunner.layer), Layer.provide(layerConfig), Layer.provide(layerNode));
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerProjectStore = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: () =>
      Effect.succeedSome({
        ...project,
        projectId,
        hasCustomTitle: false,
        workspaceFile: project.workspaceFile ?? null,
        folders: null,
        autoPull: false,
        projectIcon: null,
      }),
  });
  const layerRuntimePolicy = RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(layerProjectStore),
    Layer.provide(layerServerSettings),
    Layer.provide(
      Layer.mock(WorkspaceFolders.WorkspaceFolders)({
        forThread: () =>
          Effect.succeed(options.trackedWorkspace ?? { folders: [], extraRoots: [] }),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getInstance: () =>
          Effect.succeed({
            snapshot: {
              getSnapshot: Effect.succeed({
                workspaceFolderAccess: options.workspaceFolderAccess,
              } as ServerProvider),
            },
          } as ProviderInstance),
      }),
    ),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    {
      databaseLayer: layerDb,
      runEffectWorker: false,
      ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDb));
  const layerProjections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerDb),
  );
  const layerThreadManagement = Layer.fresh(ThreadManagement.layer).pipe(
    Layer.provide(Layer.mergeAll(layerOrchestrator, layerServerSettings, layerReceipts)),
  );
  const layerWorktreeSetup = WorktreeSetupTracker.layer;
  const layerExternal = Layer.mergeAll(
    layerWorktreeSetup,
    layerGit,
    layerGitWorkflow,
    layerCheckpointStore,
    layerTerminalManager,
    layerServerSettings,
    ProviderRegistry.layerEmpty,
    Layer.succeed(ProjectCloneTracker.ProjectCloneTracker, {
      start: () => Effect.die("unused"),
      cancel: () => Effect.succeed(false),
      retry: () => Effect.succeed(false),
      discard: () => Effect.void,
      get: () => Effect.succeed(null),
      stream: Stream.empty,
    }),
    Layer.mock(ProjectService.ProjectService)({
      snapshotWorkspaceFolders: options.snapshotWorkspaceFolders ?? (() => Effect.undefined),
      getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
      getByWorkspaceRoot: () => Effect.succeedSome(project),
      listShells: () => Effect.succeed([project]),
      topologyRevision: Effect.succeed(0),
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: (input) => {
        setupCalls.push(input);
        return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
      },
    }),
    Layer.succeed(TextGeneration.TextGeneration, {
      generateTranscriptionPostProcessing: () => Effect.die("unused"),
      generateCommitMessage: () => Effect.die("unused"),
      generatePrContent: () => Effect.die("unused"),
      generateReviewGuide: () => Effect.die("unused"),
      generateThreadTitle:
        options.generateThreadTitle ?? (() => Effect.succeed({ title: "Generated title" })),
      generateBranchName:
        options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
    }),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.provide(layerGit), Layer.orDie),
    Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
      scratchRoot: Effect.succeedNone,
      settledScratchRoot: Effect.succeedNone,
      ensureScratchProject: Effect.die("unused"),
      isScratchProject: () => Effect.succeed(false),
      folderForThread: () => Effect.succeedNone,
      namedProjectsRoot: "/projects",
      createNamedProject: () => Effect.die("unused"),
    }),
  );
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(WorktreeSet.layer),
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerExternal,
        layerThreadManagement,
        layerReceipts,
        layerProjections,
        layerRuntimePolicy,
        layerConfig,
        WorkspaceFolderResolver.layer,
        IdAllocator.layer,
      ).pipe(Layer.provideMerge(layerNode)),
    ),
  );
  return {
    setupCalls,
    layerTitle: Layer.fresh(ThreadTitleRegeneration.layer).pipe(
      Layer.provide(layerProjectStore),
      Layer.provide(layerExternal),
      Layer.provide(layerThreadManagement),
      Layer.provide(layerNode),
    ),
    layer: Layer.mergeAll(
      layerLaunch,
      layerThreadManagement,
      layerOutbox,
      layerDb,
      layerOrchestrator,
      layerExternal,
    ).pipe(Layer.provideMerge(layerNode)),
  };
};

const withScheduledTasks = (fixture: ReturnType<typeof makeLaunchFixture>) =>
  ScheduledTasks.layer.pipe(
    Layer.provideMerge(fixture.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(Scheduler.layer),
    Layer.provide(
      Layer.mock(SecretRequests.SecretRequests)({ savedRef: () => Effect.succeedNone }),
    ),
  );

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const request = launchInput({
          command: "command:launch:concurrent",
          message: "Race me",
          workspace: { type: "worktree", baseRef: "main" },
        });
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal((yield* readRan).trimEnd(), "create");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live.each([false, true])(
  "cancels setup before provider release and preserves shared checkouts (shared: %s)",
  (shared) =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const namingStarted = yield* Deferred.make<void>();
        const namingInterrupted = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          generateBranchName: () =>
            shared
              ? Deferred.succeed(namingStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(namingInterrupted, undefined)),
                )
              : Effect.succeed({ branch: "generated-branch" }),
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          const { thread } = yield* threads.getThreadProjection(launched.threadId);
          assert.isNotNull(thread.worktreePath);
          if (shared) {
            yield* Deferred.await(namingStarted);
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("launch:cancel-renaming:shared"),
              threadId: ThreadId.make("thread:cancel-renaming:shared"),
              projectId,
              title: "Shared worktree",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: thread.branch,
              worktreePath: thread.worktreePath,
              createdBy: "user",
              creationSource: "web",
            });
          }
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.equal(projection.thread.worktreePath, shared ? thread.worktreePath : null);
          if (shared) {
            assert.isTrue(yield* Deferred.isDone(namingInterrupted));
            assert.include(yield* git.listLocalBranchNames(repo), thread.branch!);
          }
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("leaves delegated tasks out of the top-level project list", () =>
  withGitRepo("launch-list-filter-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const parent = yield* launches.launch(
        launchInput({
          command: "command:list:parent",
          thread: "thread:list-parent",
          message: "Hi",
        }),
      );
      const firstRun = (yield* threads.getThreadProjection(parent.threadId)).runs[0]!;
      yield* threads.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:list:delegate"),
        parentThreadId: parent.threadId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Subtask",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
      assert.deepEqual(
        listed.map((row) => row.id),
        [parent.threadId],
      );
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("generates an initial title from an attachment-only message", () =>
  withGitRepo("launch-image-", ({ repo }) => {
    const inputs: Array<{ message: string; name: string | undefined }> = [];
    const fixture = makeLaunchFixture({
      workspaceRoot: repo,
      generateThreadTitle: ({ message, attachments }) =>
        Effect.sync(() => {
          inputs.push({ message, name: attachments?.[0]?.name });
          return { title: "Screenshot" };
        }),
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const titles = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
      const messageId = MessageId.make("message:image-only");
      const input = {
        ...launchInput({ command: "command:launch:image-only" }),
        title: "Image: screenshot.png",
        generateTitle: true,
        initialMessage: {
          messageId,
          text: "",
          attachments: [
            {
              type: "image" as const,
              id: "attachment-image-only",
              name: "screenshot.png",
              mimeType: "image/png",
              sizeBytes: 128,
            },
          ],
        },
      };
      const launched = yield* launches.launch(input);
      yield* titles.execute({
        threadId: launched.threadId,
        requestId: input.commandId,
        kind: { type: "initial", messageId },
      });
      assert.deepEqual(inputs, [{ message: "", name: "screenshot.png" }]);
    }).pipe(Effect.provide(Layer.merge(fixture.layer, fixture.layerTitle)));
  }),
);

const linkedSnapshot = [
  { path: "/repo", name: "repo", label: "repo", checkoutRoot: "/repo", checkoutPrefix: "" },
  { path: "/docs", name: "docs", label: "docs", checkoutRoot: null },
];

it.effect.each([
  { access: "unverified" as const },
  { access: "unsupported" as const },
  { access: undefined },
])(
  "refuses a linked launch, creating no thread, on a provider whose folder access is $access",
  ({ access }) =>
    Effect.gen(function* () {
      const fixture = makeLaunchFixture({
        workspaceRoot: "/repo",
        snapshotWorkspaceFolders: () => Effect.succeed(linkedSnapshot),
        ...(access === undefined ? {} : { workspaceFolderAccess: access }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const thread = `thread:launch:linked-${access ?? "unknown"}`;
        const error = yield* launches
          .launch(
            launchInput({
              command: `command:launch:linked-${access ?? "unknown"}`,
              thread,
              message: "Touch both folders",
            }),
          )
          .pipe(Effect.flip);
        if (error._tag !== "ThreadLaunchError") assert.fail("Expected a ThreadLaunchError");
        assert.equal(error.operation, "validate-workspace");
        assert.instanceOf(error.cause, RuntimePolicy.ProviderWorkspaceFolderAccessError);
        assert.isNull(yield* threads.getThreadShell(ThreadId.make(thread)));
      }).pipe(Effect.provide(fixture.layer));
    }),
);

it.effect.each(["root", "existing_worktree", "worktree"] as const)(
  "refuses a $0 launch with outside tracked folders before claiming the thread",
  (strategy) =>
    Effect.gen(function* () {
      const lib = "/repos/lib";
      const create = vi.fn(() => Effect.die("The capability guard must run before checkout"));
      const fixture = makeLaunchFixture({
        workspaceRoot: "/repo",
        workspaceFolderAccess: "unverified",
        trackedWorkspace: {
          folders: [{ path: lib, name: "lib", isGitRepository: true }],
          extraRoots: [lib],
        },
        taskFolders: Layer.mock(TaskFolders.TaskFolders)({
          plan: () =>
            Effect.succeed({
              projectId,
              projectRoot: "/repo",
              projectIsRepository: true,
              anchor: "/",
              repositories: [{ name: "lib", path: lib }],
              trackedRepositories: [lib],
              laysOutFolder: false,
            }),
          create,
        }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const request = launchInput({
          command: "launch:tracked:" + strategy,
          thread: "thread:tracked:" + strategy,
          workspace:
            strategy === "worktree"
              ? { type: strategy, baseRef: "main" }
              : strategy === "existing_worktree"
                ? { type: strategy, worktreePath: "/worktrees/existing" }
                : { type: strategy },
        });
        const error = yield* launches.launch(request).pipe(Effect.flip);

        if (error._tag !== "ThreadLaunchError") assert.fail("Expected a ThreadLaunchError");
        assert.equal(error.operation, "validate-workspace");
        assert.instanceOf(error.cause, RuntimePolicy.ProviderWorkspaceFolderAccessError);
        assert.isNull(yield* threads.getThreadShell(request.threadId!));
        assert.equal(create.mock.calls.length, 0);
        assert.equal(fixture.setupCalls.length, 0);
      }).pipe(Effect.provide(fixture.layer));
    }),
);

it.effect("validates the realized layout before binding a custom task folder", () =>
  Effect.gen(function* () {
    const lib = {
      name: "lib",
      repositoryPath: "/repos/lib",
      worktreePath: "/worktrees/layout/lib",
    };
    const taskFolder = {
      root: "/worktrees/layout",
      projectId,
      projectRoot: "/repo",
      anchor: "/",
      projectPath: "/worktrees/layout/app",
      projectIsWorktree: false,
      repositories: [lib],
    };
    const remove = vi.fn<TaskFolders.TaskFolders["Service"]["remove"]>(() =>
      Effect.succeed({ kept: [], removed: [taskFolder.root] }),
    );
    const fixture = makeLaunchFixture({
      workspaceRoot: "/repo",
      workspaceFolderAccess: "unverified",
      trackedWorkspace: {
        folders: [{ path: lib.worktreePath, name: "lib", isGitRepository: true }],
        extraRoots: [lib.worktreePath],
      },
      taskFolders: Layer.mock(TaskFolders.TaskFolders)({
        plan: () =>
          Effect.succeed({
            projectId,
            projectRoot: "/repo",
            projectIsRepository: false,
            anchor: "/",
            repositories: [],
            trackedRepositories: [lib.repositoryPath],
            laysOutFolder: true,
          }),
        create: ({ onClaimed }) =>
          (onClaimed?.(taskFolder, "feature/layout") ?? Effect.void).pipe(
            Effect.as({
              taskFolder,
              branch: "feature/layout",
              laidOutByProject: true,
              repositoriesStartedFromOrigin: false,
              skippedRepositories: [],
            }),
          ),
        remove,
      }),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const request = launchInput({
        command: "launch:custom-layout",
        thread: "thread:custom-layout",
        workspace: { type: "worktree", baseRef: "main", branch: "feature/layout" },
      });
      const error = yield* launches
        .launch({ ...request, awaitPreparation: true })
        .pipe(Effect.flip);

      if (error._tag !== "ThreadLaunchError") assert.fail("Expected a ThreadLaunchError");
      assert.equal(error.operation, "validate-workspace");
      assert.instanceOf(error.cause, RuntimePolicy.ProviderWorkspaceFolderAccessError);
      const shell = yield* threads.getThreadShell(request.threadId!);
      assert.isNotNull(shell);
      assert.isNull(shell?.worktreePath);
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      assert.isNotNull(yield* tracker.workspaceFailure(request.threadId!));
      assert.isFalse(yield* tracker.workspaceIsHeld(request.threadId!));
      assert.equal(fixture.setupCalls.length, 0);
      assert.deepEqual(
        remove.mock.calls.map(([input]) => [input.root, input.deleteBranch]),
        [[taskFolder.root, undefined]],
      );
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.effect("launches on any provider when the other folders were unavailable at binding", () =>
  Effect.gen(function* () {
    const unreachable = [linkedSnapshot[0]!, { path: "/docs", name: "docs", label: "docs" }];
    const fixture = makeLaunchFixture({
      workspaceRoot: "/repo",
      snapshotWorkspaceFolders: () => Effect.succeed(unreachable),
      workspaceFolderAccess: "unverified",
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:unreachable",
          workspace: { type: "root", branch: "main" },
        }),
      );
      assert.deepEqual(launched.projection.thread.workspaceFolders, unreachable);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.effect.each([
  new WorkspacePrimaryFolderUnavailableError({ projectId, folderPath: "/repo" }),
  new WorkspaceFileUnavailableError({
    projectId,
    diagnostic: { code: "file-not-found", message: "Workspace file not found: /team" },
  }),
])("rejects a broken linked workspace before creating a thread ($_tag)", (cause) => {
  const fixture = makeLaunchFixture({
    workspaceRoot: "/repo",
    snapshotWorkspaceFolders: () => Effect.fail(cause),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const request = launchInput({
      command: "command:launch:broken",
      thread: "thread:launch:broken",
    });
    const error = yield* launches.launch(request).pipe(Effect.flip);
    if (error._tag !== "ThreadLaunchError") assert.fail("Expected a ThreadLaunchError");
    assert.equal(error.operation, "validate-workspace");
    assert.equal(error.cause, cause);
    assert.isNull(yield* threads.getThreadShell(request.threadId!));
  }).pipe(Effect.provide(fixture.layer));
});

const scheduledInput = {
  title: "Current folders",
  prompt: "Audit the current project.",
  enabled: false,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId,
  threadId: null,
  workspaceStrategy: { type: "root" },
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
} as const;

it.effect("keeps a schedule but refuses its linked launch on an unverified provider", () => {
  const fixture = makeLaunchFixture({
    workspaceRoot: "/repo",
    snapshotWorkspaceFolders: () => Effect.succeed(linkedSnapshot),
    workspaceFolderAccess: "unverified",
  });
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { task } = yield* tasks.upsert(scheduledInput);
    const result = yield* tasks.runNow({ id: task.id });
    assert.equal(result.task.lastRunStatus, "failed");
    assert.equal(result.task.lastRunError, PROVIDER_WORKSPACE_FOLDER_ACCESS_MESSAGE);
    assert.isTrue((yield* tasks.list()).tasks.some((entry) => entry.id === task.id));
    assert.lengthOf(yield* threads.listProjectThreads({ projectId, includeSubagents: false }), 0);
  }).pipe(Effect.provide(withScheduledTasks(fixture)));
});

it.live.each(["root", "worktree"] as const)(
  "a scheduled %s launch binds current folders and preserves existing snapshots",
  (mode) =>
    withGitRepo("launch-scheduled-folders-", ({ tmp, repo, git }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const lib = path.join(tmp, "lib");
        const original = [
          { path: repo, name: "repo", label: "repo", checkoutRoot: repo, checkoutPrefix: "" },
        ];
        const updated = [
          ...original,
          { path: lib, name: "lib", label: "lib", checkoutRoot: lib, checkoutPrefix: "" },
        ];
        const command = (cwd: string, args: ReadonlyArray<string>) =>
          git
            .execute({ operation: "launch-test", cwd, args })
            .pipe(Effect.map((result) => result.stdout.trim()));
        yield* command(repo, ["branch", "dev"]);
        yield* command(repo, ["commit", "--allow-empty", "-m", "secondary base"]);
        yield* command(tmp, ["clone", repo, lib]);
        let membership = original;
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          snapshotWorkspaceFolders: () => Effect.sync(() => membership),
          workspaceFolderAccess: "supported",
        });
        yield* Effect.gen(function* () {
          const tasks = yield* ScheduledTasks.ScheduledTaskService;
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const before = yield* launches.launch(
            launchInput({ command: "command:schedule:before" }),
          );
          const { task } = yield* tasks.upsert({
            ...scheduledInput,
            workspaceStrategy:
              mode === "root"
                ? { type: "root" }
                : { type: "worktree", baseRef: "dev", branch: "schedule/current" },
          });
          membership = updated;
          const result = yield* tasks.runNow({ id: task.id });
          assert.equal(result.task.lastRunStatus, "succeeded");
          assert.isNull(result.task.threadId);
          const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
          const launched = listed.find((thread) => thread.id !== before.threadId);
          assert.isDefined(launched);
          const { thread, runs } = yield* preparationSettled(launched!.id);
          assert.equal(runs[0]?.status, "starting");
          assert.deepEqual(thread.workspaceFolders, updated);
          assert.deepEqual(
            (yield* threads.getThreadProjection(before.threadId)).thread.workspaceFolders,
            original,
          );
          if (mode === "root") {
            assert.isUndefined(thread.worktrees);
            assert.isNull(thread.worktreePath);
            return;
          }
          assert.deepEqual(
            thread.worktrees?.map((member) => member.repositoryRoot),
            [repo, lib],
          );
          const [primary, secondary] = thread.worktrees!;
          assert.equal(thread.worktreePath, primary!.path);
          assert.equal(fixture.setupCalls[0]?.worktreePath, primary!.path);
          assert.equal(
            yield* command(primary!.path, ["rev-parse", "HEAD"]),
            yield* command(repo, ["rev-parse", "dev"]),
          );
          assert.equal(
            yield* command(secondary!.path, ["rev-parse", "HEAD"]),
            yield* command(lib, ["rev-parse", "HEAD"]),
          );

          membership = original;
          const reused = yield* launches.launch({
            ...launchInput({
              command: "command:launch:set-reuse",
              workspace: { type: "existing_worktree", worktreePath: primary!.path },
            }),
            awaitPreparation: true,
            skipSetupScript: true,
          });
          assert.deepEqual(reused.projection.thread.workspaceFolders, updated);
          assert.deepEqual(reused.projection.thread.worktrees, thread.worktrees);
          assert.equal(reused.projection.thread.branch, "schedule/current");
          assert.lengthOf(fixture.setupCalls, 1);
          const single = yield* launches.launch(
            launchInput({
              command: "command:launch:single-worktree",
              workspace: { type: "existing_worktree", worktreePath: lib },
            }),
          );
          assert.equal(single.projection.thread.worktreePath, lib);
          assert.isUndefined(single.projection.thread.worktrees);
          assert.deepEqual(single.projection.thread.workspaceFolders, original);
        }).pipe(Effect.provide(withScheduledTasks(fixture)));
      }),
    ),
);

it.effect("a bound scheduled run follows a handed-off set and keeps its frozen folders", () => {
  const original = [
    linkedSnapshot[0]!,
    { path: "/api", name: "api", label: "api", checkoutRoot: "/api", checkoutPrefix: "" },
  ];
  let membership = original;
  const fixture = makeLaunchFixture({
    workspaceRoot: "/repo",
    snapshotWorkspaceFolders: () => Effect.sync(() => membership),
    workspaceFolderAccess: "supported",
  });
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* launches.launch(
      launchInput({
        command: "command:schedule:bound",
        workspace: { type: "root", branch: "main" },
      }),
    );
    const { task } = yield* tasks.upsert({ ...scheduledInput, threadId: launched.threadId });
    const handedOff = [
      { repositoryRoot: "/repo", path: "/sets/bound/repo", branch: "schedule/bound" },
      { repositoryRoot: "/api", path: "/sets/bound/api", branch: "schedule/bound" },
    ];
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("command:schedule:handoff"),
      threadId: launched.threadId,
      branch: "schedule/bound",
      worktreePath: handedOff[0]!.path,
      worktrees: handedOff,
    });
    membership = original.slice(0, 1);
    const result = yield* tasks.runNow({ id: task.id });
    assert.equal(result.task.lastRunStatus, "succeeded");
    const projection = yield* threads.getThreadProjection(launched.threadId);
    assert.deepEqual(projection.thread.workspaceFolders, original);
    assert.deepEqual(projection.thread.worktrees, handedOff);
    assert.equal(projection.messages[0]?.scheduledTaskId, task.id);
    assert.lengthOf(yield* threads.listProjectThreads({ projectId, includeSubagents: false }), 1);
  }).pipe(Effect.provide(withScheduledTasks(fixture)));
});
