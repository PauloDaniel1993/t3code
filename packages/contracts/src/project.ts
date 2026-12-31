import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";
import { RepositoryIdentity, ThreadEnvMode } from "./environment.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  CommandId,
  ForwardCompatibleArray,
  ForwardCompatibleOptional,
  ForwardCompatibleUnion,
  isUnknownUnionMember,
  IsoDateTime,
  NonBlankString,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
  type UnknownUnionMember,
} from "./baseSchemas.ts";

const PROJECT_SEARCH_ENTRIES_MAX_LIMIT = 200;
const PROJECT_SEARCH_CONTENTS_MAX_LIMIT = 500;
export const PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH = 256;
const PROJECT_FILE_PATH_MAX_LENGTH = 4096;

export const ProjectScriptIcon = Schema.Literals([
  "play",
  "test",
  "lint",
  "configure",
  "build",
  "debug",
]);
export type ProjectScriptIcon = typeof ProjectScriptIcon.Type;

export const ProjectScript = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  icon: ProjectScriptIcon,
  runOnWorktreeCreate: Schema.Boolean,
  /** Original workspace folder path; absent means the thread's primary folder. */
  folderPath: Schema.optional(TrimmedNonEmptyString),
  /** Run in the thread's worktree each time the thread settles. */
  runOnSettle: Schema.optional(Schema.Boolean),
  stopOnSettle: Schema.optional(Schema.Boolean),
  async: Schema.optional(Schema.Boolean),
  previewUrl: Schema.optional(TrimmedNonEmptyString),
  autoOpenPreview: Schema.optional(Schema.Boolean),
});
export type ProjectScript = typeof ProjectScript.Type;

export const PROJECT_TRACKED_FOLDERS_MAX = 128;

/**
 * A folder the project works in besides its home folder. Paths are absolute and only mean
 * something on the project's own environment. Git folders get their own history and review.
 */
export const ProjectTrackedFolder = Schema.Struct({
  path: NonBlankString,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  /**
   * The server found this repository inside the project folder and keeps the entry in step with
   * the disk. Absent on a folder someone added.
   */
  discovered: Schema.optional(Schema.Boolean),
});
export type ProjectTrackedFolder = typeof ProjectTrackedFolder.Type;

/** The folders a caller adds to a project. Which repositories sit inside it is the server's to say. */
export const ProjectAddedFolders = Schema.Array(
  ProjectTrackedFolder.mapFields(Struct.omit(["discovered"])),
).check(Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX));

export const ProjectTrackedFolders = Schema.Array(ProjectTrackedFolder).check(
  Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX),
);

export const ProjectIconColor = Schema.Literals([
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
]);
export type ProjectIconColor = typeof ProjectIconColor.Type;

const ProjectLucideIconName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
);

const ProjectEmoji = TrimmedNonEmptyString.check(Schema.isMaxLength(32));

// Grapheme-count validation belongs to the server command boundary, not snapshot decoding.
export const ProjectMonogramText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N}\p{M}\u200c\u200d]*$/u),
);

const ProjectLucideIcon = Schema.Struct({
  kind: Schema.Literal("lucide"),
  name: ProjectLucideIconName,
  color: ProjectIconColor,
});
const ProjectEmojiIcon = Schema.Struct({
  kind: Schema.Literal("emoji"),
  emoji: ProjectEmoji,
});
const ProjectMonogramIcon = Schema.Struct({
  kind: Schema.Literal("monogram"),
  text: ProjectMonogramText,
  color: ProjectIconColor,
});
export const ProjectFaviconPath = NonBlankString.check(
  Schema.isMaxLength(1024),
  Schema.isPattern(/\.(?:avif|gif|icns|ico|jpe?g|png|svg|webp)$/i),
);
export type ProjectFaviconPath = typeof ProjectFaviconPath.Type;

export const ProjectIconOverride = Schema.Union([
  ProjectLucideIcon,
  ProjectEmojiIcon,
  ProjectMonogramIcon,
]);
export type ProjectIconOverride = typeof ProjectIconOverride.Type;

const ProjectLucideIconWithLegacyMonogram = Schema.Struct({
  ...ProjectLucideIcon.fields,
  monogramText: Schema.optional(ProjectMonogramText),
  monogram: Schema.optional(ProjectMonogramText),
});
const projectIconMembers = [
  ProjectLucideIconWithLegacyMonogram,
  ProjectEmojiIcon,
  ProjectMonogramIcon,
] as const;
type ProjectIconMember = (typeof projectIconMembers)[number]["Type"];

