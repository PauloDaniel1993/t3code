import {
  trimAsciiWhitespace,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type ScheduledTask,
  type VcsRef,
} from "@t3tools/contracts";

type WorkspaceStrategy = OrchestrationV2ThreadLaunchWorkspaceStrategy;

export function scheduledTaskWorkspaceStrategy(
  task: Pick<ScheduledTask, "projectId" | "workspaceStrategy"> | null,
  projectId: string,
  draft: WorkspaceStrategy,
  worktreeBaseRef: string,
): WorkspaceStrategy {
  const saved = task?.workspaceStrategy;
  if (
    task?.projectId === projectId &&
    saved?.type === draft.type &&
    (draft.type !== "worktree" ||
      (saved.type === "worktree" &&
        draft.baseRef === saved.baseRef &&
        (draft.startFromOrigin ?? false) === (saved.startFromOrigin ?? false))) &&
    (draft.type !== "existing_worktree" ||
      (saved.type === "existing_worktree" && draft.worktreePath === saved.worktreePath))
  )
    return saved;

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
