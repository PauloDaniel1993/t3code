import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import {
  useWorkspaceFileContext,
  type WorkspaceFileContext,
} from "~/components/files/workspaceFiles";
import { useEnvironment } from "~/state/environments";
import { useThreadProjection, useProjects } from "~/state/entities";

import { useHandleNewThread } from "./useHandleNewThread";
import { threadPrimaryPath } from "@t3tools/shared/workspaceFolders";

export interface ActiveProjectTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly workspace?: WorkspaceFileContext | undefined;
  readonly projectName: string;
  readonly threadRef: ScopedThreadRef;
}

export function useActiveProjectTarget(): ActiveProjectTarget | null {
  const { activeDraftThread, activeThread, routeThreadRef } = useHandleNewThread();
  const projects = useProjects();
  const detail = useThreadProjection(routeThreadRef)?.projection.thread;
  const environment = useEnvironment(
    activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null,
  );
  const thread = activeThread ?? activeDraftThread;
  const threadId = activeThread?.id ?? activeDraftThread?.threadId;
  const project = thread
    ? projects.find(
        (candidate) =>
          candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
      )
    : null;
  const cwd = threadPrimaryPath(detail ?? thread, project);
  const binding = detail ?? activeDraftThread;

  const workspace = useWorkspaceFileContext(
    project,
    {
      worktreePath: binding?.worktreePath ?? null,
      workspaceFolders: detail?.workspaceFolders,
      worktrees: detail?.worktrees,
    },
    activeThread?.id,
    environment?.serverConfig?.workspaceFileProjects === true,
  );
  if (
    !thread ||
    !threadId ||
    !project ||
    !cwd ||
    (activeThread && activeThread.workspaceFolderCount !== undefined && !detail)
  )
    return null;

  return {
    environmentId: project.environmentId,
    cwd,
    projectName: project.title,
    workspace,
    threadRef: scopeThreadRef(thread.environmentId, threadId),
  };
}
