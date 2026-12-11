import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2CheckpointScope,
  OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as CheckpointCapture from "./CheckpointCaptureService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunFinalization from "./RunFinalizationService.ts";
import { v2PullRequestThread } from "./testkit/pullRequestFixtures.ts";

// Without a project the observer never touches enrichment, so its methods stay unimplemented.
const layerNoProject = Layer.mergeAll(
  Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
);

const finalizationLayer = (
  threadId: ThreadId,
  scopeId: CheckpointScopeId,
  runId: RunId,
  steps: string[],
  refresh: (typeof RunFinalization.RunFinalizationObserver)["Service"]["refresh"],
  options: {
    readonly parts?: OrchestrationV2CheckpointScope["parts"];
    readonly memberRoot?: string;
  } = {},
) => {
  const usedRepositoryScopeId = CheckpointScopeId.make(`${scopeId}_api`);
  const idleRepositoryScopeId = CheckpointScopeId.make(`${scopeId}_docs`);
  const timestamp = "2026-06-21T00:00:00.000Z";
  const now = DateTime.makeUnsafe(timestamp);
  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const thread = v2PullRequestThread({
    id: threadId,
    projectId: ProjectId.make("project_refresh"),
    title: "Workspace refresh",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    latestUserMessageAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
  });
  return RunFinalization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(CheckpointCapture.CheckpointCaptureServiceV2)({
          execute: () =>
            Effect.sync(() => {
              steps.push("checkpoint");
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () =>
            Effect.succeed({
              ...thread,
              workspaceFolderCount: options.parts === undefined ? 0 : 3,
              ...(options.parts === undefined
                ? {}
                : {
                    workspaceFolders: [
                      { path: "/repo/app", name: "app", label: "app", checkoutRoot: "/repo" },
                      { path: "/notes", name: "notes", label: "notes", checkoutRoot: null },
                      { path: "/lib", name: "lib", label: "lib", checkoutRoot: "/lib" },
                    ],
                  }),
              ...(options.memberRoot === undefined
                ? {}
                : {
                    worktrees: [
                      { repositoryRoot: "/source", path: options.memberRoot, branch: "feature" },
                      { repositoryRoot: "/app", path: "/repo/app", branch: "feature" },
                      { repositoryRoot: "/other", path: "/other", branch: "feature" },
                    ],
                  }),
            }),
          getThread: () =>
            Effect.succeed({
              ...thread,
              lastVisitedAt: null,
              workspaceFolders: [
                { path: "/repo/app", name: "app", label: "app", checkoutRoot: "/repo" },
                { path: "/notes", name: "notes", label: "notes", checkoutRoot: null },
                { path: "/lib", name: "lib", label: "lib", checkoutRoot: "/lib" },
              ],
            }),
          getRun: () =>
            Effect.succeed(
              OrchestrationV2Run.make({
                id: runId,
                threadId,
                ordinal: 1,
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make("message_refresh"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
                unavailableFolderPaths: ["/lib"],
              }),
            ),
          getCheckpointRefresh: () =>
            Effect.succeed({
              scopes: [
                { id: scopeId, cwd: "/repo", hasCheckpointForRun: false },
                { id: usedRepositoryScopeId, cwd: "/api", hasCheckpointForRun: true },
                { id: idleRepositoryScopeId, cwd: "/docs", hasCheckpointForRun: false },
              ],
            }),
        }),
        Layer.succeed(RunFinalization.RunFinalizationObserver, {
          refresh,
          refreshAfterTurn: () => Effect.void,
          refreshRepositories: ({ cwds }) =>
            Effect.sync(() => {
              steps.push(`repositories:${cwds.join(",")}`);
            }),
        }),
      ),
    ),
  );
};

