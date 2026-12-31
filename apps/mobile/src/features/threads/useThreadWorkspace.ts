import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useProject } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom } from "../../state/server";
import {
  resolveMissingThreadWorkspacePath,
  workspaceRecoveryFolderMode,
} from "@t3tools/client-runtime/workspace-recovery";

export function useCanMoveThreadWorkspace(environmentId: EnvironmentId | null) {
  const permitted = useAtomValue(
    projectEnvironment.moveThreadWorkspace.permissionAtom(environmentId),
  );
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      environmentId !== null &&
      configs.get(environmentId)?.environment.capabilities.threadWorkspaceMoves === true,
  );
}

export function useMissingWorkspace(thread: EnvironmentThreadShell | null | undefined) {
  const project = useProject(
    thread ? scopeProjectRef(thread.environmentId, thread.projectId) : null,
  );
  const missingPath = resolveMissingThreadWorkspacePath(
    thread,
    project,
    thread?.runtime?.lastError,
  );
  const recovery = useEnvironmentQuery(
    thread && missingPath !== null
      ? filesystemEnvironment.workspaceRecovery({
          environmentId: thread.environmentId,
          input: {
            path: missingPath,
            failureKey: thread.runtime?.lastErrorSource ?? thread.latestRun?.runId ?? thread.id,
          },
        })
      : null,
  );
  if (
    missingPath === null ||
    // A failed check, such as on a connection without filesystem read, must not block sending.
    recovery.error !== null ||
    recovery.data?.entries[0]?.kind === "directory"
  )
    return null;
  return {
    path: missingPath,
    folderMode: workspaceRecoveryFolderMode(thread, project, missingPath),
    checking: recovery.isPending,
    check: recovery.refresh,
  };
}
