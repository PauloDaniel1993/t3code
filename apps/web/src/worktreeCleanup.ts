import { isSameOrInsideProjectPath } from "@t3tools/shared/path";
import { orphanedThreadWorktreePaths } from "@t3tools/shared/workspaceFolders";

import type { Project, ThreadShell } from "./types";

export function getOrphanedWorktreePathsForThread(
  threads: ReadonlyArray<Pick<ThreadShell, "id" | "worktreePath" | "worktrees">>,
  threadId: ThreadShell["id"],
  projects: ReadonlyArray<Pick<Project, "workspaceRoot" | "folders">> = [],
): ReadonlyArray<string> {
  const paths = orphanedThreadWorktreePaths(threads, threadId);
  const projectPaths = projects.flatMap((project) => [
    project.workspaceRoot,
    ...(project.folders?.flatMap((folder) => (folder.path === undefined ? [] : [folder.path])) ??
      []),
  ]);
  // Removing a set must not delete a project or another project's linked folder.
  return paths.some((path) =>
    projectPaths.some((projectPath) => isSameOrInsideProjectPath(path, projectPath)),
  )
    ? []
    : paths;
}

export function formatWorktreePathForDisplay(worktreePath: string): string {
  const trimmed = worktreePath.trim();
  if (!trimmed) {
    return worktreePath;
  }

  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  const lastPart = parts[parts.length - 1]?.trim() ?? "";
  return lastPart.length > 0 ? lastPart : trimmed;
}