const fromLegacyMonogram = (icon: ProjectIconMember): ProjectIconOverride => {
  if (icon.kind !== "lucide") return icon;
  const text = icon.monogramText ?? icon.monogram;
  return text === undefined
    ? { kind: "lucide", name: icon.name, color: icon.color }
    : { kind: "monogram", text, color: icon.color };
};

export const StoredProjectIcon = Schema.Union(projectIconMembers).pipe(
  Schema.decodeTo(
    Schema.toType(ProjectIconOverride),
    SchemaTransformation.transform<ProjectIconOverride, ProjectIconMember>({
      decode: fromLegacyMonogram,
      encode: (icon) => icon,
    }),
  ),
);

export const ReceivedProjectIcon = ForwardCompatibleUnion(projectIconMembers, "kind").pipe(
  Schema.decodeTo(
    Schema.NullOr(Schema.toType(ProjectIconOverride)),
    SchemaTransformation.transform<
      ProjectIconOverride | null,
      ProjectIconMember | UnknownUnionMember<"kind">
    >({
      decode: (icon) => (isUnknownUnionMember(icon) ? null : fromLegacyMonogram(icon)),
      encode: (icon) => icon as ProjectIconMember,
    }),
  ),
);

/**
 * One folder named by a linked project's workspace file, as stored: in file
 * order, deduplicated. Exactly one of `path` and `uri` is set.
 */
export const WorkspaceFolderEntry = Schema.Struct({
  /** Normalized absolute server path, from a plain path or a converted `file:` URI. */
  path: Schema.optional(TrimmedNonEmptyString),
  /** A kept non-file URI, such as `vscode-remote://ssh-remote+devbox/srv/api`. */
  uri: Schema.optional(TrimmedNonEmptyString),
  /** The file's `name`, else the basename or last URI segment. */
  name: TrimmedNonEmptyString,
});
export type WorkspaceFolderEntry = typeof WorkspaceFolderEntry.Type;

export const WorkspaceFolderUnavailableReason = Schema.Literals([
  "missing",
  "not-directory",
  "inaccessible",
  "remote",
]);
export type WorkspaceFolderUnavailableReason = typeof WorkspaceFolderUnavailableReason.Type;

/**
 * A linked project's folder as served: the stored entry plus derived and probed
 * facts. Values a newer server adds decode as absent instead of failing the shell.
 */
export const ProjectWorkspaceFolder = Schema.Struct({
  ...WorkspaceFolderEntry.fields,
  /** The folder's unique canonical path label. Derived from the entries, never stored. */
  label: TrimmedNonEmptyString,
  /** Absent until probed. "unavailable" carries `unavailableReason`. */
  availability: ForwardCompatibleOptional(Schema.Literals(["available", "unavailable"])),
  unavailableReason: ForwardCompatibleOptional(WorkspaceFolderUnavailableReason),
  /** Where a remote URI folder lives, e.g. "SSH: devbox". */
  remoteDescription: Schema.optional(TrimmedNonEmptyString),
  /** Absent until enriched; null when the folder is not inside a git repository. */
  vcs: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        /** Realpath of `git rev-parse --show-toplevel`. */
        checkoutRoot: TrimmedNonEmptyString,
        /** Omitted on `folders[0]`, whose identity is the project's `repositoryIdentity`. */
        repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
      }),
    ),
  ),
});
export type ProjectWorkspaceFolder = typeof ProjectWorkspaceFolder.Type;

export const WorkspaceFileDiagnosticCode = Schema.Literals([
  "file-not-found",
  "not-a-file",
  "unreadable",
  "malformed-jsonc",
  "invalid-shape",
  "empty-folders",
  "primary-unusable",
  "primary-remote",
  "conflict",
]);
export type WorkspaceFileDiagnosticCode = typeof WorkspaceFileDiagnosticCode.Type;

