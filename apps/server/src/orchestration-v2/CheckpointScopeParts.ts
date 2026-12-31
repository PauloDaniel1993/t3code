import type {
  OrchestrationV2AppThread,
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointFolder,
  OrchestrationV2CheckpointPart,
  OrchestrationV2CheckpointScope,
  OrchestrationV2CheckpointScopePart,
  OrchestrationV2CheckpointStatus,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  isPathWithin,
  isSamePath,
  relativePathWithin,
  resolveThreadWorkspace,
  threadPrimaryPath,
  worktreeSetPath,
  type WorkspaceThread,
} from "@t3tools/shared/workspaceFolders";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- pure scope planning requires synchronous stable part keys.
import * as NodeCrypto from "node:crypto";

export const PRIMARY_CHECKPOINT_PART_KEY = "primary";

// A part other than the primary's is keyed by its source location, which
// stays put when the thread's worktrees are recreated elsewhere.
function partKey(location: string): string {
  return NodeCrypto.createHash("sha256").update(location).digest("hex").slice(0, 16);
}

// Whether the pathspec for `outer` already covers `inner`. Both are `/`-separated
// paths below the part's cwd, empty for the cwd itself.
function covers(outer: string, inner: string): boolean {
  return outer === "" || inner === outer || inner.startsWith(`${outer}/`);
}

function outermost(paths: ReadonlyArray<string>): ReadonlyArray<string> {
  return paths.filter(
    (path, index) =>
      !paths.some(
        (other, otherIndex) =>
          otherIndex !== index && covers(other, path) && (other !== path || otherIndex < index),
      ),
  );
}

interface DraftPart {
  readonly key: string;
  readonly cwd: string;
  readonly vcs: "git" | null;
  /** The source checkout whose other folders join this part; null when none can. */
  readonly checkoutRoot: string | null;
  readonly folders: Array<OrchestrationV2CheckpointFolder>;
}

// A snapshot names its own primary, so the project is never consulted.
function snapshotWorkspace(
  thread: WorkspaceThread,
  unavailableFolderPaths: ReadonlyArray<string> | undefined,
) {
  const snapshot = thread.workspaceFolders ?? [];
  const primaryPath = threadPrimaryPath(thread, null);
  if (snapshot.length < 2 || primaryPath === null) return undefined;
  return {
    snapshot,
    workspace: resolveThreadWorkspace({
      thread,
      project: { workspaceRoot: primaryPath },
      unavailableFolderPaths,
    }),
  };
}

// Each reachable checkout owns one part; nested checkouts are excluded from their parent pathspecs.
// Unknown/non-git locations remain uncheckpointed; URI and unavailable folders have no part.
// Fewer than two snapshot folders retain the original cwd-only checkpoint behavior.
export function checkpointScopeParts(input: {
  readonly thread: WorkspaceThread;
  /** The run's record of snapshot folders it can't reach. */
  readonly unavailableFolderPaths?: ReadonlyArray<string> | undefined;
}): ReadonlyArray<OrchestrationV2CheckpointScopePart> | undefined {
  const planned = snapshotWorkspace(input.thread, input.unavailableFolderPaths);
  if (planned === undefined) return undefined;
  const { snapshot, workspace } = planned;
  const members = input.thread.worktrees ?? [];
  // A worktree picked outside the set coordinator holds the primary alone; its
  // sibling folders stay in their own checkouts.
  const worktreePath = input.thread.worktreePath;
  const primaryWorktree =
    worktreePath !== null && !members.some((member) => isPathWithin(member.path, worktreePath))
      ? worktreePath
      : null;
  const drafts: Array<DraftPart> = [];
  workspace.folders.forEach((resolved, index) => {
    const folder = snapshot[index];
    if (folder?.path === undefined || resolved.effectivePath === null) return;
    const key = (location: string) =>
      resolved.isPrimary ? PRIMARY_CHECKPOINT_PART_KEY : partKey(location);
    const checkoutRoot = folder.checkoutRoot;
    // The prefix is in the checkout's path space even when the folder is reached through a symlink.
    const relativePath =
      checkoutRoot == null
        ? null
        : (folder.checkoutPrefix ?? relativePathWithin(checkoutRoot, folder.path));
    const alone = (cwd: string, vcs: DraftPart["vcs"]) =>
      drafts.push({
        key: key(folder.path!),
        cwd,
        vcs,
        checkoutRoot: null,
        folders: [{ folderPath: folder.path!, label: folder.label, relativePath: "" }],
      });
    if (checkoutRoot == null || relativePath === null) {
      alone(resolved.effectivePath, null);
      return;
    }
    if (resolved.isPrimary && primaryWorktree !== null) {
      alone(primaryWorktree, "git");
      return;
    }
    const entry = { folderPath: folder.path, label: folder.label, relativePath };
    const existing = drafts.find(
      (draft) => draft.checkoutRoot !== null && isSamePath(draft.checkoutRoot, checkoutRoot),
    );
    if (existing !== undefined) {
      existing.folders.push(entry);
      return;
    }
    drafts.push({
      key: key(checkoutRoot),
      cwd: worktreeSetPath(checkoutRoot, members),
      vcs: "git",
      checkoutRoot,
      folders: [entry],
    });
  });

  // Every checkout the snapshot knows, reachable this run or not, so a parent
  // never stages a missing child checkout as deleted.
  const checkouts = snapshot.flatMap((folder) =>
    folder.checkoutRoot == null
      ? []
      : [{ root: folder.checkoutRoot, cwd: worktreeSetPath(folder.checkoutRoot, members) }],
  );
  return drafts.map((draft) => {
    const included = outermost(draft.folders.map((folder) => folder.relativePath));
    // Ownership is frozen in the snapshot: an unavailable nested member must
    // not become a deletion attributed to its reachable parent folder.
    const unavailableNested = snapshot.flatMap((folder, index) => {
      if (
        workspace.folders[index]?.effectivePath !== null ||
        folder.path === undefined ||
        folder.checkoutRoot == null ||
        draft.checkoutRoot === null ||
        !isSamePath(folder.checkoutRoot, draft.checkoutRoot)
      )
        return [];
      const below = folder.checkoutPrefix ?? relativePathWithin(folder.checkoutRoot, folder.path);
      return below !== null && below !== "" && included.some((path) => covers(path, below))
        ? [below]
        : [];
    });
    const nested =
      draft.checkoutRoot === null
        ? []
        : outermost(
            checkouts.flatMap((checkout) => {
              if (isSamePath(checkout.root, draft.checkoutRoot!)) return [];
              const below = relativePathWithin(draft.cwd, checkout.cwd);
              return below !== null && below !== "" && included.some((path) => covers(path, below))
                ? [below]
                : [];
            }),
          );
    return {
      key: draft.key,
      cwd: draft.cwd,
      vcs: draft.vcs,
      pathspecs: [
        ...included.map((path) => (path === "" ? "." : `:(literal)${path}`)),
        ...outermost([...nested, ...unavailableNested]).map((path) => `:(exclude,literal)${path}`),
      ],
      folders: draft.folders,
    };
  });
}

