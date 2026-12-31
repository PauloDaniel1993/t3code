import {
  CheckpointId,
  CheckpointScopeId,
  ProviderThreadId,
  ThreadId,
  type CommandId,
} from "@t3tools/contracts/baseSchemas";
import {
  isIntermediateCheckpointBaseline,
  latestProviderTurnForAttempt,
  repositoryRewindCheckpoint,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as ServerConfig from "../config.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { addSavedCheckout } from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import { makeCheckoutLeaseKeys } from "./checkoutLease.ts";
import { makeManagedWorktreeRecreation } from "./managedWorktreeRecreation.ts";
import {
  creationOrder,
  makeRecreateMissingWorktrees,
  WorktreeRecreateError,
} from "./WorktreeSetService.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  restoreIsolationRefusal,
  isCheckpointRestoreIsolated,
  fileRestoreRefusal,
  fileRestoreRefusalMessage,
  fileRestoreRefusalReason,
} from "./CheckpointRestoreSafety.ts";
import { checkpointRestoreParts } from "./CheckpointScopeParts.ts";
import {
  CheckpointRestoreError,
  CheckpointServiceV2,
  type FileRestoreRefusal,
} from "./CheckpointService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import {
  isRuntimePolicyAboveCeilingError,
  probeUnavailableFolderPaths,
  RuntimePolicyV2,
} from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as Cause from "effect/Cause";

export const ROLLBACK_FAILED_MESSAGE =
  "The provider could not roll back this conversation. Try again; if it keeps failing, check the provider and server logs.";

/** The message for a rewind whose conversation was rolled back but whose files weren't all restored. */
function filesNotRestoredMessage(input: {
  readonly restoredFolders: ReadonlyArray<string>;
  readonly unrestoredFolders: ReadonlyArray<string>;
}): string {
  if (input.unrestoredFolders.length === 0) {
    return "The conversation was rewound, but its files couldn't be restored.";
  }
  const restored =
    input.restoredFolders.length === 0
      ? ""
      : ` Files in ${input.restoredFolders.join(", ")} were restored.`;
  return `The conversation was rewound, but files in ${input.unrestoredFolders.join(", ")} couldn't be restored.${restored}`;
}

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-provider-changed",
      "provider-turn-unavailable",
      "unexpected-failure",
      "file-restore-refused",
      "files-not-restored",
    ]),
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    /** What the user sees for a refused or partial file restore. */
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "rollback-target-invalid":
        return `Rollback target ${this.checkpointId} for provider thread ${this.providerThreadId} on thread ${this.threadId} is incomplete or invalid.`;
      case "active-provider-changed":
        return `Active provider changed before rollback target ${this.checkpointId} could execute on thread ${this.threadId}.`;
      case "provider-turn-unavailable":
        return `Provider turn for rollback target ${this.checkpointId} is unavailable on provider thread ${this.providerThreadId}.`;
      case "file-restore-refused":
      case "files-not-restored":
        return this.detail ?? ROLLBACK_FAILED_MESSAGE;
      case "unexpected-failure":
        return ROLLBACK_FAILED_MESSAGE;
    }
  }
}

const isCheckpointRollbackExecutionError = Schema.is(CheckpointRollbackExecutionError);
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);

/**
 * Refused or partial restores name their folders, and a held Git index lock
 * gets its own explanation. Internal ids and raw Git failures stay private.
 */
export function rollbackFailureClientMessage(error: CheckpointRollbackExecutionError): string {
  if (isRuntimePolicyAboveCeilingError(error.cause)) return error.cause.message;
  const restoreCause = isCheckpointRestoreError(error.cause) ? error.cause.cause : undefined;
  if (isVcsProcessExitError(restoreCause) && restoreCause.detail === GIT_INDEX_LOCKED_DETAIL) {
    return GIT_INDEX_LOCKED_DETAIL;
  }
  return error.reason === "file-restore-refused" || error.reason === "files-not-restored"
    ? error.message
    : ROLLBACK_FAILED_MESSAGE;
}

/**
 * What a client sees when a rollback gives up. A refused or partial file
 * restore names its folders; any other failure keeps a fixed message, and the
 * worker logs its cause.
 */
export function rollbackFailureMessage(cause: Cause.Cause<unknown>): string {
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason) && isCheckpointRollbackExecutionError(reason.error)) {
      const message = rollbackFailureClientMessage(reason.error);
      if (message !== ROLLBACK_FAILED_MESSAGE) return message;
    }
  }
  return ROLLBACK_FAILED_MESSAGE;
}