/** Why a workspace file or one of its entries can't be used. */
export const WorkspaceFileDiagnostic = Schema.Struct({
  code: WorkspaceFileDiagnosticCode,
  message: TrimmedNonEmptyString,
  /** Index of the offending entry in the file's `folders`. */
  entryIndex: Schema.optional(NonNegativeInt),
  /** The server path concerned: the workspace file or a resolved folder. */
  path: Schema.optional(TrimmedNonEmptyString),
  /** 1-based position in the file, for syntax errors. */
  line: Schema.optional(PositiveInt),
  column: Schema.optional(PositiveInt),
});
export type WorkspaceFileDiagnostic = typeof WorkspaceFileDiagnostic.Type;

/** Server-owned sync health of a linked project's workspace file. Never an event. */
export const WorkspaceFileStatus = Schema.Struct({
  state: Schema.Literals(["ok", "missing", "unreadable", "invalid"]),
  // Diagnostics with codes this build doesn't know are dropped.
  diagnostics: ForwardCompatibleArray(WorkspaceFileDiagnostic),
  /** False when the file can't be watched; changes then apply only on load or Refresh. */
  liveDetection: Schema.Boolean,
});
export type WorkspaceFileStatus = typeof WorkspaceFileStatus.Type;

/**
 * Fields only a project linked to a workspace file carries. Plain projects
 * omit them on the wire, and clients derive their one folder from
 * `workspaceRoot`.
 */
export const ProjectWorkspaceFileFields = {
  /** Normalized server path of the linked workspace file. */
  workspaceFile: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /**
   * In file order. `folders[0]` is the primary folder, and its `path` is
   * `workspaceRoot`. Strict, because dropping a folder would shift the primary.
   */
  folders: Schema.optional(Schema.Array(ProjectWorkspaceFolder)),
  /** A `state` this build doesn't know decodes as absent. */
  workspaceFileStatus: ForwardCompatibleOptional(WorkspaceFileStatus),
};

export const Project = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  ...ProjectWorkspaceFileFields,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  faviconPath: Schema.optional(Schema.NullOr(NonBlankString)),
  projectIcon: Schema.optional(Schema.NullOr(ReceivedProjectIcon)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  // Opt-in because background sync performs network I/O and may move the checkout.
  autoPull: Schema.optional(Schema.Boolean),
  scripts: Schema.Array(ProjectScript),
  // Absent from older servers; that means a single-folder project.
  trackedFolders: Schema.optional(ProjectTrackedFolders),
  pinnedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  archivedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type Project = typeof Project.Type;

export const ProjectSnapshot = Schema.Struct({
  projects: Schema.Array(Project),
  updatedAt: IsoDateTime,
});
export type ProjectSnapshot = typeof ProjectSnapshot.Type;

export const ProjectCreatePayload = Schema.Struct({
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  createWorkspaceRootIfMissing: Schema.optional(Schema.Boolean),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
  trackedFolders: Schema.optional(ProjectAddedFolders),
});
export type ProjectCreatePayload = typeof ProjectCreatePayload.Type;

/** A project made from a VS Code workspace file; the server reads its folders. */
export const ProjectImportWorkspaceFilePayload = Schema.Struct({
  /** A server path to the `.code-workspace` file. */
  workspaceFilePath: TrimmedNonEmptyString,
  /** Defaults to the file name without `.code-workspace`. */
  title: Schema.optional(TrimmedNonEmptyString),
});
export type ProjectImportWorkspaceFilePayload = typeof ProjectImportWorkspaceFilePayload.Type;

export const ProjectUpdatePayload = Schema.Struct({
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  /**
   * Absent leaves the link unchanged. A path links a plain project, relinks a
   * linked one, or re-reads the same file; null unlinks. Sent on its own.
   */
  workspaceFilePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  autoPull: Schema.optional(Schema.Boolean),
  projectIcon: Schema.optional(Schema.NullOr(ProjectIconOverride)),
  faviconPath: Schema.optional(Schema.NullOr(NonBlankString)),
  defaultThreadEnvMode: Schema.optional(Schema.NullOr(ThreadEnvMode)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
  trackedFolders: Schema.optional(
    ProjectAddedFolders.annotate({
      description: "Extra folders by absolute path. Replaces the whole list.",
    }),
  ),
  pinned: Schema.optional(Schema.Boolean),
  archived: Schema.optional(
    Schema.Boolean.annotate({
      description: "Threads and files are kept.",
    }),
  ),
});
export type ProjectUpdatePayload = typeof ProjectUpdatePayload.Type;

// An older server rejects a variant it doesn't know, so an import never falls
// through to directory or name-only creation.
export const ProjectMutation = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("project.create"),
    commandId: CommandId,
    projectId: ProjectId,
    ...ProjectCreatePayload.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("project.import-workspace-file"),
    commandId: CommandId,
    projectId: ProjectId,
    ...ProjectImportWorkspaceFilePayload.fields,
  }),
  Schema.Struct({
    type: Schema.Literal("project.update"),
    commandId: CommandId,
    projectId: ProjectId,
    ...ProjectUpdatePayload.fields,
    // Applied to the list as the server has it, so two clients' edits do not undo each other.
    trackFolders: Schema.optional(ProjectAddedFolders),
    untrackFolders: Schema.optional(Schema.Array(NonBlankString)),
  }),
  Schema.Struct({
    type: Schema.Literal("project.delete"),
    commandId: CommandId,
    projectId: ProjectId,
    force: Schema.optional(Schema.Boolean),
    // The threads a confirm counted: a forced delete refuses when the project gained one since.
    expectedThreadIds: Schema.optional(Schema.Array(ThreadId)),
    // The shell sequence those threads were read at: a thread changed after it was not confirmed.
    snapshotSequence: Schema.optional(NonNegativeInt),
  }),
]);
export type ProjectMutation = typeof ProjectMutation.Type;

