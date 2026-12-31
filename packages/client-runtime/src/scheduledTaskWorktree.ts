import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import type { VcsRef } from "@t3tools/contracts/git";
import { refSearchMatcher, sanitizeNewRefName } from "@t3tools/shared/git";
import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";

type WorkspaceStrategy = OrchestrationV2ThreadLaunchWorkspaceStrategy;
type TaskWorkspace = Pick<ScheduledTask, "projectId" | "workspaceStrategy">;

export function scheduledTaskWorkspaceStrategy(
  originalTask: TaskWorkspace | null,
  liveTask: TaskWorkspace | null,
  projectId: string,
  draft: WorkspaceStrategy,
  worktreeBaseRef: string,
): WorkspaceStrategy {
  const original = originalTask?.workspaceStrategy;
  if (
    liveTask !== null &&
    originalTask?.projectId === projectId &&
    original?.type === draft.type &&
    (draft.type !== "worktree" ||
      (original.type === "worktree" &&
        draft.baseRef === original.baseRef &&
        (draft.startFromOrigin ?? false) === (original.startFromOrigin ?? false))) &&
    (draft.type !== "existing_worktree" ||
      (original.type === "existing_worktree" && draft.worktreePath === original.worktreePath))
  )
    // A task moved to another project meanwhile has that project's checkout; keep the pair this form saves.
    return liveTask.projectId === projectId ? liveTask.workspaceStrategy : original;

  if (draft.type === "worktree") return { ...draft, baseRef: worktreeBaseRef };
  if (draft.type === "existing_worktree")
    return { ...draft, worktreePath: draft.worktreePath.trim() };
  return draft;
}

/** An empty base is automatic: the project's default branch, else `main` or `master`. */
export function scheduledTaskWorktreeBaseRef(
  baseRef: string,
  refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault">>,
): string {
  const picked = trimAsciiWhitespace(baseRef);
  if (picked) return picked;
  const defaultRef = refs.find((ref) => ref.isDefault);
  if (defaultRef) return defaultRef.name;
  for (const name of ["main", "master"]) {
    const match = refs.find((ref) => ref.name === name || ref.name === `origin/${name}`);
    if (match) return match.name;
  }
  return "main";
}

// Git refs cannot hold ASCII whitespace, so `feature login` searches as `feature-login`.
export function scheduledTaskBaseBranches<T extends Pick<VcsRef, "name" | "isRemote">>(
  refs: ReadonlyArray<T>,
  query: string,
): T[] {
  const matches = refSearchMatcher(sanitizeNewRefName(query));
  return refs.filter((ref) => !ref.isRemote && matches(ref.name));
}
