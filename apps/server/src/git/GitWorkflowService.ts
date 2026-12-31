import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import {
  GitCommandError,
  GitManagerError,
  type GitManagerServiceError,
  type GitPreparePullRequestThreadInput,
  type GitPreparePullRequestThreadResult,
  type GitPullRequestRefInput,
  type GitResolvePullRequestResult,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type GitStackedAction,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsPullResult,
  type VcsRunWorkspaceActionInput,
  type VcsRunWorkspaceActionResult,
  type VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsWorkspaceAction,
  VcsWorkspaceActionError,
  type VcsWorkspaceActionMemberResult,
} from "@t3tools/contracts/git";
import type { VcsError } from "@t3tools/contracts/vcs";

import * as GitManager from "./GitManager.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as WorkspaceFolderResolver from "../project/WorkspaceFolderResolver.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { makeCheckoutLeaseKeys } from "../orchestration-v2/checkoutLease.ts";
import { withGitActionLease, withGitCheckoutLease } from "../workspace/workspaceLease.ts";
import {
  isCheckoutDrifted,
  isSamePath,
  type WorkspaceGitCheckout,
  workspaceGitCheckouts,
} from "@t3tools/shared/workspaceFolders";

export interface GitWorkflowCheckoutOptions {
  /** Runs inside the checkout lease before changing HEAD. */
  readonly beforeCheckout?: Effect.Effect<void, GitCommandError>;
}

