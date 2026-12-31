import { missingWorkspacePath } from "@t3tools/contracts/orchestrationV2";
import {
  threadPrimaryPath,
  type WorkspaceProject,
  type WorkspaceThread,
} from "@t3tools/shared/workspaceFolders";

export function resolveMissingThreadWorkspacePath(
  thread: WorkspaceThread | null | undefined,
  project: WorkspaceProject | null | undefined,
  error: string | null | undefined,
): string | null {
  const missingPath = missingWorkspacePath(error);
  return missingPath !== undefined && missingPath === threadPrimaryPath(thread, project)
    ? missingPath
    : null;
}

export function workspaceRecoveryFolderMode(
  thread: WorkspaceThread | null | undefined,
  project:
    | (WorkspaceProject & {
        readonly isScratch?: boolean | undefined;
        readonly workspaceFile?: string | null | undefined;
      })
    | null
    | undefined,
  missingPath: string,
): "project-directory" | "directory" | null {
  if (!project || project.workspaceFile != null) return null;
  return !thread?.worktreePath && !project.isScratch && missingPath === project.workspaceRoot
    ? "project-directory"
    : "directory";
}