export class ProjectMutationError extends Schema.TaggedError<ProjectMutationError>()(
  "ProjectMutationError",
  {
    commandId: CommandId,
    message: Schema.String,
    /** Why a workspace file can't be imported or linked. A newer server's code decodes as absent. */
    diagnostic: ForwardCompatibleOptional(WorkspaceFileDiagnostic),
    /** The project that already holds the requested workspace file or folder. */
    conflictingProjectId: Schema.optional(ProjectId),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** The workspace file is missing, unreadable or invalid, so it can't be imported, linked or bound. */
export class WorkspaceFileUnavailableError extends Schema.TaggedError<WorkspaceFileUnavailableError>()(
  "WorkspaceFileUnavailableError",
  {
    projectId: ProjectId,
    diagnostic: WorkspaceFileDiagnostic,
  },
) {
  override get message(): string {
    return this.diagnostic.message;
  }
}

/** A linked project's primary folder is unavailable, so no thread can start or run in it. */
export class WorkspacePrimaryFolderUnavailableError extends Schema.TaggedError<WorkspacePrimaryFolderUnavailableError>()(
  "WorkspacePrimaryFolderUnavailableError",
  {
    projectId: ProjectId,
    folderPath: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return `Primary folder unavailable: ${this.folderPath}. Restore the folder or fix the workspace file.`;
  }
}

/** The server predates workspace-file projects or has them turned off. */
export class WorkspaceFileProjectsDisabledError extends Schema.TaggedError<WorkspaceFileProjectsDisabledError>()(
  "WorkspaceFileProjectsDisabledError",
  {},
) {
  override get message(): string {
    return "Workspace-file projects are not enabled on this server.";
  }
}

export const ProjectEntryKind = Schema.Literals(["file", "directory"]);
export type ProjectEntryKind = typeof ProjectEntryKind.Type;

/**
 * Which folders a scoped file request addresses. With a thread, its frozen
 * folder snapshot, mapped into its worktrees; otherwise the project's current
 * folders.
 */
export const WorkspaceScope = Schema.Struct({
  projectId: ProjectId,
  threadId: Schema.optional(ThreadId),
  /** Pin the folder identity so a rename between search and open cannot select another folder. */
  folderPath: Schema.optional(TrimmedNonEmptyString),
});
export type WorkspaceScope = typeof WorkspaceScope.Type;

/**
 * One folder of a scoped response, in workspace order, primary first. The
 * response's paths start with `label/`, unless the scope has one folder.
 */
export const WorkspaceScopeFolder = Schema.Struct({
  folderPath: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  /** "index-error": searching this folder failed, which is not "no matches". */
  status: Schema.Literals(["ok", "unavailable", "index-error"]),
});
export type WorkspaceScopeFolder = typeof WorkspaceScopeFolder.Type;

/** A scoped request names a folder the scope doesn't have, or one it can't reach. */
export class WorkspaceScopeError extends Schema.TaggedError<WorkspaceScopeError>()(
  "WorkspaceScopeError",
  {
    failure: Schema.Literals([
      "project-not-found",
      "thread-not-found",
      "folder-not-found",
      // The path's label now names a different folder than `folderPath`.
      "folder-changed",
      "folder-unavailable",
      "read-failed",
    ]),
    projectId: ProjectId,
    threadId: Schema.optional(ThreadId),
    /** The folder concerned: its identity, or the label a path started with. */
    folder: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const folder = this.folder === undefined ? "" : ` '${this.folder}'`;
    switch (this.failure) {
      case "project-not-found":
        return `Project ${this.projectId} was not found.`;
      case "thread-not-found":
        return `Thread ${this.threadId} was not found in project ${this.projectId}.`;
      case "folder-not-found":
        return `Workspace folder${folder} is not part of this workspace.`;
      case "folder-changed":
        return `Workspace folder${folder} changed. Search again.`;
      case "folder-unavailable":
        return `Workspace folder${folder} is unavailable.`;
      case "read-failed":
        return "Failed to read the workspace folders.";
    }
  }
}

const ProjectSearchEntriesFields = {
  // An empty query is a bounded browse: the index returns frecency-ordered
  // entries, which the file picker uses for its initial results.
  query: TrimmedString.check(Schema.isMaxLength(256)),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(PROJECT_SEARCH_ENTRIES_MAX_LIMIT)),
  kind: Schema.optional(ProjectEntryKind),
  imageOnly: Schema.optional(Schema.Boolean),
};

export const ProjectSearchEntriesCwdInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  ...ProjectSearchEntriesFields,
});
export type ProjectSearchEntriesCwdInput = typeof ProjectSearchEntriesCwdInput.Type;