export class GitWorkflowService extends Context.Service<
  GitWorkflowService,
  {
    readonly repositoryRoot: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    readonly hasCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly hasRefNamed: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly status: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly localStatus: (
      input: VcsStatusInput,
      options?: GitManager.GitLocalStatusOptions,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly currentBranch: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    readonly upstreamDivergence: (cwd: string) => Effect.Effect<
      {
        readonly refName: string;
        readonly aheadCount: number;
        readonly behindCount: number;
        readonly details: GitVcsDriver.GitRemoteStatusDetails;
      } | null,
      GitManagerServiceError
    >;
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitManager.GitRemoteStatusOptions,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly readStatusRefreshRefs: GitVcsDriver.GitVcsDriver["Service"]["readStatusRefreshRefs"];
    readonly readStatusPoll: GitVcsDriver.GitVcsDriver["Service"]["readStatusPoll"];
    readonly readRefSnapshot: GitVcsDriver.GitVcsDriver["Service"]["readRefSnapshot"];
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    /** The checkout's own HEAD file, inside a linked worktree's admin directory when there is one. */
    readonly headPath: (cwd: string) => Effect.Effect<string | null, never>;
    readonly pullCurrentBranch: (cwd: string) => Effect.Effect<VcsPullResult, GitCommandError>;
    readonly autoPullDefaultBranch: (
      cwd: string,
      expectedBranch: string,
    ) => Effect.Effect<
      VcsPullResult | "checkout-changed" | "not-on-default-branch" | "working-tree-changes",
      GitCommandError
    >;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitManager.GitRunStackedActionOptions,
    ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
    /**
     * Runs one stacked action in each git checkout a thread works in, as
     * independent operations, a few at once, each reporting its own progress.
     * A worktree set member off its expected branch, or one that can't be
     * reached, is skipped. One checkout's failure is its outcome.
     */
    readonly runWorkspaceAction: (
      input: VcsRunWorkspaceActionInput,
      options?: {
        readonly progressReporter?: GitManager.GitActionProgressReporter;
        readonly beforeCheckout?: (cwd: string) => Effect.Effect<void, GitManagerServiceError>;
        /** Runs as each checkout's action succeeds, even if the rest are then interrupted. */
        readonly onCompleted?: (completed: {
          readonly cwd: string;
          readonly result: GitRunStackedActionResult;
        }) => Effect.Effect<void>;
      },
    ) => Effect.Effect<VcsRunWorkspaceActionResult, VcsWorkspaceActionError>;
    readonly resolvePullRequest: (
      input: GitPullRequestRefInput,
    ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
      options?: GitWorkflowCheckoutOptions,
    ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
    readonly listRefs: (
      input: VcsListRefsInput,
    ) => Effect.Effect<VcsListRefsResult, GitCommandError>;
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly prepareWorktreeCheckout: GitVcsDriver.GitVcsDriver["Service"]["prepareWorktreeCheckout"];
    readonly updateWorktreeSubmodules: (input: {
      readonly cwd: string;
      readonly worktreePath: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], GitCommandError>;
    readonly fetchRemote: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName?: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly remoteExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly remoteBranchExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, GitCommandError>;
    readonly resolvePublishedBranchRef: (
      cwd: string,
      branch: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly resolveRemoteTrackingCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly fallbackRemoteName: string;
    }) => Effect.Effect<
      { readonly commitSha: string; readonly remoteRefName: string },
      GitCommandError
    >;
    readonly resolveWorktreeBaseRemote: GitVcsDriver.GitVcsDriver["Service"]["resolveWorktreeBaseRemote"];
    readonly fetchWorktreeBaseCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly remote?: GitVcsDriver.GitWorktreeBaseRemote;
    }) => Effect.Effect<
      { readonly commitSha: string; readonly remoteRefName: string } | null,
      GitCommandError
    >;
    readonly resolveDefaultBranchName: (
      cwd: string,
      remoteName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"];
    readonly pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"];
    readonly removeKeepingHead: GitVcsDriver.GitVcsDriver["Service"]["removeKeepingHead"];
    readonly findSavedWorktreeHead: GitVcsDriver.GitVcsDriver["Service"]["findSavedWorktreeHead"];
    readonly forgetWorktreeHead: GitVcsDriver.GitVcsDriver["Service"]["forgetWorktreeHead"];
    readonly deleteLocalBranch: (
      input: GitVcsDriver.GitDeleteLocalBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly createRef: (
      input: VcsCreateRefInput,
      options?: GitWorkflowCheckoutOptions,
    ) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
    readonly switchRef: (
      input: VcsSwitchRefInput,
      options?: GitWorkflowCheckoutOptions,
    ) => Effect.Effect<VcsSwitchRefResult, GitCommandError>;
    readonly renameBranch: (input: {
      readonly exactName?: boolean;
      readonly cwd: string;
      readonly oldBranch: string;
      readonly newBranch: string;
    }) => Effect.Effect<{ readonly branch: string }, GitManagerServiceError>;
  }
>()("t3/git/GitWorkflowService") {}

function nonRepositoryLocalStatus(): VcsStatusLocalResult {
  return {
    isRepo: false,
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName: null,
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
  };
}

function nonRepositoryStatus(): VcsStatusResult {
  return {
    ...nonRepositoryLocalStatus(),
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    pr: null,
  };
}

const WORKSPACE_STACKED_ACTIONS = {
  commit: "commit",
  push: "push",
  // Opens a checkout's open pull request, and creates one only where none is open.
  "create-prs": "create_pr",
} as const satisfies Record<VcsWorkspaceAction, GitStackedAction>;

const workspaceActionFailure = (
  threadId: VcsRunWorkspaceActionInput["threadId"],
  detail: string,
  cause?: unknown,
) => new VcsWorkspaceActionError({ threadId, detail, ...(cause === undefined ? {} : { cause }) });

const failureMessage = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
};

function nonRepositoryListRefs(): VcsListRefsResult {
  return {
    refs: [],
    isRepo: false,
    hasPrimaryRemote: false,
    nextCursor: null,
    totalCount: 0,
  };
}

const detectionDetail = (cause: VcsError, fallback: string) =>
  cause._tag === "VcsRepositoryDetectionError" ? cause.detail : fallback;

type GitWorkflowManager = Pick<
  GitManager.GitManager["Service"],
  | "status"
  | "localStatus"
  | "remoteStatus"
  | "invalidateLocalStatus"
  | "invalidateRemoteStatus"
  | "invalidateStatus"
  | "resolvePullRequest"
  | "preparePullRequestThread"
  | "runStackedAction"
  | "createWorktree"
  | "prepareWorktreeCheckout"
  | "updateWorktreeSubmodules"
>;

const makeWithGitManager = Effect.fn("GitWorkflowService.makeWithGitManager")(function* (
  gitManager: GitWorkflowManager,
  workspace?: {
    readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
    readonly projects: ProjectStore.ProjectStoreV2["Service"];
    readonly folderResolver: WorkspaceFolderResolver.WorkspaceFolderResolver["Service"];
  },
) {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const { canonicalPath } = yield* makeCheckoutLeaseKeys;

  // Nested projects and path aliases must share the checkout's branch-mutation lease.
  const withCheckoutLease = <A, E, R>(rootPath: string, effect: Effect.Effect<A, E, R>) =>
    canonicalPath(rootPath).pipe(Effect.flatMap((cwd) => withGitCheckoutLease(cwd, effect)));

  const ensureGit = Effect.fn("GitWorkflowService.ensureGit")(function* (
    operation: string,
    cwd: string,
  ) {
    const handle = yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation,
            cwd,
            detail: detectionDetail(
              cause,
              "Failed to resolve the VCS driver for this Git workflow.",
            ),
            cause,
          }),
      ),
    );
    return handle;
  });

  const ensureGitCommand = Effect.fn("GitWorkflowService.ensureGitCommand")(function* (
    operation: string,
    cwd: string,
  ) {
    const handle = yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: detectionDetail(
              cause,
              "Failed to resolve the VCS driver for this Git command.",
            ),
            cause,
          }),
      ),
    );
    return handle;
  });

  const withPullCheckoutLease = <A, E>(operation: string, cwd: string, pull: Effect.Effect<A, E>) =>
    ensureGitCommand(operation, cwd).pipe(
      Effect.flatMap(({ repository }) => withCheckoutLease(repository.rootPath, pull)),
    );

  const detectGitRepositoryForStatus = Effect.fn("GitWorkflowService.detectGitRepositoryForStatus")(
    function* (operation: string, cwd: string) {
      const handle = yield* registry.detect({ cwd }).pipe(
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation,
              cwd,
              detail: "Failed to detect a VCS repository for this Git workflow.",
              cause,
            }),
        ),
      );
      if (!handle) {
        return false;
      }
      return true;
    },
  );

  const detectGitRepositoryForCommand = Effect.fn(
    "GitWorkflowService.detectGitRepositoryForCommand",
  )(function* (operation: string, cwd: string) {
    const handle = yield* registry.detect({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: "Failed to detect a VCS repository for this Git command.",
            cause,
          }),
      ),
    );
    if (!handle) {
      return false;
    }
    return true;
  });

  const routeGitManager =
    <Input extends { readonly cwd: string }, Output>(
      operation: string,
      run: (input: Input) => Effect.Effect<Output, GitManagerServiceError>,
    ) =>
    (input: Input) =>
      ensureGit(operation, input.cwd).pipe(Effect.andThen(run(input)));

  // The branch checked out at `cwd`, or null when its HEAD is detached.
  const readCheckoutBranch = Effect.fnUntraced(function* (cwd: string) {
    const result = yield* git.execute({
      operation: "GitWorkflowService.currentBranch",
      cwd,
      args: ["symbolic-ref", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    });
    if (result.exitCode === 0) {
      return trimAsciiWhitespace(result.stdout).replace(/^refs\/heads\//, "") || null;
    }
    if (result.exitCode === 1) return null;
    return yield* new GitCommandError({
      operation: "GitWorkflowService.currentBranch",
      command: "git symbolic-ref",
      cwd,
      argumentCount: 3,
      ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
      detail: "Failed to read the checked-out branch.",
    });
  });

  const runInCheckout = Effect.fn("GitWorkflowService.runInCheckout")(function* (
    input: VcsRunWorkspaceActionInput,
    checkout: WorkspaceGitCheckout,
    folderResolver: WorkspaceFolderResolver.WorkspaceFolderResolver["Service"],
    options: Parameters<GitWorkflowService["Service"]["runWorkspaceAction"]>[1],
  ) {
    const finish = (
      cwd: string,
      outcome: VcsWorkspaceActionMemberResult["outcome"],
    ): VcsWorkspaceActionMemberResult => ({
      repositoryRoot: checkout.repositoryRoot,
      cwd,
      label: checkout.label,
      outcome,
    });
    const probe = yield* folderResolver.probe(checkout.cwd, { vcs: false });
    // A folder that is gone leaves git the top of its checkout to run at.
    const top =
      probe.availability === "available" || checkout.root === checkout.cwd
        ? probe
        : yield* folderResolver.probe(checkout.root, { vcs: false });
    if (top.availability === "unavailable") {
      return finish(checkout.cwd, {
        _tag: "unavailable",
        reason: top.unavailableReason ?? "missing",
      });
    }
    const cwd = probe.availability === "available" ? checkout.cwd : checkout.root;
    const outcome = yield* ensureGit("GitWorkflowService.runWorkspaceAction", cwd).pipe(
      Effect.flatMap((handle) => canonicalPath(handle.repository.rootPath)),
      Effect.flatMap((key) =>
        withGitActionLease(key, (withLocalChanges) =>
          Effect.gen(function* () {
            if (checkout.expectedBranch !== null) {
              const refName = yield* readCheckoutBranch(cwd);
              if (isCheckoutDrifted(checkout, refName)) {
                return {
                  _tag: "drifted",
                  refName,
                  expectedBranch: checkout.expectedBranch,
                } as const;
              }
            }
            const beforeCheckout = options?.beforeCheckout;
            const run = gitManager.runStackedAction(
              {
                actionId: input.actionId,
                cwd,
                action: WORKSPACE_STACKED_ACTIONS[input.action],
                ...(input.action === "commit" && input.commitMessage !== undefined
                  ? { commitMessage: input.commitMessage }
                  : {}),
                threadId: input.threadId,
              },
              {
                actionId: input.actionId,
                withLocalChanges,
                ...(options?.progressReporter
                  ? { progressReporter: options.progressReporter }
                  : {}),
                ...(beforeCheckout === undefined
                  ? {}
                  : { beforeCheckout: Effect.suspend(() => beforeCheckout(cwd)) }),
              },
            );
            const result = yield* Effect.uninterruptibleMask((restore) =>
              restore(run).pipe(
                Effect.tap((result) => options?.onCompleted?.({ cwd, result }) ?? Effect.void),
              ),
            );
            return { _tag: "completed", result } as const;
          }),
        ),
      ),
      // A failure, a defect included, is this checkout's outcome alone.
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : Effect.succeed({ _tag: "failed", message: failureMessage(cause) } as const),
      ),
    );
    return finish(cwd, outcome);
  });

  const runWorkspaceAction: GitWorkflowService["Service"]["runWorkspaceAction"] = Effect.fn(
    "GitWorkflowService.runWorkspaceAction",
  )(function* (input, options) {
    const { threadId } = input;
    if (workspace === undefined) {
      return yield* workspaceActionFailure(threadId, "Workspace actions are unavailable.");
    }
    const { projections, projects, folderResolver } = workspace;
    // One message for every repository; a generated message would differ in each.
    if (input.action === "commit" && input.commitMessage === undefined) {
      return yield* workspaceActionFailure(
        threadId,
        "Committing every repository needs a message.",
      );
    }
    const thread = yield* projections
      .getThread(threadId)
      .pipe(
        Effect.mapError((cause) =>
          workspaceActionFailure(threadId, "Could not read the thread.", cause),
        ),
      );
    if (thread.deletedAt !== null) {
      return yield* workspaceActionFailure(threadId, "The thread was deleted.");
    }
    const project = yield* projects.get(thread.projectId, { includeDeleted: true }).pipe(
      Effect.mapError((cause) =>
        workspaceActionFailure(threadId, "Could not read the thread's project.", cause),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(workspaceActionFailure(threadId, "The thread's project no longer exists.")),
          onSome: Effect.succeed,
        }),
      ),
    );
    const checkouts = workspaceGitCheckouts(thread, project);
    const members = input.members;
    const unknown = members?.find(
      (root) => !checkouts.some((checkout) => isSamePath(checkout.repositoryRoot, root)),
    );
    if (unknown !== undefined) {
      return yield* workspaceActionFailure(
        threadId,
        `${unknown} is not one of this thread's repositories.`,
      );
    }
    const chosen =
      members === undefined
        ? checkouts
        : checkouts.filter((checkout) =>
            members.some((root) => isSamePath(root, checkout.repositoryRoot)),
          );
    // Each checkout is its own operation; one failing never stops the others.
    const results = yield* Effect.forEach(
      chosen,
      (checkout) => runInCheckout(input, checkout, folderResolver, options),
      { concurrency: 4 },
    );
    return { results };
  });

  return GitWorkflowService.of({
    repositoryRoot: Effect.fn("GitWorkflowService.repositoryRoot")(function (cwd) {
      return registry.detect({ cwd }).pipe(
        Effect.map((handle) => (handle?.kind === "git" ? handle.repository.rootPath : null)),
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation: "GitWorkflowService.repositoryRoot",
              cwd,
              detail: "Failed to detect a VCS repository for this Git workflow.",
              cause,
            }),
        ),
      );
    }),
    hasCommit: Effect.fn("GitWorkflowService.hasCommit")(function (input) {
      return ensureGitCommand("GitWorkflowService.hasCommit", input.cwd).pipe(
        Effect.andThen(
          git.execute({
            operation: "GitWorkflowService.hasCommit",
            cwd: input.cwd,
            args: ["rev-parse", "--verify", `${input.refName}^{commit}`],
            allowNonZeroExit: true,
          }),
        ),
        Effect.map((result) => result.exitCode === 0),
      );
    }),
    hasRefNamed: Effect.fn("GitWorkflowService.hasRefNamed")(function (input) {
      // Pattern characters would widen the ref match.
      return /[*?[\\]/.test(input.refName)
        ? Effect.succeed(false)
        : ensureGitCommand("GitWorkflowService.hasRefNamed", input.cwd).pipe(
            Effect.andThen(
              git.execute({
                operation: "GitWorkflowService.hasRefNamed",
                cwd: input.cwd,
                args: [
                  "for-each-ref",
                  "--count=1",
                  "--format=%(refname)",
                  `refs/**/${input.refName}`,
                ],
              }),
            ),
            Effect.map((result) => result.stdout.trim().length > 0),
          );
    }),
    status: Effect.fn("GitWorkflowService.status")(function (input) {
      return detectGitRepositoryForStatus("GitWorkflowService.status", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository ? gitManager.status(input) : Effect.succeed(nonRepositoryStatus()),
        ),
      );
    }),
    localStatus: Effect.fn("GitWorkflowService.localStatus")(function (input, options) {
      return detectGitRepositoryForStatus("GitWorkflowService.localStatus", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository
            ? gitManager.localStatus(input, options)
            : Effect.succeed(nonRepositoryLocalStatus()),
        ),
      );
    }),
    currentBranch: Effect.fn("GitWorkflowService.currentBranch")(function* (cwd) {
      if (!(yield* detectGitRepositoryForStatus("GitWorkflowService.currentBranch", cwd))) {
        return null;
      }
      return yield* readCheckoutBranch(cwd);
    }),
    upstreamDivergence: Effect.fn("GitWorkflowService.upstreamDivergence")(function* (cwd) {
      const details = yield* git.statusDetailsRemote(cwd, { refreshUpstream: false });
      return details.hasUpstream && details.branch !== null
        ? {
            refName: details.branch,
            aheadCount: details.aheadCount,
            behindCount: details.behindCount,
            details,
          }
        : null;
    }),
    remoteStatus: Effect.fn("GitWorkflowService.remoteStatus")(function (input, options) {
      return detectGitRepositoryForStatus("GitWorkflowService.remoteStatus", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository ? gitManager.remoteStatus(input, options) : Effect.succeed(null),
        ),
      );
    }),
    invalidateLocalStatus: gitManager.invalidateLocalStatus,
    invalidateRemoteStatus: gitManager.invalidateRemoteStatus,
    readStatusRefreshRefs: git.readStatusRefreshRefs,
    readStatusPoll: git.readStatusPoll,
    readRefSnapshot: git.readRefSnapshot,
    invalidateStatus: gitManager.invalidateStatus,
    headPath: Effect.fn("GitWorkflowService.headPath")(function* (cwd) {
      // Clients keep watching threads whose worktree was removed; spawning there fails noisily.
      if (!(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))) return null;
      return yield* git
        .execute({
          operation: "GitWorkflowService.headPath",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--git-path", "HEAD"],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() || null : null)),
          Effect.orElseSucceed(() => null),
        );
    }),
    pullCurrentBranch: Effect.fn("GitWorkflowService.pullCurrentBranch")(function (cwd) {
      return withPullCheckoutLease(
        "GitWorkflowService.pullCurrentBranch",
        cwd,
        git.pullCurrentBranch(cwd),
      );
    }),
    autoPullDefaultBranch: Effect.fn("GitWorkflowService.autoPullDefaultBranch")(
      function (cwd, expectedBranch) {
        return withPullCheckoutLease(
          "GitWorkflowService.autoPullDefaultBranch",
          cwd,
          Effect.gen(function* () {
            const local = yield* git.statusDetailsLocal(cwd, {
              includeNumstat: false,
              fullStatCheck: true,
            });
            if (
              !local.isRepo ||
              local.branch !== expectedBranch ||
              !local.hasUpstream ||
              local.aheadCount > 0 ||
              local.behindCount <= 0
            )
              return "checkout-changed" as const;
            if (!local.isDefaultBranch) return "not-on-default-branch" as const;
            if (local.hasWorkingTreeChanges) return "working-tree-changes" as const;
            return yield* git.pullCurrentBranch(cwd);
          }),
        );
      },
    ),
    runStackedAction: Effect.fn("GitWorkflowService.runStackedAction")(function (input, options) {
      return ensureGit("GitWorkflowService.runStackedAction", input.cwd).pipe(
        Effect.flatMap((handle) => canonicalPath(handle.repository.rootPath)),
        Effect.flatMap((cwd) =>
          withGitActionLease(cwd, (withLocalChanges) =>
            gitManager.runStackedAction(input, { ...options, withLocalChanges }),
          ),
        ),
      );
    }),
    runWorkspaceAction,
    resolvePullRequest: routeGitManager(
      "GitWorkflowService.resolvePullRequest",
      gitManager.resolvePullRequest,
    ),
    preparePullRequestThread: Effect.fn("GitWorkflowService.preparePullRequestThread")(
      function (input, options) {
        return ensureGit("GitWorkflowService.preparePullRequestThread", input.cwd).pipe(
          Effect.flatMap((handle) =>
            input.mode === "local"
              ? withCheckoutLease(
                  handle.repository.rootPath,
                  (options?.beforeCheckout ?? Effect.void).pipe(
                    Effect.andThen(gitManager.preparePullRequestThread(input)),
                  ),
                )
              : gitManager.preparePullRequestThread(input),
          ),
        );
      },
    ),
    listRefs: Effect.fn("GitWorkflowService.listRefs")(function (input) {
      return detectGitRepositoryForCommand("GitWorkflowService.listRefs", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository ? git.listRefs(input) : Effect.succeed(nonRepositoryListRefs()),
        ),
      );
    }),
    createWorktree: Effect.fn("GitWorkflowService.createWorktree")(function (input, options) {
      return ensureGitCommand("GitWorkflowService.createWorktree", input.cwd).pipe(
        Effect.andThen(gitManager.createWorktree(input, options)),
      );
    }),
    prepareWorktreeCheckout: gitManager.prepareWorktreeCheckout,
    updateWorktreeSubmodules: Effect.fn("GitWorkflowService.updateWorktreeSubmodules")(
      function (input) {
        return ensureGitCommand("GitWorkflowService.updateWorktreeSubmodules", input.cwd).pipe(
          Effect.andThen(gitManager.updateWorktreeSubmodules(input)),
        );
      },
    ),
    listLocalBranchNames: Effect.fn("GitWorkflowService.listLocalBranchNames")(function (cwd) {
      return ensureGitCommand("GitWorkflowService.listLocalBranchNames", cwd).pipe(
        Effect.andThen(git.listLocalBranchNames(cwd)),
      );
    }),
    fetchRemote: Effect.fn("GitWorkflowService.fetchRemote")(function (input) {
      return ensureGitCommand("GitWorkflowService.fetchRemote", input.cwd).pipe(
        Effect.andThen(git.fetchRemote(input)),
      );
    }),
    remoteExists: Effect.fn("GitWorkflowService.remoteExists")(function (input) {
      return ensureGitCommand("GitWorkflowService.remoteExists", input.cwd).pipe(
        Effect.andThen(git.remoteExists(input)),
      );
    }),
    remoteBranchExists: Effect.fn("GitWorkflowService.remoteBranchExists")(function (input) {
      return ensureGitCommand("GitWorkflowService.remoteBranchExists", input.cwd).pipe(
        Effect.andThen(git.remoteBranchExists(input)),
      );
    }),
    resolvePrimaryRemoteName: Effect.fn("GitWorkflowService.resolvePrimaryRemoteName")(
      function (cwd) {
        return ensureGitCommand("GitWorkflowService.resolvePrimaryRemoteName", cwd).pipe(
          Effect.andThen(git.resolvePrimaryRemoteName(cwd)),
        );
      },
    ),
    resolvePublishedBranchRef: Effect.fn("GitWorkflowService.resolvePublishedBranchRef")(
      function (cwd, branch) {
        return ensureGitCommand("GitWorkflowService.resolvePublishedBranchRef", cwd).pipe(
          Effect.andThen(git.resolvePublishedBranchRef(cwd, branch)),
        );
      },
    ),
    resolveRemoteTrackingCommit: Effect.fn("GitWorkflowService.resolveRemoteTrackingCommit")(
      function (input) {
        return ensureGitCommand("GitWorkflowService.resolveRemoteTrackingCommit", input.cwd).pipe(
          Effect.andThen(git.resolveRemoteTrackingCommit(input)),
        );
      },
    ),
    resolveWorktreeBaseRemote: Effect.fn("GitWorkflowService.resolveWorktreeBaseRemote")(
      function (input) {
        return ensureGitCommand("GitWorkflowService.resolveWorktreeBaseRemote", input.cwd).pipe(
          Effect.andThen(git.resolveWorktreeBaseRemote(input)),
        );
      },
    ),
    fetchWorktreeBaseCommit: Effect.fn("GitWorkflowService.fetchWorktreeBaseCommit")(
      function (input) {
        return ensureGitCommand("GitWorkflowService.fetchWorktreeBaseCommit", input.cwd).pipe(
          Effect.andThen(git.fetchWorktreeBaseCommit(input)),
        );
      },
    ),
    resolveDefaultBranchName: Effect.fn("GitWorkflowService.resolveDefaultBranchName")(
      function (cwd, remoteName) {
        return ensureGitCommand("GitWorkflowService.resolveDefaultBranchName", cwd).pipe(
          Effect.andThen(git.resolveDefaultBranchName(cwd, remoteName)),
        );
      },
    ),
    // A bare project has no work tree to resolve; the driver checks the worktree belongs to `cwd`.
    removeWorktree: git.removeWorktree,
    pruneWorktrees: Effect.fn("GitWorkflowService.pruneWorktrees")(function (input) {
      return ensureGitCommand("GitWorkflowService.pruneWorktrees", input.cwd).pipe(
        Effect.andThen(git.pruneWorktrees(input)),
      );
    }),
    removeKeepingHead: Effect.fn("GitWorkflowService.removeKeepingHead")(function (input, removal) {
      return ensureGitCommand("GitWorkflowService.removeKeepingHead", input.path).pipe(
        Effect.andThen(git.removeKeepingHead(input, removal)),
      );
    }),
    findSavedWorktreeHead: Effect.fn("GitWorkflowService.findSavedWorktreeHead")(function (input) {
      return ensureGitCommand("GitWorkflowService.findSavedWorktreeHead", input.cwd).pipe(
        Effect.andThen(git.findSavedWorktreeHead(input)),
      );
    }),
    forgetWorktreeHead: Effect.fn("GitWorkflowService.forgetWorktreeHead")(function (input) {
      return ensureGitCommand("GitWorkflowService.forgetWorktreeHead", input.cwd).pipe(
        Effect.andThen(git.forgetWorktreeHead(input)),
      );
    }),
    deleteLocalBranch: Effect.fn("GitWorkflowService.deleteLocalBranch")(function (input) {
      return ensureGitCommand("GitWorkflowService.deleteLocalBranch", input.cwd).pipe(
        Effect.andThen(git.deleteLocalBranch(input)),
      );
    }),
    createRef: Effect.fn("GitWorkflowService.createRef")(function (input, options) {
      return ensureGitCommand("GitWorkflowService.createRef", input.cwd).pipe(
        Effect.flatMap((handle) =>
          input.switchRef
            ? withCheckoutLease(
                handle.repository.rootPath,
                (options?.beforeCheckout ?? Effect.void).pipe(Effect.andThen(git.createRef(input))),
              )
            : git.createRef(input),
        ),
      );
    }),
    switchRef: Effect.fn("GitWorkflowService.switchRef")(function (input, options) {
      return ensureGitCommand("GitWorkflowService.switchRef", input.cwd).pipe(
        Effect.flatMap((handle) =>
          withCheckoutLease(
            handle.repository.rootPath,
            (options?.beforeCheckout ?? Effect.void).pipe(
              Effect.andThen(Effect.scoped(git.switchRef(input))),
            ),
          ),
        ),
      );
    }),
    renameBranch: Effect.fn("GitWorkflowService.renameBranch")(function (input) {
      return ensureGit("GitWorkflowService.renameBranch", input.cwd).pipe(
        Effect.andThen(git.renameBranch(input)),
      );
    }),
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const gitManager = yield* GitManager.GitManager;
  return yield* makeWithGitManager(gitManager, {
    projections: yield* ProjectionStore.ProjectionStoreV2,
    projects: yield* ProjectStore.ProjectStoreV2,
    folderResolver: yield* WorkspaceFolderResolver.WorkspaceFolderResolver,
  });
});

export const layer = Layer.effect(GitWorkflowService, make);

/**
 * Git-only workflow layer backed directly by `GitVcsDriver` without requiring `GitManager`
 * (pull-request / stacked-action operations fail if called).
 */
export const layerGitOnly = Layer.effect(
  GitWorkflowService,
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const unsupported = (op: string) => Effect.die(`GitWorkflowService.layerGitOnly: ${op}`);
    return yield* makeWithGitManager({
      status: () => unsupported("status"),
      localStatus: () => unsupported("localStatus"),
      remoteStatus: () => unsupported("remoteStatus"),
      invalidateLocalStatus: () => Effect.void,
      invalidateRemoteStatus: () => Effect.void,
      invalidateStatus: () => Effect.void,
      resolvePullRequest: () => unsupported("resolvePullRequest"),
      preparePullRequestThread: () => unsupported("preparePullRequestThread"),
      runStackedAction: () => unsupported("runStackedAction"),
      createWorktree: (input, options) => git.createWorktree(input, options),
      prepareWorktreeCheckout: git.prepareWorktreeCheckout,
      updateWorktreeSubmodules: (input) => git.updateWorktreeSubmodules(input.worktreePath),
    });
  }),
);
