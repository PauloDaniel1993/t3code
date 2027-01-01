import { CommandId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadWorkspaceFolder,
  type OrchestrationV2ThreadWorktree,
} from "@t3tools/contracts/orchestrationV2";
import {
  type Project,
  PROJECT_TRACKED_FOLDERS_MAX,
  type ProjectCreatePayload,
  type ProjectImportWorkspaceFilePayload,
  type ProjectSnapshot,
  type ProjectTrackedFolder,
  type ProjectUpdatePayload,
  type WorkspaceFileDiagnostic,
  type WorkspaceFileStatus,
  WorkspaceFileUnavailableError,
  type WorkspaceFolderEntry,
  WorkspacePrimaryFolderUnavailableError,
} from "@t3tools/contracts/project";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import {
  isWindowsAbsolutePath,
  isWslSharePath,
  normalizeProjectPathForComparison,
} from "@t3tools/shared/path";
import * as CliError from "effect/cli/CliError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { withCommandMetrics } from "../observability/Metrics.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  decodeProjectCommandRejection,
  encodeProjectCommandRejection,
  planProjectCommand,
  type ProjectCommand,
  type ProjectCommandIdentities,
  projectCommandIdentities,
} from "../orchestration-v2/ProjectCommands.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { planThreadDeletion } from "../orchestration-v2/ThreadDeletion.ts";
import { planThreadWorkspaceUpdate } from "../orchestration-v2/ThreadWorkspaceBinding.ts";
import * as ServerSettings from "../serverSettings.ts";
import { deletedProjectOverridePatch } from "../provider/ProjectSettingsOverrideSweep.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as WorkspaceFiles from "./WorkspaceFiles.ts";
import type * as WorkspaceFolderResolver from "./WorkspaceFolderResolver.ts";
import { makeIsWorktreeContainer } from "./worktreeContainer.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import {
  discoverFolders,
  mergeProjectFolders,
  projectFolders,
  sameProjectFolders,
} from "../workspace/WorkspaceFolders.ts";
import * as ProjectTodos from "../todos/ProjectTodos.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { allocateFolderLabels, isSamePath } from "@t3tools/shared/workspaceFolders";

export interface ProjectCreateInput extends ProjectCreatePayload {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
}

export interface ProjectUpdateInput extends ProjectUpdatePayload {
  readonly expectedMissingWorkspaceRoot?: string;
  /** Threads working in a folder under the old root continue in the same folder under the new one. */
  readonly moveThreadFolders?: boolean;
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  /** Added to, and removed by path from, the list the project has when the update commits. */
  readonly trackFolders?: ReadonlyArray<ProjectTrackedFolder> | undefined;
  readonly untrackFolders?: ReadonlyArray<string> | undefined;
}

export interface ProjectBootstrapInput extends ProjectCreateInput {}

export interface ProjectImportWorkspaceFileInput extends ProjectImportWorkspaceFilePayload {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
}

export interface ProjectLinkWorkspaceFileInput {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly workspaceFilePath: string;
}

export interface ProjectUnlinkWorkspaceFileInput {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
}

/**
 * Why a workspace file is read again from outside: a project's first activation
 * after server start (`load`), or an explicit Refresh.
 */
export type WorkspaceFileRefreshReason = "load" | "refresh";

/**
 * Every reason a workspace file is read: a public one, a change its watch saw,
 * a new thread binding its folders, or the read that follows an import or link.
 */
type WorkspaceFileSyncReason = WorkspaceFileRefreshReason | "watch" | "bind" | "linked";

export interface ProjectRefreshWorkspaceFileInput {
  readonly projectId: ProjectId;
  readonly reason: WorkspaceFileRefreshReason;
}

export interface ProjectDeleteInput {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly force?: boolean;
  readonly expectedThreadIds?: ReadonlyArray<ThreadId>;
  readonly snapshotSequence?: number;
}

export class ProjectNotFoundError extends Schema.TaggedError<ProjectNotFoundError>()(
  "ProjectNotFoundError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project ${this.projectId} was not found.`;
  }
}

export class ProjectConflictError extends Schema.TaggedError<ProjectConflictError>()(
  "ProjectConflictError",
  {
    projectId: ProjectId,
    workspaceRoot: Schema.String,
    conflictingProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Workspace ${this.workspaceRoot} already belongs to project ${this.conflictingProjectId}.`;
  }
}

export class ProjectFileConflictError extends Schema.TaggedError<ProjectFileConflictError>()(
  "ProjectFileConflictError",
  {
    projectId: ProjectId,
    workspaceFile: Schema.String,
    conflictingProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Workspace file ${this.workspaceFile} is already linked to project ${this.conflictingProjectId}.`;
  }
}