/** Searches every available folder of the scope; `limit` caps the merged total. */
export const ProjectSearchEntriesScopedInput = Schema.Struct({
  scope: WorkspaceScope,
  ...ProjectSearchEntriesFields,
});
export type ProjectSearchEntriesScopedInput = typeof ProjectSearchEntriesScopedInput.Type;

export const ProjectSearchEntriesInput = Schema.Union([
  ProjectSearchEntriesCwdInput,
  ProjectSearchEntriesScopedInput,
]);
export type ProjectSearchEntriesInput = typeof ProjectSearchEntriesInput.Type;

// Paths keep the spaces a file name has, as in the file read and write results.
export const ProjectEntry = Schema.Struct({
  path: Schema.NonEmptyString,
  kind: ProjectEntryKind,
  ignored: Schema.optional(Schema.Boolean),
});
export type ProjectEntry = typeof ProjectEntry.Type;

/** A scoped result's paths are canonical, and it carries the scope's folder table. */
const ScopedResultFields = {
  folders: Schema.optional(Schema.Array(WorkspaceScopeFolder)),
};

export const ProjectSearchEntriesResult = Schema.Struct({
  entries: Schema.Array(ProjectEntry),
  truncated: Schema.Boolean,
  ...ScopedResultFields,
});
export type ProjectSearchEntriesResult = typeof ProjectSearchEntriesResult.Type;

const ProjectSearchContentsFields = {
  // Preserve whitespace because it is significant in content queries.
  query: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH),
  ),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(PROJECT_SEARCH_CONTENTS_MAX_LIMIT)),
  caseSensitive: Schema.Boolean,
  wholeWord: Schema.Boolean,
  useRegex: Schema.Boolean,
};

export const ProjectSearchContentsCwdInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  ...ProjectSearchContentsFields,
});
export type ProjectSearchContentsCwdInput = typeof ProjectSearchContentsCwdInput.Type;

/** Searches every available folder of the scope; `limit` and a byte cap bound the merged total. */
export const ProjectSearchContentsScopedInput = Schema.Struct({
  scope: WorkspaceScope,
  ...ProjectSearchContentsFields,
});
export type ProjectSearchContentsScopedInput = typeof ProjectSearchContentsScopedInput.Type;

export const ProjectSearchContentsInput = Schema.Union([
  ProjectSearchContentsCwdInput,
  ProjectSearchContentsScopedInput,
]);
export type ProjectSearchContentsInput = typeof ProjectSearchContentsInput.Type;

export const ProjectContentMatchRange = Schema.Struct({
  start: NonNegativeInt,
  end: NonNegativeInt,
});
export type ProjectContentMatchRange = typeof ProjectContentMatchRange.Type;