export function checkpointPlanForRun(
  scope: OrchestrationV2CheckpointScope,
  thread: Pick<
    OrchestrationV2AppThread,
    "projectId" | "worktreePath" | "workspaceFolders" | "worktrees"
  >,
): NonNullable<OrchestrationV2Run["checkpointPlan"]> {
  return {
    cwd: scope.cwd,
    ...(scope.parts === undefined ? {} : { parts: scope.parts }),
    ...(scope.parts === undefined &&
    thread.workspaceFolders === undefined &&
    thread.worktrees === undefined
      ? { repositoryWorkspace: { projectId: thread.projectId, worktreePath: thread.worktreePath } }
      : {}),
  };
}

/** The root scope is shared across runs; use the scope and repository locations admitted for this one. */
export function checkpointScopeForRun(input: {
  readonly scope: OrchestrationV2CheckpointScope;
  readonly thread?: WorkspaceThread;
  readonly run: Pick<OrchestrationV2Run, "checkpointPlan" | "unavailableFolderPaths"> &
    Partial<Pick<OrchestrationV2Run, "id">>;
}): OrchestrationV2CheckpointScope {
  const { scope, thread, run } = input;
  if (run.checkpointPlan !== undefined) {
    const { parts: _latestParts, ...root } = scope;
    const { cwd, parts } = run.checkpointPlan;
    return { ...root, cwd, ...(parts === undefined ? {} : { parts }) };
  }
  if (scope.parts === undefined || thread === undefined || scope.runId === run.id) return scope;
  const parts = checkpointScopeParts({
    thread,
    unavailableFolderPaths: run.unavailableFolderPaths,
  });
  return parts?.[0] === undefined ? scope : { ...scope, cwd: parts[0].cwd, parts };
}

/** Where a run of a thread with several snapshot folders works: each folder it can reach. */
export function runFolderPaths(
  thread: WorkspaceThread,
  run: Pick<OrchestrationV2Run, "unavailableFolderPaths">,
): ReadonlyArray<string> {
  return (
    snapshotWorkspace(thread, run.unavailableFolderPaths)?.workspace.folders.flatMap((folder) =>
      folder.effectivePath === null ? [] : [folder.effectivePath],
    ) ?? []
  );
}

/**
 * The checkouts a file restore of `checkpoint` writes: its git parts, where the
 * turn left them. A checkpoint without parts is its scope's whole cwd.
 */
export function checkpointRestoreParts(
  scope: Pick<OrchestrationV2CheckpointScope, "cwd">,
  checkpoint: Pick<OrchestrationV2Checkpoint, "parts" | "ref" | "status">,
): ReadonlyArray<OrchestrationV2CheckpointPart> {
  return (
    checkpoint.parts ?? [
      {
        key: PRIMARY_CHECKPOINT_PART_KEY,
        cwd: scope.cwd,
        vcs: "git",
        pathspecs: ["."],
        folders: [],
        ref: checkpoint.ref,
        status: checkpoint.status,
      },
    ]
  ).filter((part) => part.vcs === "git");
}

/**
 * A multi-part checkpoint's status: `error` if any git part errored, else
 * `ready` only when every git part is, else `missing`. Parts outside git don't
 * count, so a checkpoint without a git part is `missing`.
 */
export function checkpointBarrierStatus(
  parts: ReadonlyArray<Pick<OrchestrationV2CheckpointPart, "vcs" | "status">>,
): OrchestrationV2CheckpointStatus {
  const git = parts.filter((part) => part.vcs === "git");
  if (git.some((part) => part.status === "error")) return "error";
  return git.length > 0 && git.every((part) => part.status === "ready") ? "ready" : "missing";
}