/** A request the service can't carry out as asked, such as a workspace-file change mixed with other edits. */
export class ProjectInvalidRequestError extends Schema.TaggedError<ProjectInvalidRequestError>()(
  "ProjectInvalidRequestError",
  {
    projectId: ProjectId,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ProjectNotEmptyError extends Schema.TaggedError<ProjectNotEmptyError>()(
  "ProjectNotEmptyError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project ${this.projectId} is not empty.`;
  }
}

/** A change the project's rules refuse, such as an invalid script ID: the caller's input is wrong, nothing failed. */
export class ProjectInvalidError extends Schema.TaggedError<ProjectInvalidError>()(
  "ProjectInvalidError",
  { projectId: ProjectId, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ProjectOperationError extends Schema.TaggedError<ProjectOperationError>()(
  "ProjectOperationError",
  {
    operation: Schema.Literals([
      "normalize-workspace",
      "read-project",
      "list-projects",
      "list-threads",
      "delete-thread",
      "bind-threads",
      "dispatch-project-command",
    ]),
    projectId: Schema.optional(ProjectId),
    workspaceRoot: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project operation '${this.operation}' failed${this.projectId === undefined ? "" : ` for ${this.projectId}`}.`;
  }
}

export type ProjectServiceError =
  | ProjectNotFoundError
  | ProjectConflictError
  | ProjectFileConflictError
  | ProjectInvalidRequestError
  | ProjectNotEmptyError
  | ProjectInvalidError
  | ProjectOperationError
  | WorkspaceFileUnavailableError;

export class ProjectService extends Context.Service<
  ProjectService,
  {
    readonly create: (input: ProjectCreateInput) => Effect.Effect<Project, ProjectServiceError>;
    readonly bootstrap: (
      input: ProjectBootstrapInput,
    ) => Effect.Effect<
      { readonly project: Project; readonly created: boolean },
      ProjectServiceError
    >;
    /** A `workspaceFilePath` links or unlinks, and must come without other edits. */
    readonly update: (input: ProjectUpdateInput) => Effect.Effect<Project, ProjectServiceError>;
    /**
     * Create a project linked to a VS Code workspace file, at its first folder.
     * The file and that folder must be usable; nothing is created on disk.
     */
    readonly importWorkspaceFile: (
      input: ProjectImportWorkspaceFileInput,
    ) => Effect.Effect<Project, ProjectServiceError>;
    /**
     * Link a plain project to a workspace file whose first folder is the
     * project's own, or relink a linked project to another file. Its own file
     * again is a Refresh. Threads bound before keep their folders.
     */
    readonly linkWorkspaceFile: (
      input: ProjectLinkWorkspaceFileInput,
    ) => Effect.Effect<Project, ProjectServiceError>;
    /**
     * Return a linked project to one folder at its primary, even when the file
     * is gone. Threads keep their folders; worktrees and history stay.
     */
    readonly unlinkWorkspaceFile: (
      input: ProjectUnlinkWorkspaceFileInput,
    ) => Effect.Effect<Project, ProjectServiceError>;
    /**
     * Read a linked project's workspace file again. A changed definition is one
     * project update; a missing, unreadable or invalid file keeps the folders
     * the project has and shows in `workspaceFileStatus`, blocking new threads
     * until it recovers. A plain project is returned as it is.
     */
    readonly refreshWorkspaceFile: (
      input: ProjectRefreshWorkspaceFileInput,
    ) => Effect.Effect<Project, ProjectServiceError>;
    /** Watch and load every linked project's workspace file. Run once at server start. */
    readonly watchWorkspaceFiles: Effect.Effect<void, ProjectOperationError>;
    /**
     * The folder snapshot a new thread of a linked project binds, from its
     * workspace file read now and its folders probed now; undefined for a
     * plain project, whose threads bind none.
     */
    readonly snapshotWorkspaceFolders: (
      projectId: ProjectId,
    ) => Effect.Effect<
      ReadonlyArray<OrchestrationV2ThreadWorkspaceFolder> | undefined,
      ProjectServiceError | WorkspacePrimaryFolderUnavailableError
    >;
    /**
     * Settles a freshly cloned project on its folder: `subdirectory` when the checkout has it,
     * the checkout itself otherwise.
     */
    readonly finishClone: (input: {
      readonly projectId: ProjectId;
      readonly workspaceRoot: string;
      readonly subdirectory: string | null;
    }) => Effect.Effect<Project, ProjectServiceError>;
    readonly delete: (input: ProjectDeleteInput) => Effect.Effect<Project, ProjectServiceError>;
    readonly getById: (
      projectId: ProjectId,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<Project>, ProjectOperationError>;
    readonly getByWorkspaceRoot: (
      workspaceRoot: string,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<Project>, ProjectOperationError>;
    /**
     * Where to scan `cwd`'s workspace inventory. A thread's removed managed worktree scans its
     * project, which turn start recreates the worktree from; anything else, or a failure, is `cwd`.
     */
    readonly workspaceScanDirectory: (cwd: string) => Effect.Effect<string>;
    readonly snapshot: Effect.Effect<ProjectSnapshot, ProjectOperationError>;
    /**
     * A page of active projects in creation order, each with its repository
     * identity resolved, so a caller can match projects by repository. Workspace
     * folder facts come from the cache.
     */
    readonly listPage: (input: {
      readonly cursor: number;
      readonly limit: number;
    }) => Effect.Effect<
      { readonly projects: ReadonlyArray<Project>; readonly nextCursor: number | null },
      ProjectOperationError
    >;
    /** Active projects that use exactly this folder, including linked secondaries. */
    readonly listProjectsUsingFolder: (
      folderPath: string,
    ) => Effect.Effect<ReadonlyArray<Project>, ProjectOperationError>;
    /**
     * An active project's shell with its immediately available repository
     * identity; missing identity resolves in the background.
     */
    readonly getShell: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectOperationError>;
    readonly listShells: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, ProjectOperationError>;
    /** Monotonic counter bumped whenever projects or their workspace/tracked folders change. */
    readonly topologyRevision: Effect.Effect<number>;
  }
>()("t3/project/ProjectService") {}

const FOLDER_SYNC_INTERVAL_MS = 30_000;

export const make = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const taskFolders = yield* Effect.serviceOption(TaskFolderStore.TaskFolderStore);
  const sql = yield* SqlClient.SqlClient;
  const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const threadProjections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const legacyImporter = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const workspaceFiles = yield* WorkspaceFiles.WorkspaceFiles;
  const home = yield* HostProcess.HomeDirectory;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const isWorktreeContainer = yield* makeIsWorktreeContainer.pipe(
    Effect.provide(ProcessRunner.layer),
  );
  const scope = yield* Effect.scope;
  // Commands for one project run in order. A command also holds every root and
  // workspace file it claims or releases, roots before files, so two projects
  // can never both own one.
  const projectLocks = yield* KeyedLock.make<ProjectId>();
  const workspaceLocks = yield* KeyedLock.make<string>();
  const workspaceFileLocks = yield* KeyedLock.make<string>();
  // Serialize workspace-file reads, link changes and new bindings per project so stale reads cannot win.
  // This lock is outermost: never wait for it while holding project, root, file or thread locks.
  const workspaceFileSyncLocks = yield* KeyedLock.make<ProjectId>();
  let topologyRevision = 0;

  const toProject = (
    row: ProjectStore.ProjectRow,
    enrichment: ProjectEnrichmentService.ProjectEnrichment | null,
    workspaceFileFields: Pick<Project, "workspaceFile" | "folders" | "workspaceFileStatus">,
  ): Project => ({
    id: row.projectId,
    title: row.title,
    workspaceRoot: row.workspaceRoot,
    ...workspaceFileFields,
    repositoryIdentity: enrichment?.repositoryIdentity ?? null,
    faviconPath: row.faviconPath ?? enrichment?.faviconPath ?? null,
    defaultModelSelection: row.defaultModelSelection,
    defaultThreadEnvMode: row.defaultThreadEnvMode,
    autoPull: row.autoPull,
    projectIcon: row.projectIcon,
    scripts: row.scripts,
    trackedFolders: row.trackedFolders,
    pinnedAt: row.pinnedAt,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  });

  // Clients read `trackedFolders` off the project, so the stored list is brought back in step
  // with the disk when a project is read, at most this often. Server work reads the disk itself.
  const folderSyncDue = new Map<ProjectId, number>();
  const scanningRoots = new Set<string>();
  // A snapshot forks one sync per project. Run them one at a time to bound filesystem work.
  const folderScans = yield* Semaphore.make(1);
  const syncFolders = Effect.fn("ProjectService.syncFolders")(function* (
    row: ProjectStore.ProjectRow,
  ) {
    if (row.workspaceFile !== null) return;
    const now = yield* Clock.currentTimeMillis;
    // A pending filesystem read can outlive the refresh interval and still hold a libuv worker.
    if ((folderSyncDue.get(row.projectId) ?? 0) > now || scanningRoots.has(row.workspaceRoot))
      return;
    scanningRoots.add(row.workspaceRoot);
    folderSyncDue.set(row.projectId, now + FOLDER_SYNC_INTERVAL_MS);
    const discovered = yield* discoverFolders(row.workspaceRoot).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      folderScans.withPermits(1),
      Effect.ensuring(Effect.sync(() => scanningRoots.delete(row.workspaceRoot))),
    );
    if (sameProjectFolders(mergeProjectFolders(discovered, row.trackedFolders), row.trackedFolders))
      return;
    const command = {
      type: "project.meta.update",
      commandId: CommandId.make(`project-folders:${row.projectId}:${now}`),
      projectId: row.projectId,
    } as const;
    // `row` was read before the scan: an update since then may have added or removed a folder.
    yield* commit(command, (current) => {
      if (
        current?.deletedAt !== null ||
        current.workspaceFile !== null ||
        current.workspaceRoot !== row.workspaceRoot
      )
        return Effect.succeed(null);
      const trackedFolders = mergeProjectFolders(discovered, current.trackedFolders);
      return Effect.succeed(
        sameProjectFolders(trackedFolders, current.trackedFolders)
          ? null
          : { ...command, trackedFolders },
      );
    });
  });

  const hydrate = Effect.fn("ProjectService.hydrate")(function* (row: ProjectStore.ProjectRow) {
    if (row.deletedAt === null) {
      yield* syncFolders(row).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
    }
    const enrichment =
      row.deletedAt === null
        ? yield* projectEnrichment.getAvailable(row.workspaceRoot)
        : yield* projectEnrichment.peek(row.workspaceRoot);
    const { folders, ...workspaceFile } = ProjectStore.workspaceFileFields(row);
    const workspaceFileStatus =
      folders === undefined || row.deletedAt !== null
        ? undefined
        : yield* projectEnrichment.getWorkspaceFileStatus(row.projectId);
    return toProject(row, enrichment, {
      ...workspaceFile,
      ...(folders === undefined
        ? {}
        : {
            folders:
              row.deletedAt === null
                ? yield* projectEnrichment.getAvailableFolders(folders)
                : folders,
          }),
      ...(workspaceFileStatus === undefined ? {} : { workspaceFileStatus }),
    });
  });

  const readRow = (projectId: ProjectId, options?: { readonly includeDeleted?: boolean }) =>
    projects
      .get(projectId, options)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
        ),
      );

  const normalizeWorkspaceRoot = (input: {
    readonly projectId?: ProjectId;
    readonly workspaceRoot: string;
    readonly createIfMissing?: boolean;
  }) =>
    workspacePaths
      // Project roots are stored trimmed (TrimmedNonEmptyString), so lookups and creates must match.
      .normalizeWorkspaceRoot(input.workspaceRoot.trim(), {
        createIfMissing: input.createIfMissing ?? false,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProjectOperationError({
              operation: "normalize-workspace",
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
              workspaceRoot: input.workspaceRoot,
              cause,
            }),
        ),
      );

  const rejectWorktreeContainer = Effect.fn("ProjectService.rejectWorktreeContainer")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
  ) {
    if (!(yield* isWorktreeContainer(workspaceRoot))) return;
    return yield* new ProjectInvalidError({
      projectId,
      detail: `${workspaceRoot} holds a repository's worktrees but is not a checkout itself. Add one of its worktrees as the project instead.`,
    });
  });
  // A folder may be missing from disk: it shows as missing until it is restored or removed.
  const withDiscovered = (workspaceRoot: string, added: ReadonlyArray<ProjectTrackedFolder>) =>
    projectFolders({ workspaceRoot, trackedFolders: added }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const normalizeTrackedFolders = Effect.fn("ProjectService.normalizeTrackedFolders")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
    folders: ReadonlyArray<ProjectTrackedFolder>,
    known: ReadonlyArray<ProjectTrackedFolder> = [],
  ) {
    const invalid = (detail: string) => Effect.fail(new ProjectInvalidError({ projectId, detail }));
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
    // Compared by what a symlink points at, so an alias cannot pass for another folder.
    const realRoot = yield* realPath(workspaceRoot);
    const normalized: Array<ProjectTrackedFolder> = [];
    const seen = new Set<string>();
    // The server finds the repositories inside the project folder itself; callers add the rest.
    for (const folder of folders.filter((entry) => entry.discovered !== true)) {
      if (!path.isAbsolute(folder.path)) {
        return yield* invalid(`Tracked folder '${folder.path}' must be an absolute path.`);
      }
      const folderPath = path.resolve(folder.path);
      const real = yield* realPath(folderPath);
      if (isWithinRoot(path, workspaceRoot, folderPath) || isWithinRoot(path, realRoot, real)) {
        return yield* invalid(
          isSamePath(folderPath, workspaceRoot) || isSamePath(real, realRoot)
            ? "The project's own folder is always part of it; track other folders."
            : `Tracked folder '${folderPath}' contains the project's own folder.`,
        );
      }
      const identity = isWindowsAbsolutePath(real) ? real.toLowerCase() : real;
      if (seen.has(identity)) {
        return yield* invalid(`Tracked folder '${folderPath}' is listed twice.`);
      }
      seen.add(identity);
      normalized.push({ path: folderPath, name: folder.name });
    }
    if (normalized.length > PROJECT_TRACKED_FOLDERS_MAX) {
      return yield* invalid(
        `A project tracks at most ${PROJECT_TRACKED_FOLDERS_MAX} added folders; ${normalized.length} were given.`,
      );
    }
    // Only a folder being added has to be there: one already tracked may have gone missing since.
    return yield* Effect.forEach(
      normalized.filter(
        (folder) => !known.some((existing) => isSamePath(existing.path, folder.path)),
      ),
      (folder) =>
        fileSystem.stat(folder.path).pipe(
          Effect.map((info) => info.type === "Directory"),
          Effect.orElseSucceed(() => false),
          Effect.flatMap((isFolder) =>
            isFolder ? Effect.void : invalid(`'${folder.path}' is not a folder on this machine.`),
          ),
        ),
      { discard: true },
    ).pipe(Effect.andThen(withDiscovered(workspaceRoot, normalized)));
  });

  // Git for Windows can't trust an index written inside the distro and rereads every file across the
  // share, so git status can hit its timeout. Checked before normalizing, which already stats the share.
  const rejectWslSharePath = Effect.fn("ProjectService.rejectWslSharePath")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
  ) {
    if (!isWslSharePath(workspaceRoot) || !(yield* HostProcess.isWindows)) return;
    return yield* new ProjectInvalidError({
      projectId,
      detail: `${workspaceRoot.trim()} is inside WSL. Add it to the WSL backend instead of the Windows one.`,
    });
  });

  const commit = Effect.fn("ProjectService.commit")(function* (
    initial: ProjectCommand,
    // Decides the command from the row as it is under the project's lock; null commits nothing.
    // It must keep the command's type and workspace root, which pick the locks.
    refine?: (
      current: ProjectStore.ProjectRow | undefined,
    ) => Effect.Effect<ProjectCommand | null, ProjectServiceError>,
    // Runs under the same lock just before the command first commits; a failure commits nothing,
    // so a retry runs it again, while a retry of a committed command skips it.
    beforeCommit?: Effect.Effect<void, ProjectOperationError>,
    // Runs in the command's transaction, so it is committed or undone with it.
    withinCommit?: Effect.Effect<void, ProjectNotEmptyError | SqlError.SqlError>,
  ) {
    const { projectId } = initial;
    const dispatchError = (cause: unknown) =>
      new ProjectOperationError({ operation: "dispatch-project-command", projectId, cause });
    const planAndCommit = Effect.fn("ProjectService.planAndCommit")(function* (
      project: ProjectStore.ProjectRow | undefined,
      identities: ProjectCommandIdentities,
      command: ProjectCommand,
    ) {
      const workspaceOwner =
        identities.claimedRoot === undefined
          ? undefined
          : Option.getOrUndefined(
              yield* projects
                .findActiveByWorkspaceRoot(identities.claimedRoot)
                .pipe(Effect.mapError(dispatchError)),
            );
      const workspaceFileOwner =
        identities.claimedFile === undefined
          ? undefined
          : Option.getOrUndefined(
              yield* projects
                .findActiveByWorkspaceFile(identities.claimedFile)
                .pipe(Effect.mapError(dispatchError)),
            );
      const now = yield* DateTime.now;
      const eventId = yield* idAllocator.allocate
        .event({ commandId: command.commandId })
        .pipe(Effect.mapError(dispatchError));
      const planned = planProjectCommand({
        command,
        state: { project, workspaceOwner, workspaceFileOwner },
        eventId,
        now,
      });
      if (Result.isSuccess(planned)) {
        const { receipt } = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const committedCommand = yield* eventSink.commitProjectCommand({
              commandId: command.commandId,
              projectId,
              commandType: command.type,
              acceptedAt: now,
              event: planned.success,
              ...(beforeCommit === undefined ? {} : { beforeCommit }),
              ...(withinCommit === undefined ? {} : { withinCommit }),
            });
            if (
              committedCommand.committed &&
              (planned.success.type === "project.created" ||
                planned.success.type === "project.deleted" ||
                planned.success.payload.workspaceRoot !== undefined ||
                planned.success.payload.workspaceFile !== undefined ||
                planned.success.payload.folders !== undefined ||
                planned.success.payload.trackedFolders !== undefined)
            ) {
              topologyRevision += 1;
            }
            return committedCommand;
          }),
        );
        return { receipt };
      }
      const receipt = yield* eventSink.commitRejectedProjectCommand({
        commandId: command.commandId,
        projectId,
        commandType: command.type,
        rejectedAt: now,
        error: encodeProjectCommandRejection(planned.failure),
      });
      return { receipt };
    });
    const outcome = yield* projectLocks
      .withLock(
        projectId,
        Effect.gen(function* () {
          const project = Option.getOrUndefined(
            yield* readRow(projectId, { includeDeleted: true }),
          );
          let command = initial;
          if (refine !== undefined) {
            const refined = yield* Effect.exit(refine(project));
            if (Exit.isFailure(refined)) return { refused: refined.cause };
            if (refined.value === null) return null;
            command = refined.value;
          }
          const identities = projectCommandIdentities(command, project);
          // A Windows path names one file in any case, so its lock does too.
          const fileKeys = new Set(
            identities.files.map((file) =>
              isWindowsAbsolutePath(file) ? file.toLowerCase() : file,
            ),
          );
          const locks = [
            ...Array.from(
              new Set(identities.roots.map(normalizeProjectPathForComparison)),
              (root) => [workspaceLocks, root] as const,
            ).toSorted(([, left], [, right]) => left.localeCompare(right)),
            ...Array.from(fileKeys, (file) => [workspaceFileLocks, file] as const).toSorted(
              ([, left], [, right]) => left.localeCompare(right),
            ),
          ];
          // The first lock is outermost, so every command takes them in one order.
          return yield* locks.reduceRight(
            (effect, [executor, key]) => executor.withLock(key, effect),
            planAndCommit(project, identities, command),
          );
        }),
      )
      .pipe(Effect.mapError(dispatchError));
    if (outcome === null) return;
    if ("refused" in outcome) return yield* Effect.failCause(outcome.refused);
    const { receipt } = outcome;
    if (receipt.projectId !== projectId || receipt.commandType !== initial.type) {
      return yield* dispatchError(
        `Command ${initial.commandId} was already used by ${receipt.commandType} for ${receipt.projectId}.`,
      );
    }
    // Retries re-plan against their own effects; the first receipt determines the outcome.
    if (receipt.status === "accepted") return;
    const rejection = Option.getOrUndefined(decodeProjectCommandRejection(receipt.error));
    switch (rejection?._tag) {
      case "ProjectWorkspaceConflictError":
        return yield* new ProjectConflictError({
          projectId,
          workspaceRoot: rejection.workspaceRoot,
          conflictingProjectId: rejection.conflictingProjectId,
        });
      case "ProjectWorkspaceFileConflictError":
        return yield* new ProjectFileConflictError({
          projectId,
          workspaceFile: rejection.workspaceFile,
          conflictingProjectId: rejection.conflictingProjectId,
        });
      case "ProjectCommandMissingProjectError":
        return yield* new ProjectNotFoundError({ projectId });
      case "ProjectCommandInvariantError":
        return yield* new ProjectInvalidError({ projectId, detail: rejection.detail });
      default:
        return yield* dispatchError(
          rejection ?? receipt.error ?? "The command was previously rejected.",
        );
    }
  }, withCommandMetrics);

  const readCommitted = Effect.fn("ProjectService.readCommitted")(function* (projectId: ProjectId) {
    const row = yield* readRow(projectId, { includeDeleted: true });
    if (Option.isNone(row)) {
      return yield* new ProjectOperationError({
        operation: "read-project",
        projectId,
        cause: "The accepted project command did not produce a project row.",
      });
    }
    return yield* hydrate(row.value);
  });

  const getById: ProjectService["Service"]["getById"] = Effect.fn("ProjectService.getById")(
    function* (projectId, options) {
      const row = yield* readRow(projectId, options);
      return Option.isNone(row) ? Option.none() : Option.some(yield* hydrate(row.value));
    },
  );

  const workspaceScanDirectory = Effect.fn("ProjectService.workspaceScanDirectory")(
    function* (cwd: string) {
      if (yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true))) return cwd;
      if (!(yield* isManagedWorktreePath(cwd))) return cwd;
      const snapshot = yield* Effect.flatten(
        threadProjections.readShellSnapshot({ worktreePath: cwd }),
      );
      const thread = [...snapshot.threads, ...snapshot.archivedThreads].find(
        (candidate) => candidate.branch !== null,
      );
      if (thread === undefined) return cwd;
      return Option.getOrUndefined(yield* readRow(thread.projectId))?.workspaceRoot ?? cwd;
    },
    (effect, cwd) => Effect.orElseSucceed(effect, () => cwd),
  );

  const getByWorkspaceRoot: ProjectService["Service"]["getByWorkspaceRoot"] = Effect.fn(
    "ProjectService.getByWorkspaceRoot",
  )(function* (workspaceRoot, options) {
    const normalized = yield* normalizeWorkspaceRoot({ workspaceRoot });
    const row = yield* (
      options?.includeDeleted === true
        ? projects
            .list({ includeDeleted: true })
            .pipe(
              Effect.map((rows) =>
                Option.fromUndefinedOr(
                  rows.find(
                    (row) => row.workspaceFile === null && row.workspaceRoot === normalized,
                  ) ??
                    rows.find(
                      (row) =>
                        row.workspaceFile === null &&
                        normalizeProjectPathForComparison(row.workspaceRoot) ===
                          normalizeProjectPathForComparison(normalized),
                    ),
                ),
              ),
            )
        : projects.findActiveByWorkspaceRoot(normalized)
    ).pipe(
      Effect.mapError((cause) => new ProjectOperationError({ operation: "list-projects", cause })),
    );
    return Option.isNone(row) ? Option.none() : Option.some(yield* hydrate(row.value));
  });

  // Once project settings are folded, project defaults resolve from Settings only, where the app's editor saves them.
  const saveProjectSettings = (
    projectId: ProjectId,
    input: Pick<
      ProjectUpdateInput,
      "scripts" | "defaultModelSelection" | "defaultThreadEnvMode" | "autoPull"
    >,
  ) =>
    input.scripts === undefined &&
    input.defaultModelSelection === undefined &&
    input.defaultThreadEnvMode === undefined &&
    input.autoPull === undefined
      ? Effect.void
      : (() => {
          const patch = {
            ...(input.scripts === undefined ? {} : { defaultProjectScripts: input.scripts }),
            ...(input.defaultModelSelection == null
              ? {}
              : { defaultModelSelection: input.defaultModelSelection }),
            ...(input.defaultThreadEnvMode == null
              ? {}
              : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
            ...(input.autoPull === undefined ? {} : { defaultAutoPull: input.autoPull }),
          };
          return serverSettings
            .updateProjectSettingsOverrides(
              projectId,
              (current) => {
                const entry = { ...current, ...patch };
                // A cleared project default inherits the machine's setting again.
                if (input.defaultModelSelection === null) delete entry.defaultModelSelection;
                if (input.defaultThreadEnvMode === null) delete entry.defaultThreadEnvMode;
                return entry;
              },
              patch,
            )
            .pipe(
              Effect.asVoid,
              Effect.mapError(
                (cause) =>
                  new ProjectOperationError({
                    operation: "dispatch-project-command",
                    projectId,
                    cause,
                  }),
              ),
            );
        })();

  const create: ProjectService["Service"]["create"] = Effect.fn("ProjectService.create")(
    function* (input) {
      yield* rejectWslSharePath(input.projectId, input.workspaceRoot);
      const workspaceRoot = yield* normalizeWorkspaceRoot({
        projectId: input.projectId,
        workspaceRoot: input.workspaceRoot,
        createIfMissing: input.createWorkspaceRootIfMissing ?? false,
      });
      yield* rejectWorktreeContainer(input.projectId, workspaceRoot);
      const trackedFolders = yield* normalizeTrackedFolders(
        input.projectId,
        workspaceRoot,
        input.trackedFolders ?? [],
      );
      yield* commit(
        {
          type: "project.create",
          commandId: input.commandId,
          projectId: input.projectId,
          title: input.title,
          workspaceRoot,
          ...(input.defaultModelSelection === undefined
            ? {}
            : { defaultModelSelection: input.defaultModelSelection }),
          ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
          trackedFolders,
        },
        undefined,
        saveProjectSettings(input.projectId, {
          scripts: input.scripts,
          defaultModelSelection: input.defaultModelSelection,
        }),
      );
      yield* projectEnrichment.invalidate([workspaceRoot]);
      return yield* readCommitted(input.projectId);
    },
  );

  const moveThreadFolders = Effect.fn("ProjectService.moveThreadFolders")(
    function* (projectId: ProjectId, previousRoot: string, workspaceRoot: string) {
      const snapshot = yield* threadProjections.getShellSnapshot({ projectId });
      yield* Effect.forEach(
        [...snapshot.threads, ...snapshot.archivedThreads],
        ({ id: threadId }) =>
          threadCommands.withLock(
            threadId,
            Effect.gen(function* () {
              const thread = yield* threadProjections.getThread(threadId);
              if (
                thread.projectId !== projectId ||
                thread.worktreePath === null ||
                !isWithinRoot(path, thread.worktreePath, previousRoot)
              )
                return;
              yield* eventSink.write({
                events: [
                  {
                    id: yield* idAllocator.allocate.event({ threadId }),
                    type: "thread.metadata-updated",
                    threadId,
                    occurredAt: yield* DateTime.now,
                    payload: {
                      ...thread,
                      worktreePath: path.join(
                        workspaceRoot,
                        path.relative(previousRoot, thread.worktreePath),
                      ),
                    },
                  },
                ],
              });
            }),
          ),
        { discard: true },
      );
    },
    (effect, projectId) =>
      Effect.mapError(
        effect,
        (cause) =>
          new ProjectOperationError({ operation: "dispatch-project-command", projectId, cause }),
      ),
  );

  const update: ProjectService["Service"]["update"] = Effect.fn("ProjectService.update")(
    function* (input) {
      if (input.workspaceFilePath !== undefined) {
        const { commandId, projectId, workspaceFilePath, ...edits } = input;
        if (Object.values(edits).some((value) => value !== undefined)) {
          return yield* new ProjectInvalidRequestError({
            projectId,
            detail: "Change a project's workspace file on its own, without other edits.",
          });
        }
        return yield* workspaceFilePath === null
          ? unlinkWorkspaceFile({ commandId, projectId })
          : linkWorkspaceFile({ commandId, projectId, workspaceFilePath });
      }
      const existing = yield* readRow(input.projectId);
      if (Option.isNone(existing)) {
        return yield* new ProjectNotFoundError({ projectId: input.projectId });
      }
      const previousRoot = existing.value.workspaceRoot;
      if (input.workspaceRoot !== undefined && input.workspaceRoot !== previousRoot) {
        yield* rejectWslSharePath(input.projectId, input.workspaceRoot);
      }
      const workspaceRoot =
        input.workspaceRoot === undefined
          ? previousRoot
          : yield* normalizeWorkspaceRoot({
              projectId: input.projectId,
              workspaceRoot: input.workspaceRoot,
            });
      if (existing.value.workspaceFile !== null && workspaceRoot !== previousRoot) {
        return yield* new ProjectInvalidRequestError({
          projectId: input.projectId,
          detail:
            "A linked project's folders come from its workspace file. Relink or unlink the file to change them.",
        });
      }
      if (workspaceRoot !== previousRoot) {
        yield* rejectWorktreeContainer(input.projectId, workspaceRoot);
        // Before the root: a move that stops halfway is still recognised by its old root and finished.
        if (input.moveThreadFolders === true) {
          yield* moveThreadFolders(input.projectId, previousRoot, workspaceRoot);
        }
      }
      const command = {
        type: "project.meta.update",
        commandId: input.commandId,
        projectId: input.projectId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(workspaceRoot === previousRoot ? {} : { workspaceRoot }),
        ...(input.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: input.defaultModelSelection }),
        ...(input.autoPull === undefined ? {} : { autoPull: input.autoPull }),
        ...(input.projectIcon === undefined ? {} : { projectIcon: input.projectIcon }),
        ...(input.faviconPath === undefined ? {} : { faviconPath: input.faviconPath }),
        ...(input.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
        ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
        ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
        ...(input.archived === undefined ? {} : { archived: input.archived }),
      } as const;
      // Checked against the row under the lock: an update that ran meanwhile may have moved the
      // project's folder or changed what it tracks.
      yield* commit(
        command,
        Effect.fnUntraced(function* (current) {
          if (current === undefined || current.deletedAt !== null) return command;
          if (
            current.workspaceFile !== null &&
            command.workspaceRoot !== undefined &&
            command.workspaceRoot !== current.workspaceRoot
          ) {
            return yield* new ProjectInvalidRequestError({
              projectId: input.projectId,
              detail:
                "A linked project's folders come from its workspace file. Relink or unlink the file to change them.",
            });
          }
          if (input.expectedMissingWorkspaceRoot !== undefined) {
            const root = yield* fileSystem.stat(current.workspaceRoot).pipe(
              Effect.map((stat) => (stat.type === "Directory" ? "present" : "missing")),
              Effect.catch((error) =>
                Effect.succeed(
                  WorkspacePaths.isUnreachableFolder(error) ? "missing" : "unreadable",
                ),
              ),
            );
            if (root === "unreadable") {
              return yield* new ProjectInvalidError({
                projectId: input.projectId,
                detail: `Could not check the project directory: ${current.workspaceRoot}`,
              });
            }
            if (
              current.workspaceRoot !== input.expectedMissingWorkspaceRoot ||
              root === "present"
            ) {
              return yield* new ProjectInvalidError({
                projectId: input.projectId,
                detail: "The project directory is available. Reopen the thread and try again.",
              });
            }
          }
          const root = command.workspaceRoot ?? current.workspaceRoot;
          // An empty relative path also matches spellings that differ only in case on Windows.
          const sameFolder = (left: string, right: string) => path.relative(left, right) === "";
          // Moving the project's folder re-checks the folders it keeps tracking.
          const untracked = input.untrackFolders ?? [];
          const tracking = input.trackFolders ?? [];
          if (
            input.trackedFolders === undefined &&
            untracked.length === 0 &&
            tracking.length === 0 &&
            root === current.workspaceRoot
          )
            return command;
          const listed: ReadonlyArray<ProjectTrackedFolder> =
            input.trackedFolders ?? current.trackedFolders;
          const kept = listed.filter(
            (folder) =>
              folder.discovered !== true &&
              !untracked.some((entry) => sameFolder(entry, folder.path)),
          );
          const trackedFolders = yield* normalizeTrackedFolders(
            input.projectId,
            root,
            [
              ...kept,
              ...tracking.filter(
                (folder) => !kept.some((entry) => sameFolder(entry.path, folder.path)),
              ),
            ],
            current.trackedFolders,
          );
          return { ...command, trackedFolders };
        }),
        saveProjectSettings(input.projectId, input),
      );
      if (workspaceRoot !== previousRoot || input.faviconPath !== undefined) {
        yield* projectEnrichment.invalidate([previousRoot, workspaceRoot]);
      }
      return yield* readCommitted(input.projectId);
    },
  );

  /** Read a workspace file and probe its folders; its first folder must be usable. */
  const readUsableWorkspaceFile = Effect.fn("ProjectService.readUsableWorkspaceFile")(function* (
    projectId: ProjectId,
    workspaceFilePath: string,
  ) {
    const definition = yield* workspaceFiles
      .read(workspaceFilePath)
      .pipe(
        Effect.mapError(
          (error) => new WorkspaceFileUnavailableError({ projectId, diagnostic: error.diagnostic }),
        ),
      );
    const paths = definition.folders.flatMap((folder) =>
      folder.path === undefined ? [] : [folder.path],
    );
    // The parser rejects a file whose first folder isn't a local path.
    const [primary] = yield* projectEnrichment.probeFolders(paths);
    if (primary === undefined || primary.availability !== "available") {
      return yield* new WorkspaceFileUnavailableError({
        projectId,
        diagnostic: {
          code: "primary-unusable",
          message: `The workspace file's first folder is unavailable: ${paths[0] ?? definition.filePath}`,
          entryIndex: 0,
          ...(paths[0] === undefined ? {} : { path: paths[0] }),
        },
      });
    }
    return { ...definition, workspaceRoot: primary.path };
  });

  const defaultWorkspaceTitle = (
    filePath: string,
    primary: WorkspaceFolderEntry | undefined,
  ): string =>
    path
      .basename(filePath)
      .replace(/\.code-workspace$/i, "")
      .trim() ||
    primary?.name.trim() ||
    "Project";

  /**
   * Whether two folder lists define the same workspace, entry for entry. Paths
   * compare as the host compares them, so a case-only respelling on Windows is
   * no change.
   */
  const sameFolders = (
    left: ReadonlyArray<WorkspaceFolderEntry>,
    right: ReadonlyArray<WorkspaceFolderEntry> | null,
  ) =>
    right !== null &&
    left.length === right.length &&
    left.every((folder, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        (folder.path === undefined || other.path === undefined
          ? folder.path === other.path
          : isSamePath(folder.path, other.path)) &&
        folder.uri === other.uri &&
        folder.name === other.name
      );
    });

  /**
   * A workspace file's folders for a project at `workspaceRoot`. A primary
   * that stays at that folder keeps the project's spelling of it, so a
   * different spelling in the file never reads as a move.
   */
  const withProjectPrimary = (
    folders: ReadonlyArray<WorkspaceFolderEntry>,
    workspaceRoot: string,
  ): ReadonlyArray<WorkspaceFolderEntry> => {
    const [primary, ...secondaries] = folders;
    return primary?.path !== undefined && isSamePath(primary.path, workspaceRoot)
      ? [{ ...primary, path: workspaceRoot }, ...secondaries]
      : folders;
  };

  const workspaceFileStatus = (
    diagnostic: WorkspaceFileDiagnostic | undefined,
    liveDetection: boolean,
  ): WorkspaceFileStatus =>
    diagnostic === undefined
      ? { state: "ok", diagnostics: [], liveDetection }
      : {
          state:
            diagnostic.code === "file-not-found" || diagnostic.code === "not-a-file"
              ? "missing"
              : diagnostic.code === "unreadable"
                ? "unreadable"
                : "invalid",
          diagnostics: [diagnostic],
          liveDetection,
        };

  /** Watch a project's workspace file, reading it again after each change. */
  const watchWorkspaceFile = (projectId: ProjectId, filePath: string): Effect.Effect<boolean> =>
    workspaceFiles.watch(
      projectId,
      filePath,
      workspaceFileSyncLocks.withLock(projectId, syncWorkspaceFile(projectId, "watch")).pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          Effect.logWarning("Could not follow a workspace file change", { projectId, error }),
        ),
      ),
    );

  const forgetWorkspaceFile = (projectId: ProjectId) =>
    Effect.all(
      [
        workspaceFiles.unwatch(projectId),
        projectEnrichment.setWorkspaceFileStatus(projectId, undefined),
      ],
      { discard: true },
    );

  // Under the project sync lock, commit usable definition changes atomically and record read health either way.
  // Invalid definitions leave the project unchanged; entry zero determines its primary.
  const syncWorkspaceFile = Effect.fn("ProjectService.syncWorkspaceFile")(function* (
    projectId: ProjectId,
    reason: WorkspaceFileSyncReason,
  ) {
    const existing = yield* readRow(projectId);
    if (Option.isNone(existing)) return yield* new ProjectNotFoundError({ projectId });
    const row = existing.value;
    if (row.workspaceFile === null) return undefined;
    // Refresh always starts the watch afresh, since one can stop without a
    // sign. Load and bind start one that failed or stopped. The watch's own
    // read never does, and import and link have just started theirs.
    if (
      reason === "refresh" ||
      ((reason === "load" || reason === "bind") &&
        !(yield* workspaceFiles.isWatching(projectId, row.workspaceFile)))
    ) {
      yield* watchWorkspaceFile(projectId, row.workspaceFile);
    }
    const read = yield* Effect.result(workspaceFiles.read(row.workspaceFile));
    const liveDetection = yield* workspaceFiles.isWatching(projectId, row.workspaceFile);
    const folders = Result.isSuccess(read)
      ? withProjectPrimary(read.success.folders, row.workspaceRoot)
      : (row.folders ?? []);
    if (Result.isSuccess(read) && !sameFolders(folders, row.folders)) {
      // The parser rejects a file whose first folder isn't a local path.
      const workspaceRoot = folders[0]!.path!;
      const commandId = yield* idAllocator.allocate
        .command({ fixtureName: "workspace-file", commandName: reason })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectOperationError({
                operation: "dispatch-project-command",
                projectId,
                cause,
              }),
          ),
        );
      if (workspaceRoot !== row.workspaceRoot) {
        // Threads a link left unfrozen freeze at the primary before it moves.
        yield* bindThreadsAtLink({
          commandId,
          projectId,
          workspaceRoot: row.workspaceRoot,
          primaryName: row.folders?.[0]?.name ?? folders[0]!.name,
        });
      }
      yield* commit({
        type: "project.meta.update",
        commandId,
        projectId,
        folders,
        ...(workspaceRoot === row.workspaceRoot ? {} : { workspaceRoot }),
        expectedWorkspaceFile: row.workspaceFile,
      });
      if (workspaceRoot !== row.workspaceRoot) {
        yield* projectEnrichment.invalidate([row.workspaceRoot, workspaceRoot]);
      }
    }
    // Load and Refresh probe the folders as well, so their facts catch up,
    // even while the file keeps the project at its last folders.
    if (reason === "load" || reason === "refresh") {
      yield* projectEnrichment.probeFolders(
        folders.flatMap((folder) => (folder.path === undefined ? [] : [folder.path])),
      );
    }
    const diagnostic = Result.isFailure(read) ? read.failure.diagnostic : undefined;
    yield* projectEnrichment.setWorkspaceFileStatus(
      projectId,
      workspaceFileStatus(diagnostic, liveDetection),
    );
    return diagnostic;
  });

  const refreshWorkspaceFile: ProjectService["Service"]["refreshWorkspaceFile"] = Effect.fn(
    "ProjectService.refreshWorkspaceFile",
  )(function* (input) {
    yield* workspaceFileSyncLocks.withLock(
      input.projectId,
      syncWorkspaceFile(input.projectId, input.reason),
    );
    return yield* readCommitted(input.projectId);
  });

  const watchWorkspaceFiles: ProjectService["Service"]["watchWorkspaceFiles"] = Effect.gen(
    function* () {
      const rows = yield* projects
        .list()
        .pipe(
          Effect.mapError(
            (cause) => new ProjectOperationError({ operation: "list-projects", cause }),
          ),
        );
      yield* Effect.forEach(
        rows.filter((row) => row.workspaceFile !== null),
        ({ projectId }) =>
          workspaceFileSyncLocks
            .withLock(projectId, syncWorkspaceFile(projectId, "load"))
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not load a workspace file", { projectId, error }),
              ),
            ),
        { concurrency: 4, discard: true },
      );
    },
  ).pipe(Effect.withSpan("ProjectService.watchWorkspaceFiles"));

  const importWorkspaceFile: ProjectService["Service"]["importWorkspaceFile"] = Effect.fn(
    "ProjectService.importWorkspaceFile",
  )(function* (input) {
    const definition = yield* readUsableWorkspaceFile(input.projectId, input.workspaceFilePath);
    yield* commit({
      type: "project.create",
      commandId: input.commandId,
      projectId: input.projectId,
      title: input.title ?? defaultWorkspaceTitle(definition.filePath, definition.folders[0]),
      workspaceRoot: definition.workspaceRoot,
      workspaceFile: definition.filePath,
      folders: definition.folders,
    });
    yield* projectEnrichment.invalidate([definition.workspaceRoot]);
    // The file is watched from now on, and read again so a change made since
    // the first read isn't missed.
    yield* workspaceFileSyncLocks.withLock(
      input.projectId,
      watchWorkspaceFile(input.projectId, definition.filePath).pipe(
        Effect.andThen(syncWorkspaceFile(input.projectId, "linked")),
      ),
    );
    return yield* readCommitted(input.projectId);
  });

  const linkWorkspaceFile: ProjectService["Service"]["linkWorkspaceFile"] = Effect.fn(
    "ProjectService.linkWorkspaceFile",
  )(function* (input) {
    return yield* workspaceFileSyncLocks.withLock(
      input.projectId,
      Effect.gen(function* () {
        const existing = yield* readRow(input.projectId);
        if (Option.isNone(existing)) {
          return yield* new ProjectNotFoundError({ projectId: input.projectId });
        }
        const row = existing.value;
        // The project's own file again is a Refresh, which keeps the project
        // as it is when the file can't be used.
        if (
          row.workspaceFile !== null &&
          isSamePath(
            WorkspaceFiles.resolveWorkspaceFilePath(input.workspaceFilePath, path, home),
            row.workspaceFile,
          )
        ) {
          yield* syncWorkspaceFile(input.projectId, "refresh");
          return yield* readCommitted(input.projectId);
        }
        const definition = yield* readUsableWorkspaceFile(input.projectId, input.workspaceFilePath);
        const linking = row.workspaceFile === null;
        if (linking && !isSamePath(definition.workspaceRoot, row.workspaceRoot)) {
          return yield* new WorkspaceFileUnavailableError({
            projectId: input.projectId,
            diagnostic: {
              code: "primary-unusable",
              message: `The workspace file's first folder must be this project's folder, ${row.workspaceRoot}. Reorder its folders in VS Code, or import it as a new project.`,
              entryIndex: 0,
              path: definition.workspaceRoot,
            },
          });
        }
        if (!linking) {
          // Threads a link left unfrozen (it was interrupted, or they were created
          // while it committed) freeze at the current primary before it can move.
          yield* bindThreadsAtLink({
            commandId: input.commandId,
            projectId: input.projectId,
            workspaceRoot: row.workspaceRoot,
            primaryName: row.folders?.[0]?.name ?? definition.folders[0]!.name,
          });
        }
        const folders = withProjectPrimary(definition.folders, row.workspaceRoot);
        const workspaceRoot = folders[0]!.path!;
        yield* commit({
          type: "project.meta.update",
          commandId: input.commandId,
          projectId: input.projectId,
          workspaceFile: definition.filePath,
          folders,
          ...(workspaceRoot === row.workspaceRoot ? {} : { workspaceRoot }),
          // Link and relink were decided against this read, primary check included.
          expectedWorkspaceFile: row.workspaceFile,
        });
        if (workspaceRoot !== row.workspaceRoot) {
          yield* projectEnrichment.invalidate([row.workspaceRoot, workspaceRoot]);
        }
        if (linking) {
          yield* bindThreadsAtLink({
            commandId: input.commandId,
            projectId: input.projectId,
            workspaceRoot,
            primaryName: folders[0]!.name,
          });
        }
        // The new file replaces any old one's watch, and is read again like an import's.
        yield* watchWorkspaceFile(input.projectId, definition.filePath);
        yield* syncWorkspaceFile(input.projectId, "linked");
        return yield* readCommitted(input.projectId);
      }),
    );
  });

  const unlinkWorkspaceFile: ProjectService["Service"]["unlinkWorkspaceFile"] = Effect.fn(
    "ProjectService.unlinkWorkspaceFile",
  )(function* (input) {
    // Unlinking is the way back to a plain project, so it works with the file
    // gone. It never touches the disk.
    return yield* workspaceFileSyncLocks.withLock(
      input.projectId,
      Effect.gen(function* () {
        const existing = yield* readRow(input.projectId);
        if (Option.isNone(existing)) {
          return yield* new ProjectNotFoundError({ projectId: input.projectId });
        }
        if (existing.value.workspaceFile !== null) {
          yield* commit({
            type: "project.meta.update",
            commandId: input.commandId,
            projectId: input.projectId,
            workspaceFile: null,
            folders: null,
          });
        }
        yield* forgetWorkspaceFile(input.projectId);
        return yield* readCommitted(input.projectId);
      }),
    );
  });

  /**
   * A thread's snapshot entry for one folder. A folder that was unavailable
   * has no checkout root, so it stays outside git for the thread.
   */
  const snapshotFolder = (
    folder: WorkspaceFolderEntry & { readonly label: string },
    probe: WorkspaceFolderResolver.WorkspaceFolderProbe | undefined,
  ): OrchestrationV2ThreadWorkspaceFolder => {
    const checkout = probe?.availability === "available" ? (probe.vcs ?? null) : undefined;
    return {
      ...(folder.path === undefined ? {} : { path: folder.path }),
      ...(folder.uri === undefined ? {} : { uri: folder.uri }),
      name: folder.name,
      label: folder.label,
      ...(checkout === undefined
        ? {}
        : checkout === null
          ? { checkoutRoot: null }
          : { checkoutRoot: checkout.checkoutRoot, checkoutPrefix: checkout.checkoutPrefix }),
    };
  };

  const snapshotWorkspaceFolders: ProjectService["Service"]["snapshotWorkspaceFolders"] = Effect.fn(
    "ProjectService.snapshotWorkspaceFolders",
  )(function* (projectId) {
    const existing = yield* readRow(projectId);
    if (Option.isNone(existing)) return yield* new ProjectNotFoundError({ projectId });
    if (existing.value.workspaceFile === null) return undefined;
    // A new thread binds what its file says now, and none while it can't be
    // used. One lock covers the read and the folders it leaves.
    return yield* workspaceFileSyncLocks.withLock(
      projectId,
      Effect.gen(function* () {
        const diagnostic = yield* syncWorkspaceFile(projectId, "bind");
        if (diagnostic !== undefined) {
          return yield* new WorkspaceFileUnavailableError({ projectId, diagnostic });
        }
        const current = yield* readRow(projectId);
        if (Option.isNone(current)) return yield* new ProjectNotFoundError({ projectId });
        const row = current.value;
        if (row.workspaceFile === null || row.folders === null) return undefined;
        const folders = allocateFolderLabels(row.folders);
        const probes = yield* projectEnrichment.probeFolders(
          folders.flatMap((folder) => (folder.path === undefined ? [] : [folder.path])),
        );
        const probeOf = ({ path: folderPath }: WorkspaceFolderEntry) =>
          folderPath === undefined
            ? undefined
            : probes.find((probe) => isSamePath(probe.path, folderPath));
        if (probeOf(folders[0]!)?.availability !== "available") {
          return yield* new WorkspacePrimaryFolderUnavailableError({
            projectId,
            folderPath: row.workspaceRoot,
          });
        }
        return folders.map((folder) => snapshotFolder(folder, probeOf(folder)));
      }),
    );
  });

  // Linking freezes existing threads at their current single folder without widening their access.
  // Existing worktrees become one-member sets; each thread commits idempotently under its own lock.
  const bindThreadsAtLink = Effect.fn("ProjectService.bindThreadsAtLink")(function* (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly primaryName: string;
  }) {
    const { projectId } = input;
    const snapshot = yield* threadProjections
      .getShellSnapshot()
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-threads", projectId, cause }),
        ),
      );
    const unbound = [...snapshot.threads, ...snapshot.archivedThreads].filter(
      (thread) =>
        thread.projectId === projectId &&
        thread.deletedAt === null &&
        thread.workspaceFolderCount === undefined,
    );
    if (unbound.length === 0) return;
    const probes = yield* projectEnrichment.probeFolders([
      input.workspaceRoot,
      ...unbound.map((thread) => thread.worktreePath ?? input.workspaceRoot),
    ]);
    const probeAt = (folderPath: string) =>
      probes.find((probe) => isSamePath(probe.path, folderPath));
    const primaryCheckout = probeAt(input.workspaceRoot)?.vcs ?? null;
    const [label] = allocateFolderLabels([{ path: input.workspaceRoot, name: input.primaryName }]);

    const bindThread = Effect.fn("ProjectService.bindThreadAtLink")(function* (threadId: ThreadId) {
      const thread = yield* threadProjections.getThread(threadId);
      if (
        thread.deletedAt !== null ||
        thread.projectId !== projectId ||
        thread.workspaceFolders !== undefined
      ) {
        return;
      }
      if (thread.worktreePath !== null && Option.isSome(taskFolders)) {
        const taskFolder = yield* taskFolders.value.findContaining(thread.worktreePath).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectOperationError({
                projectId,
                operation: "bind-threads",
                cause,
              }),
          ),
        );
        if (taskFolder?.projectId === projectId) return;
      }
      // The folder is the project's, wherever the thread works on it, so a
      // thread that leaves its worktree comes back to the project's folder.
      const folder = snapshotFolder(
        { path: input.workspaceRoot, name: input.primaryName, label: label!.label },
        probeAt(input.workspaceRoot),
      );
      // A worktree of the project's repository is the thread's set, when the
      // folder maps exactly to where the thread works; otherwise the thread
      // keeps its worktree path without one.
      const probe = thread.worktreePath === null ? undefined : probeAt(thread.worktreePath);
      const checkout = probe?.availability === "available" ? probe.vcs : null;
      const member: OrchestrationV2ThreadWorktree | undefined =
        thread.worktreePath !== null &&
        thread.branch !== null &&
        checkout != null &&
        primaryCheckout !== null &&
        isSamePath(checkout.commonDir, primaryCheckout.commonDir) &&
        !isSamePath(checkout.checkoutRoot, primaryCheckout.checkoutRoot)
          ? {
              repositoryRoot: primaryCheckout.checkoutRoot,
              path: checkout.checkoutRoot,
              branch: thread.branch,
            }
          : undefined;
      const withSet =
        member === undefined
          ? undefined
          : planThreadWorkspaceUpdate(thread, { workspaceFolders: [folder], worktrees: [member] });
      const binding =
        withSet !== undefined && Result.isSuccess(withSet)
          ? withSet
          : planThreadWorkspaceUpdate(thread, { workspaceFolders: [folder] });
      if (Result.isFailure(binding)) {
        return yield* Effect.logWarning("Could not freeze a thread's folder at link", {
          threadId,
          detail: binding.failure,
        });
      }
      const commandId = CommandId.make(`${input.commandId}:bind-thread:${threadId}`);
      const now = yield* DateTime.now;
      const committed = yield* eventSink.commitCommand({
        commandId,
        threadId,
        commandType: "thread.metadata.update",
        acceptedAt: now,
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId, commandId }),
            type: "thread.metadata-updated",
            threadId,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: now,
            // Binding isn't activity, so the thread keeps its place in lists.
            payload: { ...thread, ...binding.success },
          },
        ],
        effects: [],
      });
      if (committed.receipt.threadId !== threadId) {
        return yield* Effect.fail(`Command ${commandId} belongs to another thread.`);
      }
    });

    yield* Effect.forEach(
      unbound,
      (thread) =>
        threadCommands
          .withLock(thread.id, bindThread(thread.id))
          .pipe(
            Effect.mapError(
              (cause) => new ProjectOperationError({ operation: "bind-threads", projectId, cause }),
            ),
          ),
      { concurrency: 1, discard: true },
    );
  });

  const finishClone: ProjectService["Service"]["finishClone"] = Effect.fn(
    "ProjectService.finishClone",
  )(function* (input) {
    const nested =
      input.subdirectory === null ? null : path.join(input.workspaceRoot, input.subdirectory);
    const inside =
      nested !== null &&
      isWithinRoot(path, nested, input.workspaceRoot) &&
      (yield* fileSystem.stat(nested).pipe(
        Effect.map((stat) => stat.type === "Directory"),
        Effect.orElseSucceed(() => false),
      ));
    const workspaceRoot = inside ? nested : input.workspaceRoot;
    yield* projectEnrichment.refreshRepositoryIdentity(workspaceRoot);
    const project = yield* update({
      commandId: CommandId.make(`project-clone-done:${input.projectId}`),
      projectId: input.projectId,
      workspaceRoot,
    });
    // The folder was empty when the project was created, so the cached
    // enrichment says "no repository" and clients cannot group it yet.
    yield* projectEnrichment.invalidate([workspaceRoot]);
    yield* projectEnrichment.request(workspaceRoot);
    return project;
  });

  const bootstrap: ProjectService["Service"]["bootstrap"] = Effect.fn("ProjectService.bootstrap")(
    function* (input) {
      const existing = yield* getByWorkspaceRoot(input.workspaceRoot);
      if (Option.isSome(existing)) return { project: existing.value, created: false };
      return { project: yield* create(input), created: true };
    },
  );

  const deleteChildThread = Effect.fn("ProjectService.deleteChildThread")(function* (
    input: ProjectDeleteInput,
    threadId: ThreadId,
  ) {
    yield* legacyImporter.ensureTranscript(threadId);
    const projection = yield* threadProjections.getThreadRecords(
      threadId,
      [
        "runs",
        "attempts",
        "nodes",
        "providerTurns",
        "runtimeRequests",
        "subagents",
        "providerSessions",
        "providerThreads",
      ],
      // The plan cancels only active runs' work, so finished runs' history stays unread.
      { recentCommandRuns: { keepRunIds: [] }, runtimeRequestStatuses: ["pending"] },
    );
    if (projection.thread.deletedAt !== null || projection.thread.projectId !== input.projectId) {
      return;
    }
    const command = {
      type: "thread.delete" as const,
      commandId: CommandId.make(`${input.commandId}:delete-thread:${threadId}`),
      threadId,
    };
    const now = yield* DateTime.now;
    const plan = yield* planThreadDeletion({
      command,
      projection,
      attachmentIds: yield* threadProjections.getThreadAttachmentIds(threadId),
      now,
      idAllocator,
    });
    const committed = yield* eventSink.commitCommand({
      commandId: command.commandId,
      commandType: command.type,
      threadId,
      acceptedAt: now,
      events: plan.events,
      effects: plan.effects,
    });
    if (
      committed.receipt.threadId !== command.threadId ||
      committed.receipt.commandType !== command.type
    ) {
      return yield* Effect.fail("The thread deletion command ID belongs to a different command.");
    }
    if (committed.receipt.status === "rejected") {
      return yield* Effect.fail(
        committed.receipt.error ?? "Thread deletion was previously rejected.",
      );
    }
  });

  const deleteChildThreads = Effect.fn("ProjectService.deleteChildThreads")(function* (
    input: ProjectDeleteInput,
  ) {
    const { projectId } = input;
    const snapshot = yield* threadProjections
      .getShellSnapshot({ projectId })
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-threads", projectId, cause }),
        ),
      );
    // Newest first: a source deleted while its fork lives keeps the pages that fork shows.
    const projectThreads = [...snapshot.threads, ...snapshot.archivedThreads].sort(
      (a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt),
    );
    if (projectThreads.length > 0 && input.force !== true) {
      return yield* new ProjectNotEmptyError({ projectId });
    }
    // A thread the client did not list was either counted unloaded at its snapshot or changed since.
    // Subagent and side-chat threads are left out: clients neither hold nor count them.
    if (input.expectedThreadIds !== undefined && input.snapshotSequence !== undefined) {
      const expected = new Set(input.expectedThreadIds);
      for (const thread of snapshot.threads) {
        if (expected.has(thread.id) || !isListedThreadLineage(thread.lineage)) continue;
        const sequence = yield* eventSink
          .latestSequence({ threadId: thread.id })
          .pipe(
            Effect.mapError(
              (cause) => new ProjectOperationError({ operation: "list-threads", projectId, cause }),
            ),
          );
        if (sequence > input.snapshotSequence) {
          return yield* new ProjectInvalidError({
            projectId,
            detail:
              "The project has new threads since removal was confirmed. Review them and try again.",
          });
        }
      }
    }
    // Delete children durably before the project so a failed cascade can be retried.
    yield* Effect.forEach(
      projectThreads,
      (thread) =>
        threadCommands
          .withDeletionLock(threadCommands.withLock(thread.id, deleteChildThread(input, thread.id)))
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProjectOperationError({ operation: "delete-thread", projectId, cause }),
            ),
          ),
      { concurrency: 1, discard: true },
    );
  });

  // Best-effort cleanup releases disabled instances kept alive by overrides; crashes have no replay to revisit deletion.
  const clearProjectSettingsOverrides = (projectId: ProjectId) =>
    serverSettings.getSettings.pipe(
      Effect.flatMap(({ projectSettingsOverrides }) =>
        serverSettings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: deletedProjectOverridePatch(projectSettingsOverrides[projectId]),
          },
        }),
      ),
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `Failed to clear settings overrides for deleted project ${projectId}.`,
          cause,
        ),
      ),
    );

  const deleteProject: ProjectService["Service"]["delete"] = Effect.fn("ProjectService.delete")(
    function* (input) {
      const { projectId } = input;
      // Read deleted rows so retries replay receipts and other command ids fail as not found.
      const existing = yield* readRow(projectId, { includeDeleted: true });
      if (Option.isNone(existing)) {
        return yield* new ProjectNotFoundError({ projectId });
      }

      const isFirstDelete = existing.value.deletedAt === null;
      if (isFirstDelete) {
        yield* deleteChildThreads(input);
      }
      // The task list goes with the project, so without force a task keeps it, like a thread. In
      // the same transaction: another window may be adding one now.
      let hasTasks = false;
      const removeTasks = Effect.gen(function* () {
        hasTasks = input.force !== true && (yield* ProjectTodos.hasAny(projectId));
        if (hasTasks) return yield* new ProjectNotEmptyError({ projectId });
        yield* ProjectTodos.removeProject(projectId);
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      yield* commit(
        { type: "project.delete", commandId: input.commandId, projectId },
        undefined,
        undefined,
        removeTasks,
      ).pipe(
        Effect.mapError((error) => (hasTasks ? new ProjectNotEmptyError({ projectId }) : error)),
      );
      // Read again under the sync lock: a link may have landed since the first read.
      yield* workspaceFileSyncLocks.withLock(
        projectId,
        readRow(projectId, { includeDeleted: true }).pipe(
          Effect.flatMap((row) =>
            Option.isSome(row) && row.value.workspaceFile !== null
              ? forgetWorkspaceFile(projectId)
              : Effect.void,
          ),
        ),
      );
      if (isFirstDelete) {
        yield* clearProjectSettingsOverrides(projectId);
      }
      yield* projectEnrichment.invalidate([existing.value.workspaceRoot]);
      return yield* readCommitted(projectId);
    },
  );

  const enrichShell = (shell: OrchestrationProjectShell) =>
    projectEnrichment.enrichShell(shell).pipe(Effect.map(({ project }) => project));

  const getShell: ProjectService["Service"]["getShell"] = Effect.fn("ProjectService.getShell")(
    function* (projectId) {
      const shell = yield* projects
        .getShell(projectId)
        .pipe(
          Effect.mapError(
            (cause) => new ProjectOperationError({ operation: "read-project", projectId, cause }),
          ),
        );
      return Option.isNone(shell) ? shell : Option.some(yield* enrichShell(shell.value));
    },
  );

  const listShells: ProjectService["Service"]["listShells"] = Effect.fn(
    "ProjectService.listShells",
  )(function* (options) {
    const shells = yield* projects
      .listShells(options)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-projects", cause }),
        ),
      );
    return yield* Effect.forEach(shells, enrichShell, { concurrency: 16 });
  });

  const listRows = (options?: Parameters<typeof projects.list>[0]) =>
    projects
      .list(options)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-projects", cause }),
        ),
      );

  const snapshot = Effect.gen(function* () {
    const rows = yield* listRows();
    const hydrated = yield* Effect.forEach(rows, hydrate, { concurrency: 8 });
    return {
      projects: hydrated,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    } satisfies ProjectSnapshot;
  });

  const listProjectsUsingFolder: ProjectService["Service"]["listProjectsUsingFolder"] = Effect.fn(
    "ProjectService.listProjectsUsingFolder",
  )(function* (folderPath) {
    const rows = yield* projects
      .list()
      .pipe(
        Effect.mapError(
          (cause) => new ProjectOperationError({ operation: "list-projects", cause }),
        ),
      );
    const matches = rows.filter((row) =>
      (row.folders ?? [{ path: row.workspaceRoot }]).some(
        (folder) => folder.path !== undefined && isSamePath(folder.path, folderPath),
      ),
    );
    return yield* Effect.forEach(matches, hydrate, { concurrency: 8 });
  });

  const listPage: ProjectService["Service"]["listPage"] = Effect.fn("ProjectService.listPage")(
    function* ({ cursor, limit }) {
      const rows = yield* listRows({ page: { cursor, limit: limit + 1 } });
      const projects = yield* Effect.forEach(
        rows.slice(0, limit),
        Effect.fnUntraced(function* (row) {
          // A catalog lookup needs repository identities. Refreshing every project's folders
          // here competes with turn startup for the same filesystem workers.
          const available = yield* projectEnrichment.getAvailable(row.workspaceRoot);
          const repositoryIdentity =
            available?.repositoryIdentity ??
            (yield* projectEnrichment.readRepositoryIdentity(row.workspaceRoot));
          const fields = ProjectStore.workspaceFileFields(row);
          const project = { ...toProject(row, available, fields), repositoryIdentity };
          if (fields.folders === undefined) return project;
          const folders = yield* projectEnrichment.getAvailableFolders(fields.folders, {
            request: false,
          });
          const status = yield* projectEnrichment.getWorkspaceFileStatus(row.projectId);
          return {
            ...project,
            folders,
            ...(status === undefined ? {} : { workspaceFileStatus: status }),
          };
        }),
        { concurrency: 8 },
      );
      return { projects, nextCursor: rows.length > limit ? cursor + limit : null };
    },
  );

  return ProjectService.of({
    create,
    bootstrap,
    update,
    importWorkspaceFile,
    linkWorkspaceFile,
    unlinkWorkspaceFile,
    refreshWorkspaceFile,
    watchWorkspaceFiles,
    snapshotWorkspaceFolders,
    finishClone,
    delete: deleteProject,
    getById,
    getByWorkspaceRoot,
    workspaceScanDirectory,
    snapshot,
    listProjectsUsingFolder,
    listPage,
    getShell,
    listShells,
    topologyRevision: Effect.sync(() => topologyRevision),
  });
});

export const layer = Layer.effect(ProjectService, make).pipe(
  Layer.provide(
    Layer.mergeAll(ThreadCommandExecutor.layer, WorkspaceFiles.layer, TaskFolderStore.layer),
  ),
);