export const ProjectContentMatch = Schema.Struct({
  path: Schema.NonEmptyString,
  lineNumber: PositiveInt,
  lineContent: Schema.String,
  matchRanges: Schema.Array(ProjectContentMatchRange),
});
export type ProjectContentMatch = typeof ProjectContentMatch.Type;

export const ProjectSearchContentsResult = Schema.Struct({
  matches: Schema.Array(ProjectContentMatch),
  truncated: Schema.Boolean,
  regexFallbackError: Schema.optional(Schema.String),
  ...ScopedResultFields,
});
export type ProjectSearchContentsResult = typeof ProjectSearchContentsResult.Type;

export const ProjectListEntriesCwdInput = Schema.Struct({
  cwd: NonBlankString,
  directoryPath: Schema.optional(Schema.String),
});
export type ProjectListEntriesCwdInput = typeof ProjectListEntriesCwdInput.Type;

/**
 * The immediate children of a canonical directory path. In a scope with
 * several folders, the root (`""`) lists only the folder table, unless the
 * scope's `folderPath` names the folder to list.
 */
export const ProjectListEntriesScopedInput = Schema.Struct({
  scope: WorkspaceScope,
  directoryPath: Schema.String,
});
export type ProjectListEntriesScopedInput = typeof ProjectListEntriesScopedInput.Type;

export const ProjectListEntriesInput = Schema.Union([
  ProjectListEntriesCwdInput,
  ProjectListEntriesScopedInput,
]);
export type ProjectListEntriesInput = typeof ProjectListEntriesInput.Type;

export const ProjectListEntriesResult = Schema.Struct({
  entries: Schema.Array(ProjectEntry),
  truncated: Schema.Boolean,
  ...ScopedResultFields,
});
export type ProjectListEntriesResult = typeof ProjectListEntriesResult.Type;

// Untracked files git ignores. Wholly ignored folders such as `node_modules`
// are left out, so the list stays small enough to pick from.
export const ProjectListIgnoredFilesInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  /** Case-insensitive path substring, applied before the listing cap. */
  query: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(256))),
});
export type ProjectListIgnoredFilesInput = typeof ProjectListIgnoredFilesInput.Type;

export const ProjectIgnoredFile = Schema.Struct({
  path: Schema.NonEmptyString,
  byteLength: NonNegativeInt,
});
export type ProjectIgnoredFile = typeof ProjectIgnoredFile.Type;

export const ProjectListIgnoredFilesResult = Schema.Struct({
  files: Schema.Array(ProjectIgnoredFile),
  truncated: Schema.Boolean,
});
export type ProjectListIgnoredFilesResult = typeof ProjectListIgnoredFilesResult.Type;

export const ProjectEntriesFailure = Schema.Literals([
  "workspace_root_not_found",
  "workspace_root_create_failed",
  "workspace_root_stat_failed",
  "workspace_root_not_directory",
  "search_index_create_failed",
  "search_index_scan_timed_out",
  "search_index_search_failed",
  "directory_list_failed",
]);
export type ProjectEntriesFailure = typeof ProjectEntriesFailure.Type;

type ProjectEntriesFailureContext = {
  readonly failure: ProjectEntriesFailure;
  readonly normalizedCwd?: string;
  readonly timeout?: string;
  readonly detail?: string;
  readonly cause?: unknown;
};

function decodedProjectErrorMessage(props: object): string | undefined {
  if (!("message" in props)) return undefined;
  return typeof props.message === "string" ? props.message : undefined;
}

export class ProjectSearchEntriesError extends Schema.TaggedError<ProjectSearchEntriesError>()(
  "ProjectSearchEntriesError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    queryLength: Schema.optional(NonNegativeInt),
    limit: Schema.optional(PositiveInt),
    failure: Schema.optional(ProjectEntriesFailure),
    normalizedCwd: Schema.optional(TrimmedNonEmptyString),
    timeout: Schema.optional(TrimmedNonEmptyString),
    detail: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // oxlint-disable-next-line effecttsgo/overridden-schema-constructor -- derives `message` from the other fields so callers do not pass it
  constructor(
    props: ProjectEntriesFailureContext & {
      readonly cwd: string;
      readonly queryLength: number;
      readonly limit: number;
    },
  ) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        `Failed to search workspace entries in '${props.cwd}'.`,
    } as any);
  }
}

