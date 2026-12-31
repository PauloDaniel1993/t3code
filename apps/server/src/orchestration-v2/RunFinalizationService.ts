import { CheckpointScopeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as CheckpointCapture from "./CheckpointCaptureService.ts";
import { runFolderPaths } from "./CheckpointScopeParts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isPathWithin, isSamePath } from "@t3tools/shared/workspaceFolders";

const REPOSITORY_REFRESH_CONCURRENCY = 4;

export class RunFinalizationError extends Schema.TaggedError<RunFinalizationError>()(
  "RunFinalizationError",
  {
    threadId: ThreadId,
    runId: RunId,
    scopeId: CheckpointScopeId,
    operation: Schema.Literals(["capture-checkpoint", "refresh-workspace"]),
    cause: Schema.Defect(),
  },
) {}

export class RunFinalizationRefreshError extends Schema.TaggedError<RunFinalizationRefreshError>()(
  "RunFinalizationRefreshError",
  { cwd: Schema.String, cause: Schema.Defect() },
) {}

export class RunFinalizationObserver extends Context.Reference<{
  readonly refreshAfterTurn: (projectId: ProjectId) => Effect.Effect<void>;
  readonly refresh: (input: {
    readonly cwd: string;
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Effect.Effect<void, RunFinalizationRefreshError>;
  /** Local status of the tracked repositories a run checkpointed. Returns before it finishes. */
  readonly refreshRepositories: (input: {
    readonly threadId: ThreadId;
    readonly cwds: ReadonlyArray<string>;
  }) => Effect.Effect<void>;
}>("t3/orchestration-v2/RunFinalizationObserver", {
  defaultValue: () => ({
    refresh: () => Effect.void,
    refreshAfterTurn: () => Effect.void,
    refreshRepositories: () => Effect.void,
  }),
}) {}

export class RunFinalizationService extends Context.Service<
  RunFinalizationService,
  {
    readonly finalize: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly scopeId: CheckpointScopeId;
    }) => Effect.Effect<void, RunFinalizationError>;
  }
>()("t3/orchestration-v2/RunFinalizationService") {}

const make = Effect.gen(function* () {
  const checkpointCapture = yield* CheckpointCapture.CheckpointCaptureServiceV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const observer = yield* RunFinalizationObserver;
  const refreshes = yield* FiberSet.make<void>();

  const finalize: RunFinalizationService["Service"]["finalize"] = Effect.fn(
    "RunFinalizationService.finalize",
  )(function* (input) {
    yield* checkpointCapture
      .execute(input)
      .pipe(
        Effect.mapError(
          (cause) => new RunFinalizationError({ ...input, operation: "capture-checkpoint", cause }),
        ),
      );
    const refreshError = (cause: unknown) =>
      new RunFinalizationError({ ...input, operation: "refresh-workspace", cause });
    const refresh = yield* projections
      .getCheckpointRefresh(input.threadId, input.runId)
      .pipe(Effect.mapError(refreshError));
    const thread = yield* projections
      .getThreadShell(input.threadId)
      .pipe(Effect.mapError(refreshError));
    const scope = refresh.scopes.find((entry) => entry.id === input.scopeId);
    const locations =
      scope === undefined
        ? []
        : (thread?.workspaceFolderCount ?? 0) < 2
          ? [scope.cwd]
          : yield* Effect.all([
              projections.getThread(input.threadId),
              projections.getRun(input.threadId, input.runId),
            ]).pipe(
              Effect.map(([workspaceThread, run]) =>
                run === undefined ? [scope.cwd] : runFolderPaths(workspaceThread, run),
              ),
              Effect.mapError(refreshError),
            );

    // Display refresh runs independently so a newer turn cannot block or cancel it.
    yield* Effect.forEach(
      locations,
      (cwd) =>
        observer.refresh({ cwd, threadId: input.threadId, runId: input.runId }).pipe(
          Effect.catchTags({
            RunFinalizationRefreshError: (cause) =>
              Effect.logWarning("Failed to refresh workspace after checkpoint capture", {
                ...input,
                cwd,
                cause,
              }),
          }),
          FiberSet.run(refreshes),
        ),
      { discard: true },
    );
    const roots = (thread?.worktrees ?? []).flatMap((member) =>
      locations.some((cwd) => isPathWithin(member.path, cwd)) ? [member.path] : [],
    );
    const repositoryCwds = refresh.scopes.flatMap((entry) =>
      entry.hasCheckpointForRun ? [entry.cwd] : [],
    );
    const cwds: Array<string> = [];
    for (const cwd of [...repositoryCwds, ...roots]) {
      if (
        !locations.some((location) => isSamePath(location, cwd)) &&
        !cwds.some((existing) => isSamePath(existing, cwd))
      )
        cwds.push(cwd);
    }
    if (cwds.length > 0) yield* observer.refreshRepositories({ threadId: input.threadId, cwds });
  });
  return RunFinalizationService.of({ finalize });
});

export const layer = Layer.effect(RunFinalizationService, make);

export function shouldRefreshPullRequestStatus(input: {
  readonly refName: string | null;
  readonly isDefaultRef: boolean;
  readonly threadBranch: string | null;
  readonly activeRunId: RunId | null;
  readonly completedRunId: RunId;
}): boolean {
  if (input.refName === null || input.isDefaultRef) return false;
  if (input.threadBranch !== input.refName) return false;
  if (input.activeRunId !== null && input.activeRunId !== input.completedRunId) return false;
  return true;
}

export const layerObserver = Layer.effect(
  RunFinalizationObserver,
  Effect.gen(function* () {
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    const vcsStatus = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const pullRequests = yield* PullRequestService.PullRequestService;
    const projects = yield* ProjectService.ProjectService;
    const enrichment = yield* ProjectEnrichment.ProjectEnrichmentService;
    const pullRequestLookups = yield* FiberMap.make<string>();
    const repositoryRefreshes = yield* FiberMap.make<ThreadId>();
    const repositoryBatches = new WeakMap<
      Fiber.Fiber<unknown, unknown>,
      { readonly cwds: ReadonlyArray<string>; readonly finished: Set<string> }
    >();
    const identityRefreshes = yield* FiberMap.make<ProjectId>();
    // A turn can add the first remote (`git remote add`, `gh repo create --push`), which the
    // enrichment and resolver caches would otherwise keep reporting as missing for a minute.
    const refreshMissingRepositoryIdentity = Effect.fn(
      "RunFinalizationService.refreshMissingRepositoryIdentity",
    )(
      function* (projectId: ProjectId) {
        const project = yield* projects.getById(projectId);
        if (Option.isNone(project)) return;
        const { workspaceRoot } = project.value;
        if ((yield* enrichment.readRepositoryIdentity(workspaceRoot)) !== null) return;
        yield* enrichment.refreshRepositoryIdentity(workspaceRoot);
      },
      (effect, projectId) =>
        effect.pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to refresh repository identity after run completion", {
              projectId,
              detail: error.message,
            }),
          ),
        ),
    );
    return {
      refreshAfterTurn: pullRequests.refreshAfterTurn,
      // A project can track dozens of repositories, so the next turn must not wait for them all.
      // A newer turn's refresh replaces a running one, so an older read cannot publish last, and
      // takes over the repositories it had not finished.
      refreshRepositories: Effect.fn("RunFinalizationService.refreshRepositories")(function* ({
        threadId,
        cwds,
      }) {
        const running = yield* FiberMap.get(repositoryRefreshes, threadId);
        const replaced = Option.isSome(running) ? repositoryBatches.get(running.value) : undefined;
        const unfinished =
          replaced?.cwds.filter((cwd) => !replaced.finished.has(cwd) && !cwds.includes(cwd)) ?? [];
        const batch = {
          cwds: unfinished.length === 0 ? cwds : [...cwds, ...unfinished],
          finished: new Set<string>(),
        };
        const fiber = yield* Effect.forEach(
          batch.cwds,
          (cwd) =>
            vcsStatus.refreshLocalStatus(cwd).pipe(
              Effect.catch((error) =>
                Effect.logWarning("failed to refresh repository status after run completion", {
                  threadId,
                  cwd,
                  detail: error.message,
                }),
              ),
              Effect.andThen(Effect.sync(() => batch.finished.add(cwd))),
            ),
          { concurrency: REPOSITORY_REFRESH_CONCURRENCY, discard: true },
        ).pipe(FiberMap.run(repositoryRefreshes, threadId));
        repositoryBatches.set(fiber, batch);
      }),
      refresh: Effect.fn("RunFinalizationService.refresh")(
        function* ({ cwd, threadId, runId }) {
          const [, local] = yield* Effect.all(
            [workspaceEntries.refresh(cwd, "passive"), vcsStatus.refreshLocalStatus(cwd)],
            { concurrency: "unbounded" },
          );
          const thread = yield* projections.getThreadShell(threadId);
          if (!thread) return;
          // Forge discovery probes can take seconds; like the PR lookup, the next turn must not wait.
          yield* refreshMissingRepositoryIdentity(thread.projectId).pipe(
            FiberMap.run(identityRefreshes, thread.projectId),
          );
          if (
            !shouldRefreshPullRequestStatus({
              refName: local.refName,
              isDefaultRef: local.isDefaultRef,
              threadBranch: thread.branch,
              activeRunId: thread.activeRunId,
              completedRunId: runId,
            })
          ) {
            return;
          }
          // The forge CLI can take minutes, so the next turn must not wait for it. A newer
          // turn's lookup replaces a running one instead of queueing behind the cwd's lock.
          yield* vcsStatus.refreshPullRequestStatus(cwd).pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to refresh pull request status after run completion", {
                threadId,
                cwd,
                detail: error.message,
              }),
            ),
            FiberMap.run(pullRequestLookups, cwd),
          );
        },
        (effect, { cwd }) =>
          effect.pipe(Effect.mapError((cause) => new RunFinalizationRefreshError({ cwd, cause }))),
      ),
    };
  }),
);