it.effect("completes finalization without waiting for the display refresh", () => {
  const threadId = ThreadId.make("thread_slow_refresh");
  const runId = RunId.make("run_slow_refresh");
  const scopeId = CheckpointScopeId.make("scope_slow_refresh");
  const steps: string[] = [];
  const release = Deferred.makeUnsafe<void>();
  const refreshed = Deferred.makeUnsafe<void>();
  const layer = finalizationLayer(threadId, scopeId, runId, steps, () =>
    Deferred.await(release).pipe(Effect.andThen(Deferred.succeed(refreshed, undefined))),
  );
  return Effect.gen(function* () {
    const service = yield* RunFinalization.RunFinalizationService;
    const finalize = yield* service
      .finalize({ threadId, runId, scopeId })
      .pipe(Effect.timeoutOption("1 minute"), Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    assert.isTrue(
      Option.isSome(yield* Fiber.join(finalize)),
      "finalization waited on the display refresh, blocking the thread's next turn",
    );
    yield* Deferred.succeed(release, undefined);
    yield* Deferred.await(refreshed);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "refreshes reachable workspace folders and queues local status for containing worktrees",
  () => {
    const threadId = ThreadId.make("thread_multi_folder_refresh");
    const runId = RunId.make("run_multi_folder_refresh");
    const scopeId = CheckpointScopeId.make("scope_multi_folder_refresh");
    const steps: string[] = [];
    return Effect.gen(function* () {
      const paths = yield* Queue.unbounded<string>();
      const layer = finalizationLayer(
        threadId,
        scopeId,
        runId,
        steps,
        ({ cwd }) => Queue.offer(paths, cwd).pipe(Effect.asVoid),
        {
          parts: [{ key: "primary", cwd: "/repo", vcs: "git", pathspecs: ["."], folders: [] }],
          memberRoot: "/repo",
        },
      );
      yield* Effect.gen(function* () {
        const service = yield* RunFinalization.RunFinalizationService;
        yield* service.finalize({ threadId, runId, scopeId });
        const locations = yield* Queue.takeN(paths, 2);
        assert.deepEqual([...locations].toSorted(), ["/notes", "/repo/app"]);
        assert.deepEqual(steps, ["checkpoint", "repositories:/api,/repo"]);
      }).pipe(Effect.provide(layer));
    });
  },
);

it.effect.each(
  (
    [
      {
        label: "discovers a new PR for the completed run's branch",
        branch: "feature",
        checkedOut: "feature",
        activeRun: null,
        expected: ["/repo"],
      },
      {
        label: "leaves the default branch's PR cache alone",
        branch: "main",
        checkedOut: "main",
        activeRun: null,
        expected: [],
      },
      {
        label: "does not refresh another thread's checkout",
        branch: "feature",
        checkedOut: "other",
        activeRun: null,
        expected: [],
      },
      {
        label: "does not refresh during a newer active run",
        branch: "feature",
        checkedOut: "feature",
        activeRun: "newer-run",
        expected: [],
      },
    ] as const
  ).map((scenario) => [scenario.label, scenario] as const),
)("%s", ([, scenario]) => {
  const refreshed: string[] = [];
  const lookedUp = Deferred.makeUnsafe<void>();
  const threadId = ThreadId.make("thread-pr-refresh");
  const runId = RunId.make("completed-run");
  const layer = RunFinalization.layerObserver.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProject,
        Layer.mock(WorkspaceEntries.WorkspaceEntries)({ refresh: () => Effect.void }),
        Layer.mock(PullRequestService.PullRequestService)({
          refreshAfterTurn: () => Effect.void,
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshLocalStatus: () =>
            Effect.succeed({
              isRepo: true,
              hasPrimaryRemote: true,
              isDefaultRef: scenario.checkedOut === "main",
              refName: scenario.checkedOut,
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
            }),
          refreshStatus: () =>
            Effect.die("turn completion must preserve known PRs and lookup backoff"),
          // Requested synchronously by refresh; the lookup itself runs in the background.
          refreshPullRequestStatus: (cwd) => {
            refreshed.push(cwd);
            return Deferred.succeed(lookedUp, undefined).pipe(Effect.as(null));
          },
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              branch: scenario.branch,
              activeRunId: scenario.activeRun === null ? null : RunId.make(scenario.activeRun),
            } as OrchestrationV2ThreadShell),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const observer = yield* RunFinalization.RunFinalizationObserver;
    yield* observer.refresh({ cwd: "/repo", threadId, runId });
    if (scenario.expected.length > 0) yield* Deferred.await(lookedUp);
    assert.deepEqual(refreshed, [...scenario.expected]);
  }).pipe(Effect.provide(layer));
});
