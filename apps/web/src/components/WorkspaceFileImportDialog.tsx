import { msg, T, useGT, useMessages } from "gt-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useState } from "react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useProjects } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";
import { useImportWorkspaceFile, workspaceFileErrorMessage } from "../hooks/useImportWorkspaceFile";
import { WorkspaceFilePickerDialog } from "./WorkspaceFilePickerDialog";
import { Button } from "./ui/button";
import { Select, SelectTrigger, SelectValue, SelectPopup, SelectItem } from "./ui/select";
import { toastManager } from "./ui/toast";

export function WorkspaceFileImportDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly initialPath?: string;
  readonly onOpenChange: (open: boolean) => void;
  readonly onImported: (ref: ScopedProjectRef) => void | Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const importFile = useImportWorkspaceFile();
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const plainProjects = useProjects().filter(
    (project) => project.environmentId === props.environmentId && project.workspaceFile == null,
  );
  const [linkExisting, setLinkExisting] = useState(false);
  const [linkProjectId, setLinkProjectId] = useState<ProjectId | null>(null);
  return (
    <WorkspaceFilePickerDialog
      {...props}
      title={gt`Import workspace file`}
      onSelect={async (path) => {
        let projectId: ProjectId;
        if (linkExisting) {
          const existing = plainProjects.find((project) => project.id === linkProjectId);
          if (!existing) throw new Error(m(msg("Choose an existing project to link.")));
          const result = await updateProject({
            environmentId: props.environmentId,
            input: { projectId: existing.id, workspaceFilePath: path },
          });
          if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          projectId = existing.id;
        } else {
          const importedId = await importFile(props.environmentId, path);
          if (importedId === null) return;
          projectId = importedId;
        }
        const ref = scopeProjectRef(props.environmentId, projectId);
        try {
          await props.onImported(ref);
        } catch (error) {
          toastManager.add({
            type: "error",
            title: m(msg("The project was saved, but could not be opened")),
            description: workspaceFileErrorMessage(error, m),
          });
        }
      }}
    >
      {plainProjects.length ? (
        <div className="space-y-2">
          <Button size="sm" variant="link" onClick={() => setLinkExisting(!linkExisting)}>
            {linkExisting ? gt`Import as a new project instead` : gt`Link existing project instead`}
          </Button>
          {linkExisting ? (
            <>
              <p className="text-xs text-muted-foreground">
                <T>
                  The file must list this project's folder first. Its title, settings, and history
                  are kept.
                </T>
              </p>
              <Select
                value={linkProjectId}
                onValueChange={(value) =>
                  setLinkProjectId(
                    plainProjects.find((project) => project.id === value)?.id ?? null,
                  )
                }
              >
                <SelectTrigger size="sm" aria-label={gt`Existing project to link`}>
                  <SelectValue>
                    {() =>
                      plainProjects.find((project) => project.id === linkProjectId)?.title ??
                      gt`Choose a project`
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {plainProjects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.title} · {project.workspaceRoot}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </>
          ) : null}
        </div>
      ) : null}
    </WorkspaceFilePickerDialog>
  );
}