export class ProjectSearchContentsError extends Schema.TaggedError<ProjectSearchContentsError>()(
  "ProjectSearchContentsError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    queryLength: Schema.optional(NonNegativeInt),
    limit: Schema.optional(PositiveInt),
    failure: Schema.optional(ProjectEntriesFailure),
    normalizedCwd: Schema.optional(TrimmedNonEmptyString),
    timeout: Schema.optional(TrimmedNonEmptyString),
    detail: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // oxlint-disable-next-line effecttsgo/overridden-schema-constructor -- derives `message` from the other fields so callers do not pass it
  constructor(
    props: ProjectEntriesFailureContext & {
      readonly cwd: string;
      readonly queryLength: number;
      readonly limit: number;
    },
  ) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        `Failed to search workspace contents in '${props.cwd}'.`,
    } as any);
  }
}

export class ProjectListEntriesError extends Schema.TaggedError<ProjectListEntriesError>()(
  "ProjectListEntriesError",
  {
    cwd: Schema.optional(NonBlankString),
    failure: Schema.optional(ProjectEntriesFailure),
    normalizedCwd: Schema.optional(NonBlankString),
    timeout: Schema.optional(TrimmedNonEmptyString),
    detail: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // oxlint-disable-next-line effecttsgo/overridden-schema-constructor -- derives `message` from the other fields so callers do not pass it
  constructor(props: ProjectEntriesFailureContext & { readonly cwd: string }) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ?? `Failed to list workspace entries in '${props.cwd}'.`,
    } as any);
  }
}

export const ProjectReadFileCwdInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  // Workspace-relative or absolute host path; only workspace-relative paths are writable.
  relativePath: Schema.NonEmptyString.check(Schema.isMaxLength(PROJECT_FILE_PATH_MAX_LENGTH)),
  // Optional files can be absent without failing the read.
  allowMissing: Schema.optional(Schema.Boolean),
  // Returns the exact bytes. Omitted, the contents are text and a binary file fails.
  encoding: Schema.optional(Schema.Literal("base64")),
});
export type ProjectReadFileCwdInput = typeof ProjectReadFileCwdInput.Type;

/** A file by canonical path. Absolute host paths stay on the `cwd` form. */
export const ProjectReadFileScopedInput = Schema.Struct({
  scope: WorkspaceScope,
  path: Schema.NonEmptyString.check(Schema.isMaxLength(PROJECT_FILE_PATH_MAX_LENGTH)),
  allowMissing: ProjectReadFileCwdInput.fields.allowMissing,
  encoding: ProjectReadFileCwdInput.fields.encoding,
});
export type ProjectReadFileScopedInput = typeof ProjectReadFileScopedInput.Type;

export const ProjectReadFileInput = Schema.Union([
  ProjectReadFileCwdInput,
  ProjectReadFileScopedInput,
]);
export type ProjectReadFileInput = typeof ProjectReadFileInput.Type;

export const ProjectReadFileResult = Schema.Struct({
  /** For a scoped read, the canonical path. */
  relativePath: Schema.NonEmptyString,
  contents: Schema.String,
  byteLength: NonNegativeInt,
  truncated: Schema.Boolean,
  // Omitted by older servers; false only for an absent optional file.
  exists: Schema.optional(Schema.Boolean),
  // True when a link takes a workspace path outside the root, where writes are refused.
  readOnly: Schema.optional(Schema.Boolean),
});
export type ProjectReadFileResult = typeof ProjectReadFileResult.Type;

export const ProjectFileFailure = Schema.Literals([
  "workspace_path_outside_root",
  "resolved_path_outside_root",
  "path_not_file",
  "binary_file",
  // Only for a write that names `ifRevisions`.
  "changed_on_disk",
  "operation_failed",
]);
export type ProjectFileFailure = typeof ProjectFileFailure.Type;

export const ProjectFileOperation = Schema.Literals([
  "realpath-workspace-root",
  "realpath-target",
  "open",
  "stat",
  "read",
  "close",
  "make-directory",
  "write-file",
]);
export type ProjectFileOperation = typeof ProjectFileOperation.Type;

type ProjectFileFailureContext = {
  readonly cwd: string;
  readonly relativePath: string;
  readonly failure: ProjectFileFailure;
  readonly resolvedPath?: string;
  readonly resolvedWorkspaceRoot?: string;
  readonly operation?: ProjectFileOperation;
  readonly operationPath?: string;
  readonly cause?: unknown;
};