export interface CheckpointRollbackServiceV2Shape {
  readonly execute: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly checkpointId: CheckpointId;
    readonly scopeId: CheckpointScopeId;
    readonly restoreFiles?: boolean;
    /** The rewind command: names the request when repositories are reported as left unrestored. */
    readonly requestId?: CommandId;
    readonly requestedAt?: DateTime.Utc;
  }) => Effect.Effect<void, CheckpointRollbackExecutionError>;
}

export class CheckpointRollbackServiceV2 extends Context.Service<
  CheckpointRollbackServiceV2,
  CheckpointRollbackServiceV2Shape
>()("t3/orchestration-v2/CheckpointRollbackService/CheckpointRollbackServiceV2") {}

export const layer: Layer.Layer<
  CheckpointRollbackServiceV2,
  never,
  | CheckpointServiceV2
  | GitWorkflowService.GitWorkflowService
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectionStoreV2
  | ProviderSessionManagerV2
  | RuntimePolicyV2
  | FileSystem.FileSystem
  | Path.Path
  | ProjectStore.ProjectStoreV2
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | TaskFolders.TaskFolders
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  CheckpointRollbackServiceV2,
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointServiceV2;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const eventSink = yield* EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStoreV2;
    const sessions = yield* ProviderSessionManagerV2;
    const runtimePolicy = yield* RuntimePolicyV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const { keys: checkoutLeaseKeys } = yield* makeCheckoutLeaseKeys;
    const recreateManagedWorktrees = yield* makeManagedWorktreeRecreation;
    const recreateMissing = makeRecreateMissingWorktrees({
      fileSystem,
      git: {
        ...gitWorkflow,
        createWorktree: (input) =>
          gitWorkflow.createWorktree(input, { refreshIndexBeforeReturning: true }),
      },
      getProjectRoot: (projectId) =>
        projects.get(projectId).pipe(
          Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
          Effect.orElseSucceed(() => undefined),
        ),
    });

    // Merges `from` into `to` by renaming; an entry `to` already has stays as it is there.
    const moveMissingEntries = Effect.fn("orchestrationV2.checkpointRollback.moveMissingEntries")(
      function* (from: string, to: string) {
        const pending = [{ from, to }];
        for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
          for (const { name, type } of yield* fileSystem.readDirectoryEntries(next.from)) {
            const source = path.join(next.from, name);
            const target = path.join(next.to, name);
            if (!(yield* fileSystem.exists(target))) {
              yield* fileSystem.rename(source, target);
            } else if (
              (type === "Directory" || type === "Unknown") &&
              (yield* fileSystem.lstat(source)).type === "Directory" &&
              (yield* fileSystem.lstat(target)).type === "Directory"
            ) {
              pending.push({ from: source, to: target });
            }
          }
        }
      },
    );

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly checkpointId: CheckpointId;
      readonly scopeId: CheckpointScopeId;
      readonly restoreFiles?: boolean;
      readonly requestId?: CommandId;
      readonly requestedAt?: DateTime.Utc;
    }) {
      // Keep leftovers until the provider opens successfully, including if it reconciles mid-rewind.
      const setAside: Array<{ readonly worktreePath: string; readonly aside: string }> = [];
      const restoredHeads: Array<
        Parameters<typeof gitWorkflow.forgetWorktreeHead>[0] & { readonly worktreePath: string }
      > = [];
      // Move ignored files back into every recreated checkout. A failed move keeps its backup.
      const finishSetAside = (restore: boolean) =>
        Effect.forEach(
          setAside.splice(0).reverse(),
          ({ worktreePath, aside }) =>
            (restore
              ? fileSystem
                  .remove(worktreePath, { recursive: true, force: true })
                  .pipe(Effect.andThen(fileSystem.rename(path.join(aside, "folder"), worktreePath)))
              : moveMissingEntries(path.join(aside, "folder"), worktreePath)
            ).pipe(
              Effect.andThen(fileSystem.remove(aside, { recursive: true, force: true })),
              Effect.catchCause((cause) =>
                Effect.logWarning("Edit from here left a worktree folder set aside", {
                  worktreePath,
                  setAside: path.join(aside, "folder"),
                  cause,
                }),
              ),
            ),
          { discard: true },
        );
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const replaced = new Set(setAside.map(({ worktreePath }) => worktreePath));
          yield* finishSetAside(true);
          yield* Effect.forEach(
            restoredHeads.filter(({ worktreePath }) => !replaced.has(worktreePath)),
            ({ cwd, saved }) => gitWorkflow.forgetWorktreeHead({ cwd, saved }),
            { discard: true },
          ).pipe(Effect.ignore({ log: true }));
        }),
      );
      const context = yield* projections.getCheckpointRollbackContext(input.threadId, input);
      if (context.thread.deletedAt !== null) return;
      const invalidTarget = () =>
        new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      if (context.hasActiveRun === true) return yield* invalidTarget();
      const { providerThread, checkpoint, scope, targetAttempt, runsToRollback } = context;
      const restoreFiles = input.restoreFiles !== false;
      const { worktreePath, branch } = context.thread;
      const recordedTaskFolder =
        worktreePath === null ? null : yield* taskFolders.find(worktreePath);
      const foreignTaskFolder =
        recordedTaskFolder !== null && recordedTaskFolder.projectId !== context.thread.projectId;
      const taskFolder =
        foreignTaskFolder ||
        context.thread.worktrees !== undefined ||
        context.thread.workspaceFolders !== undefined ||
        checkpoint?.parts !== undefined
          ? null
          : recordedTaskFolder;
      // A linked project folder is not a repository: it has no snapshot, by design.
      const linkedProjectFolder = taskFolder !== null && !taskFolder.projectIsWorktree;
      if (
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        checkpoint === undefined ||
        scope === undefined ||
        // A repository's checkpoints follow the thread's; they are not a place to rewind to.
        typeof scope.repositoryPath === "string" ||
        checkpoint.scopeId !== scope.id ||
        // Missing or failed snapshots support conversation rewind; missing ones also restoring a
        // task folder's repositories.
        checkpoint.status === "stale" ||
        (taskFolder !== null &&
          restoreFiles &&
          checkpoint.status !== "ready" &&
          !(checkpoint.status === "missing" && linkedProjectFolder))
      ) {
        return yield* invalidTarget();
      }
      if (
        providerThread.id !== context.thread.activeProviderThreadId ||
        providerThread.providerInstanceId !== context.thread.modelSelection.instanceId
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "active-provider-changed",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }

      const sharedWorkspace = () =>
        new CheckpointRollbackExecutionError({
          reason: "file-restore-refused",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          detail: fileRestoreRefusalMessage({ reason: "shared", folders: [] }),
        });
      const refuseFileRestore = (refusal: FileRestoreRefusal) => {
        const rewound = runsToRollback.length === 0;
        return new CheckpointRollbackExecutionError({
          reason: rewound ? "files-not-restored" : "file-restore-refused",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          detail: rewound
            ? `The conversation was rewound, but its files weren't restored. ${fileRestoreRefusalReason(refusal)}`
            : fileRestoreRefusalMessage(refusal),
        });
      };
      const parts = checkpointRestoreParts(scope, checkpoint);
      const partTargets = parts.flatMap((part) =>
        part.ref === null
          ? []
          : [
              {
                scope: { id: scope.id, cwd: part.cwd },
                checkpoint: {
                  ordinalWithinScope: checkpoint.ordinalWithinScope,
                  ref: part.ref,
                  status: part.status,
                },
              },
            ],
      );
      if (foreignTaskFolder && restoreFiles) return yield* sharedWorkspace();

      const expectedDriver = providerThread.nativeThreadRef?.driver ?? providerThread.driver;
      const { providerSessionId } = providerThread;
      const ensureProviderCanOpen = Effect.suspend(() =>
        sessions.checkCompatible({
          providerSessionId,
          instanceId: context.thread.modelSelection.instanceId,
          expectedDriver,
        }),
      );
      const trySavedCheckout = Effect.fnUntraced(function* (checkout: {
        readonly cwd: string;
        readonly worktreePath: string;
        readonly branch: string;
      }) {
        const { cwd, worktreePath, branch } = checkout;
        yield* gitWorkflow.pruneWorktrees({ cwd, path: worktreePath, branch });
        const saved = yield* addSavedCheckout(gitWorkflow, checkout, {
          refreshIndexBeforeReturning: true,
        });
        if (saved === null) return false;
        restoredHeads.push({ cwd, saved, worktreePath });
        return true;
      });
      const recreateCheckout = Effect.fnUntraced(function* (
        checkout: Parameters<typeof trySavedCheckout>[0],
      ) {
        if (yield* trySavedCheckout(checkout)) return;
        const { cwd, worktreePath: checkoutPath, branch: refName } = checkout;
        yield* gitWorkflow.createWorktree(
          { cwd, refName, path: checkoutPath },
          { refreshIndexBeforeReturning: true },
        );
      });

      const intermediateBaseline = isIntermediateCheckpointBaseline(checkpoint);
      const rewindHandoff = context.rewindHandoff;
      if (intermediateBaseline && (restoreFiles || rewindHandoff?.delivery?.status !== "inline")) {
        return yield* invalidTarget();
      }
      const targetOrdinal = checkpoint.appRunOrdinal ?? checkpoint.ordinalWithinScope;
      const endsKeptWork = restoreFiles && providerThread.rollbackKeptBackgroundWork === true;
      let rollbackTarget: ProviderAdapter.ProviderAdapterRollbackTarget | undefined;
      if (runsToRollback.length === 0 && !endsKeptWork) {
        rollbackTarget = undefined;
      } else if (targetOrdinal === 0 || intermediateBaseline) {
        rollbackTarget = {
          type: "thread_start",
          checkpointId: checkpoint.id,
          appRunOrdinal: 0,
        };
      } else {
        const targetTurn =
          latestProviderTurnForAttempt(context.providerTurns, targetAttempt?.id) ??
          context.providerTurns.find((turn) => turn.id === targetAttempt?.providerTurnId);
        if (
          targetAttempt === undefined ||
          targetTurn === undefined ||
          targetTurn.providerThreadId !== providerThread.id
        ) {
          return yield* new CheckpointRollbackExecutionError({
            reason: "provider-turn-unavailable",
            threadId: input.threadId,
            providerThreadId: input.providerThreadId,
            checkpointId: input.checkpointId,
          });
        }
        const { attempt } = yield* projections.getProviderControlContext(input.threadId, {
          providerThreadId: providerThread.id,
          providerTurnId: targetTurn.id,
          attemptId: targetAttempt.id,
        });
        const message =
          attempt === undefined
            ? undefined
            : yield* projections.getRunMessage(input.threadId, attempt.runId);
        rollbackTarget = {
          type: "provider_turn",
          checkpointId: checkpoint.id,
          appRunOrdinal: targetOrdinal,
          providerTurn: targetTurn,
          ...(message === undefined ? {} : { message }),
        };
      }

      if (taskFolder !== null) {
        const isolated = isCheckpointRestoreIsolated(context.thread, scope, taskFolder, {
          fileSystem,
          projections,
          projects,
          path,
        });
        if (restoreFiles && !(yield* isolated)) return yield* sharedWorkspace();
        if (branch !== null) {
          yield* ensureProviderCanOpen;
          // Cleanup can remove any of the folder's checkouts; the linked project folder has none.
          yield* taskFolders.restore({
            taskFolder,
            branch,
            projectCommands: TaskFolders.projectCommandsForLink(context.thread.linkOrigin),
            recreate: ({ repositoryPath, worktreePath: checkoutPath }) =>
              recreateCheckout({ cwd: repositoryPath, worktreePath: checkoutPath, branch }),
          });
          // A layout command can change where a repository path resolves.
          if (restoreFiles && !(yield* isolated)) return yield* sharedWorkspace();
        }
      } else if (!foreignTaskFolder) {
        const managedPaths: string[] = [];
        yield* recreateManagedWorktrees(context.thread, (managed) =>
          Effect.sync(() => {
            managedPaths.push(
              ...(managed.worktrees?.map((member) => member.path) ??
                (managed.worktreePath === null ? [] : [managed.worktreePath])),
            );
          }),
        );
        const leftoverPaths = restoreFiles
          ? yield* Effect.filter(managedPaths, (location) =>
              fileSystem
                .exists(location)
                .pipe(
                  Effect.flatMap((exists) =>
                    exists
                      ? fileSystem
                          .exists(path.join(location, ".git"))
                          .pipe(Effect.map((git) => !git))
                      : Effect.succeed(false),
                  ),
                ),
            )
          : [];
        const leftovers = leftoverPaths.filter(
          (location) =>
            !leftoverPaths.some((other) => {
              if (location === other) return false;
              const relative = path.relative(other, location);
              return (
                relative !== "" &&
                relative !== ".." &&
                !relative.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(relative)
              );
            }),
        );
        if (leftovers.length > 0) {
          // Replacing an outer folder must not sweep an existing nested checkout aside with it.
          const nestedCheckout = yield* Effect.findFirst(managedPaths, (location) =>
            leftovers.some((outer) => location !== outer && isWithinRoot(path, location, outer))
              ? fileSystem.exists(path.join(location, ".git"))
              : Effect.succeed(false),
          );
          if (Option.isSome(nestedCheckout)) return yield* invalidTarget();
        }
        const missing = yield* Effect.filter(managedPaths, (location) =>
          fileSystem.exists(location).pipe(Effect.map((exists) => !exists)),
        );
        if (leftovers.length > 0 || missing.length > 0) {
          if (restoreFiles) {
            const refusal = yield* restoreIsolationRefusal(context.thread, parts, {
              fileSystem,
              projections,
              projects,
              path,
            });
            if (refusal !== undefined) return yield* refuseFileRestore(refusal);
            if (checkpoint.parts !== undefined && context.thread.worktrees !== undefined) {
              const rebuilding = new Set([...leftoverPaths, ...missing]);
              const sourceByWorktree = new Map(
                context.thread.worktrees.map((member) => [member.path, member.repositoryRoot]),
              );
              const preflight = yield* checkpoints.preflightRestore({
                scope,
                checkpoint: {
                  ...checkpoint,
                  parts: parts.map((part) =>
                    rebuilding.has(part.cwd)
                      ? { ...part, cwd: sourceByWorktree.get(part.cwd) ?? part.cwd }
                      : part,
                  ),
                },
              });
              if (preflight !== undefined) return yield* refuseFileRestore(preflight);
              yield* checkpoints.validateRestore({
                targets: partTargets.filter((target) => !rebuilding.has(target.scope.cwd)),
              });
            }
          }
          yield* ensureProviderCanOpen;
          yield* Effect.uninterruptible(
            Effect.forEach(
              leftovers,
              (worktreePath) =>
                Effect.gen(function* () {
                  const aside = yield* fileSystem.makeTempDirectory({
                    directory: path.dirname(worktreePath),
                    prefix: ".t3-replaced-",
                  });
                  yield* fileSystem
                    .rename(worktreePath, path.join(aside, "folder"))
                    .pipe(
                      Effect.tapError(() =>
                        fileSystem
                          .remove(aside, { recursive: true, force: true })
                          .pipe(Effect.ignore),
                      ),
                    );
                  setAside.push({ worktreePath, aside });
                }),
              { discard: true },
            ),
          );
          yield* recreateManagedWorktrees(context.thread, (managed) =>
            Effect.gen(function* () {
              const { projectId, workspaceFolders, worktreePath, branch } = managed;
              if (managed.worktrees === undefined) {
                if (
                  worktreePath === null ||
                  branch === null ||
                  (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true)))
                )
                  return;
                const cwd =
                  workspaceFolders?.[0]?.path ??
                  Option.getOrUndefined(
                    yield* projects.get(projectId).pipe(Effect.orElseSucceed(Option.none)),
                  )?.workspaceRoot;
                if (
                  cwd === undefined ||
                  !(yield* trySavedCheckout({ cwd, worktreePath, branch }).pipe(
                    Effect.mapError(
                      (cause) =>
                        new WorktreeRecreateError({
                          threadId: input.threadId,
                          path: worktreePath,
                          cause,
                        }),
                    ),
                  ))
                )
                  yield* recreateMissing(managed);
                return;
              }
              for (const member of creationOrder(managed.worktrees)) {
                const { repositoryRoot: cwd, path: worktreePath, branch } = member;
                if (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true)))
                  continue;
                if (
                  !(yield* trySavedCheckout({ cwd, worktreePath, branch }).pipe(
                    Effect.mapError(
                      (cause) =>
                        new WorktreeRecreateError({
                          threadId: input.threadId,
                          path: worktreePath,
                          cause,
                        }),
                    ),
                  ))
                )
                  yield* recreateMissing({ ...managed, worktrees: [member] });
              }
            }),
          );
        }
      }
      if (restoreFiles && taskFolder === null) {
        const refusal = yield* fileRestoreRefusal(context.thread, scope, checkpoint, {
          checkpoints,
          fileSystem,
          projections,
          projects,
          path,
          allowMissingWorktrees: false,
        });
        if (refusal !== undefined) return yield* refuseFileRestore(refusal);
      }
      // Before the provider conversation changes: a rewind with nothing to restore is refused.
      // Outside a task folder these are the worktree's submodules. They restore with the worktree,
      // from its checkpoint: their own snapshots have gaps, and go when the worktree is removed.
      const readable = restoreFiles
        ? yield* checkpoints.repositoryScopesIfReadable({ ...context.thread, rootScope: scope })
        : [];
      // Unknown repositories are not "none": the rewind would leave their changes unmentioned.
      if (readable === null) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "unexpected-failure",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          cause: new Error("The thread's repositories could not be read."),
        });
      }
      const repositories = readable;
      const recorded =
        repositories.length === 0
          ? []
          : (yield* projections.getCheckpointContext(input.threadId)).checkpoints;
      const ownTargets = taskFolder === null ? [] : repositories;
      const repositoryTargets = ownTargets.flatMap((repository) => {
        const target = repositoryRewindCheckpoint(
          recorded.filter((candidate) => candidate.scopeId === repository.id),
          targetOrdinal,
        );
        return target === null ? [] : [{ scope: repository, checkpoint: target }];
      });
      // Changed by a discarded run, with no snapshot of how it was before: left as it is.
      const changedWithoutTarget = repositories.filter(
        (repository) =>
          !repositoryTargets.some((target) => target.scope.id === repository.id) &&
          recorded.some(
            (candidate) =>
              candidate.scopeId === repository.id &&
              candidate.ordinalWithinScope > targetOrdinal &&
              candidate.status !== "stale" &&
              (candidate.status === "ready" || candidate.runId !== null),
          ),
      );
      const restoredWithWorktree =
        taskFolder !== null
          ? []
          : yield* Effect.filter(changedWithoutTarget, (submodule) =>
              checkpoints.hasSnapshot({ cwd: submodule.cwd, checkpointRef: checkpoint.ref }),
            );
      const unrestorable = changedWithoutTarget.filter(
        (repository) => !restoredWithWorktree.includes(repository),
      );
      if (unrestorable.length > 0) {
        yield* Effect.logWarning("Edit from here cannot restore repositories without a snapshot", {
          threadId: input.threadId,
          repositories: unrestorable.map((repository) => repository.cwd),
        });
      }
      const restoreTargets = [
        ...(checkpoint.status === "ready" ? [{ scope, checkpoint }] : []),
        ...repositoryTargets,
      ];
      if (restoreFiles) {
        const targets = checkpoint.parts === undefined ? restoreTargets : partTargets;
        if (targets.length === 0) return yield* invalidTarget();
        yield* checkpoints.validateRestore({
          targets: [
            ...targets,
            ...restoredWithWorktree.map((submodule) => ({ scope: submodule, checkpoint })),
          ],
        });
      }
      let snapshot = { providerThread };
      // A file-only retry can still stop work an earlier conversation rewind kept.
      if (rollbackTarget !== undefined) {
        const modelSelection = context.thread.modelSelection;
        const existingSession = context.providerSession;
        const nonTruncatingProvider =
          existingSession?.capabilities.threads.canRollbackThread === true &&
          existingSession.capabilities.checkpointing.providerCanRollbackConversation === false;
        let session: ProviderAdapter.ProviderAdapterSessionRuntime | undefined;
        if (nonTruncatingProvider) {
          yield* ensureProviderCanOpen;
          session = Option.getOrUndefined(yield* sessions.get(providerSessionId));
        } else {
          const folderScope = yield* runtimePolicy.resolve({
            thread: context.thread,
            modelSelection,
            unavailableFolderPaths: yield* probeUnavailableFolderPaths(context.thread).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
            ),
          });
          const folderAccess = yield* Effect.result(
            runtimePolicy.requireWorkspaceFolderAccess({
              threadId: input.threadId,
              providerInstanceId: modelSelection.instanceId,
              scope: folderScope,
            }),
          );
          session = yield* sessions.open({
            threadId: input.threadId,
            providerSessionId: providerThread.providerSessionId,
            modelSelection,
            expectedDriver,
            runtimePolicy:
              folderAccess._tag === "Success"
                ? folderScope
                : {
                    ...folderScope,
                    additionalDirectories: [],
                    ...(folderScope.workspace === undefined
                      ? {}
                      : { workspace: { ...folderScope.workspace, extraRoots: [] } }),
                  },
            ...(context.providerSession === undefined
              ? {}
              : { resumeFromSession: context.providerSession }),
            ...(providerThread.nativeThreadRef?.nativeId == null
              ? {}
              : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
            ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
              ? {}
              : {
                  initialProviderItemIdentityVersion:
                    providerThread.nativeMetadata.itemIdentityVersion,
                }),
          });
        }
        yield* finishSetAside(false);
        const rolledBackAttemptIds = new Set(context.rolledBackAttemptIds);
        const providerThreadTurns = context.providerTurns.filter(
          (turn) =>
            turn.providerThreadId === providerThread.id &&
            (turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId)),
        );
        // A first prompt stopped before the provider started has no native conversation to rewind.
        const providerNeverStarted =
          providerThread.nativeThreadRef?.nativeId == null && providerThreadTurns.length === 0;
        if (!providerNeverStarted) {
          if (session === undefined) {
            const { deliveredInstructions: _discarded, ...nativeMetadata } =
              providerThread.nativeMetadata ?? {};
            snapshot = {
              providerThread: {
                ...providerThread,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                ...(providerThread.nativeMetadata === null ? {} : { nativeMetadata }),
                status: "not_loaded",
              },
            };
          } else {
            snapshot = yield* session.rollbackThread({
              providerThread,
              target: rollbackTarget,
              providerThreadTurns,
              restoreFiles,
            });
          }
        }
      } else {
        yield* finishSetAside(false);
      }
      const makeEvent = <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
        Effect.map(
          ids.allocate.event({ threadId: event.threadId }),
          (id) =>
            ({
              ...event,
              id,
            }) as Event,
        );
      // The conversation is committed once the provider has rewound, before any
      // file is touched. Codex rewinds by a turn count, so rolling the provider
      // back again on a retry would lose more turns.
      // Serialize the provider-thread replacement with normal command writes.
      const committed = yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          // A concurrent checkpoint.capture can commit between the initial load and this lock.
          const freshContext = yield* projections.getCheckpointRollbackContext(
            input.threadId,
            input,
          );
          if (freshContext.thread.deletedAt !== null) return null;
          if (
            freshContext.providerThread === undefined ||
            freshContext.providerThread.id !== freshContext.thread.activeProviderThreadId ||
            freshContext.providerThread.providerInstanceId !==
              freshContext.thread.modelSelection.instanceId
          ) {
            return yield* new CheckpointRollbackExecutionError({
              reason: "active-provider-changed",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
            });
          }
          const rewoundAt = yield* DateTime.now;
          const conversation: Array<OrchestrationV2DomainEvent> = [];
          // First, so a client that sees the runs rolled back already knows what was left.
          if (input.requestId !== undefined && unrestorable.length > 0) {
            conversation.push(
              yield* makeEvent({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: freshContext.thread.providerInstanceId,
                occurredAt: rewoundAt,
                payload: {
                  ...freshContext.thread,
                  rollbackUnrestored: {
                    requestId: input.requestId,
                    repositories: unrestorable.map(
                      (repository) => repository.label ?? path.basename(repository.cwd),
                    ),
                  },
                  updatedAt: rewoundAt,
                },
              }),
            );
          }
          conversation.push(
            yield* makeEvent({
              type: "provider-thread.updated",
              threadId: input.threadId,
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              occurredAt: rewoundAt,
              payload: {
                ...snapshot.providerThread,
                // A rewind can replace the native session. Queued and starting runs still point at this row.
                id: providerThread.id,
                createdAt: providerThread.createdAt,
                // Usage measured before the rewind counts discarded turns; the kept turns' reports remain.
                contextUsage: null,
                ...(intermediateBaseline
                  ? { firstRunOrdinal: providerThread.firstRunOrdinal }
                  : {}),
                lastRunOrdinal: targetOrdinal === 0 ? null : targetOrdinal,
                updatedAt: rewoundAt,
              },
            }),
          );
          const freshRewindHandoff = freshContext.rewindHandoff;
          const handoffsToClear = [
            ...(freshRewindHandoff === undefined ? [] : [freshRewindHandoff]),
            ...(freshContext.discardedInlineHandoffs ?? []).filter(
              (candidate) => candidate.id !== freshRewindHandoff?.id,
            ),
          ];
          for (const discarded of handoffsToClear) {
            // Inline history was part of the discarded prompt, even if the native session kept its id.
            const { delivery: _discarded, ...handoff } = discarded;
            conversation.push(
              yield* makeEvent({
                type: "context-handoff.updated",
                threadId: input.threadId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: rewoundAt,
                payload: {
                  ...handoff,
                  toProviderThreadId: providerThread.id,
                  updatedAt: rewoundAt,
                },
              }),
            );
          }
          // Every reader skips superseded plans, so the discarded turn's tasks and plan stop showing.
          for (const plan of freshContext.discardedPlans ?? []) {
            conversation.push(
              yield* makeEvent({
                type: "plan.updated",
                threadId: input.threadId,
                ...(plan.runId === null ? {} : { runId: plan.runId }),
                nodeId: plan.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: rewoundAt,
                payload: { ...plan, status: "superseded" },
              }),
            );
          }
          const rootNodesById = new Map(freshContext.rootNodes.map((node) => [node.id, node]));
          for (const run of freshContext.runsToRollback) {
            const rootNode =
              run.rootNodeId === null ? undefined : rootNodesById.get(run.rootNodeId);
            conversation.push(
              yield* makeEvent({
                type: "run.updated",
                threadId: input.threadId,
                runId: run.id,
                ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: rewoundAt,
                payload: { ...run, status: "rolled_back", completedAt: rewoundAt },
              }),
            );
            if (rootNode !== undefined) {
              conversation.push(
                yield* makeEvent({
                  type: "node.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: rewoundAt,
                  payload: { ...rootNode, status: "rolled_back", completedAt: rewoundAt },
                }),
              );
            }
          }
          yield* eventSink.write({ events: conversation });
          return freshContext;
        }),
      );
      if (committed === null) return;
      const { staleCheckpoints } = committed;

      if (restoreFiles) {
        // The provider can take time to rewind, and a new thread can bind in that gap.
        const isolated =
          taskFolder === null
            ? (yield* restoreIsolationRefusal(
                committed.thread,
                checkpointRestoreParts(scope, checkpoint),
                {
                  fileSystem,
                  projections,
                  projects,
                  path,
                },
              )) === undefined
            : yield* isCheckpointRestoreIsolated(committed.thread, scope, taskFolder, {
                fileSystem,
                projections,
                projects,
                path,
              });
        if (!isolated) {
          return yield* new CheckpointRollbackExecutionError({
            reason: "files-not-restored",
            threadId: input.threadId,
            providerThreadId: input.providerThreadId,
            checkpointId: input.checkpointId,
            detail: fileRestoreRefusalMessage({ reason: "shared", folders: [] }),
          });
        }
        const restore =
          checkpoint.parts !== undefined
            ? checkpoints.restoreParts({
                scope,
                checkpoint,
                ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                ...(input.requestedAt === undefined ? {} : { requestedAt: input.requestedAt }),
              })
            : checkpoints.restore({
                targets: restoreTargets,
                scopes: [scope, ...ownTargets],
                ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
                ...(input.requestedAt === undefined ? {} : { requestedAt: input.requestedAt }),
              });
        yield* restore.pipe(
          Effect.catchTags({
            CheckpointRestoreError: (error) =>
              Effect.fail(
                new CheckpointRollbackExecutionError({
                  reason: "files-not-restored",
                  threadId: input.threadId,
                  providerThreadId: input.providerThreadId,
                  checkpointId: input.checkpointId,
                  detail: filesNotRestoredMessage({
                    restoredFolders: error.restoredFolders ?? [],
                    unrestoredFolders: error.unrestoredFolders ?? [],
                  }),
                  cause: error,
                }),
              ),
          }),
        );
      }

      // The rolled-back turns' checkpoints go stale last, so a client waiting
      // on them knows the files are back too.
      if (context.thread.workspaceFolders === undefined && context.thread.worktrees === undefined) {
        yield* checkpoints.discardRepositorySnapshots({
          rootScope: scope,
          thread: committed.thread,
          ordinals: [
            ...new Set([
              ...committed.runsToRollback.map((run) => run.ordinal),
              ...staleCheckpoints.map((stale) => stale.ordinalWithinScope),
            ]),
          ],
        });
      }
      if (staleCheckpoints.length === 0) return;
      // Conversation and files are both back; a ref left behind costs only disk.
      const staleRoot = staleCheckpoints.filter(
        (stale) => stale.scopeId === scope.id && stale.status !== "missing",
      );
      if (staleRoot.length > 0)
        yield* checkpoints.deleteStaleRefs({ scope, checkpoints: staleRoot }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("orchestration V2 stale checkpoint refs kept after a rewind", {
              threadId: input.threadId,
              cause: String(cause),
            }),
          ),
        );
      const staleAt = yield* DateTime.now;
      const stale = yield* Effect.forEach(staleCheckpoints, (staleCheckpoint) =>
        makeEvent({
          type: "checkpoint.captured",
          threadId: input.threadId,
          ...(staleCheckpoint.runId === null ? {} : { runId: staleCheckpoint.runId }),
          nodeId: staleCheckpoint.nodeId,
          providerInstanceId: providerThread.providerInstanceId,
          occurredAt: staleAt,
          payload: { ...staleCheckpoint, status: "stale" },
        }),
      );
      yield* threadCommands.withLock(input.threadId, eventSink.write({ events: stale }));
    }, Effect.scoped);

    return CheckpointRollbackServiceV2.of({
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(
        function* (input) {
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId);
          const locations = [
            ...(thread.worktrees ?? []).map((member) => member.path),
            ...(thread.worktreePath === null ? [] : [thread.worktreePath]),
          ];
          const leases = yield* checkoutLeaseKeys(locations);
          const rollback = leases.reduceRight(
            (effect, location) => withWorkspaceLease(location, effect),
            execute(input),
          );
          const roots = leases.filter(
            (location) =>
              !leases.some((other) => {
                if (other === location) return false;
                const relative = path.relative(other, location);
                return (
                  relative !== "" &&
                  relative !== ".." &&
                  !relative.startsWith(`..${path.sep}`) &&
                  !path.isAbsolute(relative)
                );
              }),
          );
          yield* input.restoreFiles === false
            ? rollback
            : roots.reduceRight(
                (effect, location) =>
                  withCheckpointRestoreReservation(fileSystem, path, location, effect),
                rollback,
              );
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isCheckpointRollbackExecutionError(cause)
                ? cause
                : new CheckpointRollbackExecutionError({
                    reason: "unexpected-failure",
                    threadId: input.threadId,
                    providerThreadId: input.providerThreadId,
                    checkpointId: input.checkpointId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