export class ProjectReadFileError extends Schema.TaggedError<ProjectReadFileError>()(
  "ProjectReadFileError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    relativePath: Schema.optional(Schema.NonEmptyString),
    failure: Schema.optional(ProjectFileFailure),
    resolvedPath: Schema.optional(Schema.NonEmptyString),
    resolvedWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
    operation: Schema.optional(ProjectFileOperation),
    operationPath: Schema.optional(Schema.NonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // oxlint-disable-next-line effecttsgo/overridden-schema-constructor -- derives `message` from the other fields so callers do not pass it
  constructor(props: ProjectFileFailureContext) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        `Failed to read workspace file '${props.relativePath}' in '${props.cwd}'.`,
    } as any);
  }
}

export const ProjectWriteFileCwdInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  relativePath: Schema.NonEmptyString.check(Schema.isMaxLength(PROJECT_FILE_PATH_MAX_LENGTH)),
  contents: Schema.String,
  // The contents are exact bytes, as a read with this encoding returns them.
  encoding: Schema.optional(Schema.Literal("base64")),
  // `fileContentRevision` of each text this write may replace. A file with any other text than these
  // and `contents`, or a deleted one, stays as it is and the write fails with `changed_on_disk`.
  // Omitted, it replaces what is there.
  ifRevisions: Schema.optional(Schema.Array(Schema.String)),
});
export type ProjectWriteFileCwdInput = typeof ProjectWriteFileCwdInput.Type;

/** Writes a file by canonical path, inside its folder. */
export const ProjectWriteFileScopedInput = Schema.Struct({
  scope: WorkspaceScope,
  path: Schema.NonEmptyString.check(Schema.isMaxLength(PROJECT_FILE_PATH_MAX_LENGTH)),
  contents: Schema.String,
  encoding: ProjectWriteFileCwdInput.fields.encoding,
  ifRevisions: ProjectWriteFileCwdInput.fields.ifRevisions,
});
export type ProjectWriteFileScopedInput = typeof ProjectWriteFileScopedInput.Type;

export const ProjectWriteFileInput = Schema.Union([
  ProjectWriteFileCwdInput,
  ProjectWriteFileScopedInput,
]);
export type ProjectWriteFileInput = typeof ProjectWriteFileInput.Type;

export const ProjectWriteFileResult = Schema.Struct({
  /** For a scoped write, the canonical path. */
  relativePath: Schema.NonEmptyString,
});
export type ProjectWriteFileResult = typeof ProjectWriteFileResult.Type;

export const ProjectEnsureScratchResult = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectEnsureScratchResult = typeof ProjectEnsureScratchResult.Type;

export const ProjectCreateNewInput = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
});
export type ProjectCreateNewInput = typeof ProjectCreateNewInput.Type;

export const ProjectCreateNewResult = Schema.Struct({
  projectId: ProjectId,
  workspaceRoot: TrimmedNonEmptyString,
  /** The project and its files exist either way. */
  commitError: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProjectCreateNewResult = typeof ProjectCreateNewResult.Type;

export const ProjectCreateFromThreadInput = Schema.Struct({
  threadId: ThreadId,
});
export type ProjectCreateFromThreadInput = typeof ProjectCreateFromThreadInput.Type;

export const ProjectCreateFromThreadResult = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectCreateFromThreadResult = typeof ProjectCreateFromThreadResult.Type;

export class ProjectWriteFileError extends Schema.TaggedError<ProjectWriteFileError>()(
  "ProjectWriteFileError",
  {
    cwd: Schema.optional(TrimmedNonEmptyString),
    relativePath: Schema.optional(Schema.NonEmptyString),
    failure: Schema.optional(ProjectFileFailure),
    resolvedPath: Schema.optional(Schema.NonEmptyString),
    resolvedWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
    operation: Schema.optional(ProjectFileOperation),
    operationPath: Schema.optional(Schema.NonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // oxlint-disable-next-line effecttsgo/overridden-schema-constructor -- derives `message` from the other fields so callers do not pass it
  constructor(props: ProjectFileFailureContext) {
    super({
      ...props,
      message:
        decodedProjectErrorMessage(props) ??
        `Failed to write workspace file '${props.relativePath}' in '${props.cwd}'.`,
    } as any);
  }
}
