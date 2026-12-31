import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useScopedSettingsWriteAllowed } from "./useScopedSettings";
import { scopedSettingsTargetMember } from "./scopedSettings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { T3ProjectFileScript } from "@t3tools/contracts/t3ProjectFile";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { projectFolders } from "@t3tools/shared/workspaceFolders";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { useMessages, T, useGT } from "gt-react";
import { useState } from "react";
import { useT3ProjectFileState } from "../../hooks/useT3ProjectFileScripts";
import { textDirection } from "../../textDirection";
import { useEnvironments } from "../../state/environments";
import {
  EMPTY_PROJECT_SCRIPT_INPUT,
  editorRequestForScript,
  ProjectScriptEditorDialog,
  ScriptIcon,
  type NewProjectScriptInput,
  type ProjectScriptEditorRequest,
} from "../projectScriptEditor";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ProjectActionsList } from "./ProjectActionsList";
import { useProjectScriptSettings } from "./useProjectScriptSettings";
import {
  SettingsInertControl,
  SettingsRow,
  SettingsSection,
  useSettingsControlLock,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

const ACTION_SETTING_KEYS = ["defaultProjectScripts"] as const;

export function ProjectActionsSettings() {
  const m = useMessages();
  const gt = useGT();
  const { scope, targets, target } = useSettingsScope();
  const { environments } = useEnvironments();
  const representativeConfig = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
        ?.serverConfig
    : undefined;
  const scripts = target?.settings.defaultProjectScripts ?? [];
  const keybindings = representativeConfig?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS;
  const mixed = targets.some(
    (candidate) =>
      JSON.stringify(candidate.settings.defaultProjectScripts) !== JSON.stringify(scripts),
  );
  const canWriteSettings = useScopedSettingsWriteAllowed();
  const [request, setRequest] = useState<
    (ProjectScriptEditorRequest & { folderScopeOwner: string | undefined }) | null
  >(null);
  const { saving, persist, submit } = useProjectScriptSettings(
    targets.flatMap((candidate) => {
      const environment = environments.find(
        (entry) => entry.environmentId === candidate.environmentId,
      );
      if (!environment?.serverConfig) return [];
      const member = scopedSettingsTargetMember(scope, candidate);
      return [
        {
          environmentId: candidate.environmentId,
          settings: environment.serverConfig.settings,
          keybindings: environment.serverConfig.keybindings,
          ...(member ? { project: member } : {}),
        },
      ];
    }),
  );

  const representativeMember = target ? scopedSettingsTargetMember(scope, target) : undefined;
  const folderScopeOwner = representativeMember
    ? `${representativeMember.environmentId}:${representativeMember.id}`
    : undefined;
  const canUseFolderScope =
    (scope.kind === "project" || scope.kind === "checkout") &&
    scope.environmentId !== null &&
    scope.members.length === 1 &&
    targets.length === 1;
  const folders =
    representativeMember &&
    representativeConfig?.workspaceFileProjects === true &&
    canUseFolderScope
      ? projectFolders(representativeMember).map((folder) => ({
          ...folder,
          availability: representativeMember.folders?.find((entry) => entry.path === folder.path)
            ?.availability,
        }))
      : [];
  const [importFolder, setImportFolder] = useState<{ projectKey: string; path: string } | null>(
    null,
  );
  const importFolderPath =
    canUseFolderScope && importFolder?.projectKey === representativeMember?.physicalProjectKey
      ? importFolder?.path
      : undefined;
  const selectedImportFolder = folders.find((folder) => folder.path === importFolderPath);
  const t3File = useT3ProjectFileState(
    representativeMember?.environmentId ?? EnvironmentId.make("none"),
    importFolderPath === undefined
      ? (representativeMember?.workspaceRoot ?? null)
      : (selectedImportFolder?.path ?? null),
  );
  const importableScripts = t3File.scripts.filter(
    (fileScript) =>
      !scripts.some(
        (script) =>
          (script.folderPath ?? undefined) === importFolderPath &&
          (script.command === fileScript.command ||
            script.name.toLowerCase() === fileScript.name.toLowerCase()),
      ),
  );
  const importFileScript = async (fileScript: T3ProjectFileScript) => {
    const payload: NewProjectScriptInput = {
      name: fileScript.name,
      command: fileScript.command,
      icon: fileScript.icon ?? "play",
      runOnWorktreeCreate:
        importFolderPath === undefined && (fileScript.runOnWorktreeCreate ?? false),
      waitForSetup:
        importFolderPath === undefined &&
        fileScript.runOnWorktreeCreate === true &&
        fileScript.async === false,
      runOnSettle: fileScript.runOnSettle ?? false,
      stopOnSettle: fileScript.stopOnSettle ?? false,
      keybinding: null,
      previewUrl: fileScript.previewUrl ?? null,
      autoOpenPreview: fileScript.previewUrl ? (fileScript.autoOpenPreview ?? false) : false,
      folderPath: importFolderPath ?? null,
    };
    let createdScriptId: string | undefined;
    const result = await submit(null, payload, (id) => {
      createdScriptId = id;
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setRequest({
        scriptId: null,
        folderScopeOwner,
        initial: payload,
        ...(createdScriptId ? { createdScriptId } : {}),
        error:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Failed to import action.`,
      });
    }
  };

  const isEnvironmentScope = scope.kind !== "project" && scope.kind !== "checkout";
  const actionsLock = useSettingsControlLock({
    serverScoped: true,
    settingKeys: ACTION_SETTING_KEYS,
  });
  const importMenu =
    importableScripts.length > 0 ? (
      <Menu>
        <MenuTrigger
          render={
            <Button
              id="import-scripts"
              size="xs"
              variant="ghost"
              disabled={saving || !canWriteSettings}
              type="button"
            />
          }
        >
          <T>Import scripts</T>
          <ChevronDownIcon className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuGroup>
            <MenuGroupLabel>
              <T>Import from t3.json</T>
            </MenuGroupLabel>
            <p className="px-2 pb-2 text-pretty text-sm text-muted-foreground">
              <T>Add actions declared by this checkout without editing them first.</T>
            </p>
          </MenuGroup>
          <MenuSeparator />
          {importableScripts.map((fileScript) => (
            <MenuItem
              key={`${fileScript.name} ${fileScript.command}`}
              onClick={() => void importFileScript(fileScript)}
            >
              <ScriptIcon icon={fileScript.icon ?? "play"} className="size-4 shrink-0" />
              <div className="min-w-0 flex-1">
                <div
                  dir={textDirection(fileScript.name)}
                  className="w-fit max-w-full truncate font-medium"
                >
                  {fileScript.name}
                </div>
                <div className="truncate font-mono text-muted-foreground">{fileScript.command}</div>
              </div>
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    ) : null;

  const showImportFolder = folders.length > 1 || importFolderPath !== undefined;
  const importControls =
    importMenu || showImportFolder ? (
      <div className="flex flex-wrap items-center gap-1.5">
        {showImportFolder ? (
          <Select
            value={importFolderPath ?? ""}
            onValueChange={(value) =>
              setImportFolder(
                value && representativeMember
                  ? { projectKey: representativeMember.physicalProjectKey, path: value }
                  : null,
              )
            }
          >
            <SelectTrigger size="sm" aria-label={gt`Import actions from folder`}>
              <SelectValue>
                {selectedImportFolder?.label ??
                  (importFolderPath ? gt`Unavailable folder` : gt`Primary folder`)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="">
                <T>Primary folder</T>
              </SelectItem>
              {folders.slice(1).map((folder) => (
                <SelectItem
                  key={folder.path ?? folder.label}
                  value={folder.path ?? folder.label}
                  disabled={!folder.path || folder.availability === "unavailable"}
                >
                  {folder.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
        {importMenu}
      </div>
    ) : null;

  return (
    <SettingsSection
      id="project-actions"
      title={isEnvironmentScope ? gt`Default actions` : gt`Actions`}
      description={
        isEnvironmentScope
          ? gt`Inherited by every project on this environment unless overridden.`
          : undefined
      }
      headerAction={
        importControls && actionsLock.reason !== undefined ? (
          <SettingsInertControl reason={actionsLock.reason}>{importControls}</SettingsInertControl>
        ) : (
          importControls
        )
      }
    >
      {mixed ? (
        <SettingsRow
          title={gt`Different actions across checkouts`}
          description={gt`Narrow the selection above to one checkout to edit its list. Adding an action here adds it to every selected checkout.`}
        />
      ) : (
        <ProjectActionsList
          scripts={scripts}
          folders={folders}
          keybindings={keybindings}
          disabled={saving || !canWriteSettings}
          onEdit={(script) =>
            setRequest({ ...editorRequestForScript(script, keybindings), folderScopeOwner })
          }
        />
      )}
      <SettingsRow
        serverScoped
        settingKeys={ACTION_SETTING_KEYS}
        mixed={mixed}
        title={
          <span className="inline-flex items-center gap-2">
            <PlusIcon className="size-3.5 text-muted-foreground" />
            {gt`Add action`}
          </span>
        }
        description={
          isEnvironmentScope
            ? gt`Runs in each project's checkout or worktree, with an optional shortcut.`
            : gt`Runs in this checkout or its worktree, with an optional shortcut.`
        }
        onResetOverride={() => void persist(() => null)}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={saving || !canWriteSettings || targets.length === 0}
            onClick={() =>
              setRequest({ scriptId: null, initial: EMPTY_PROJECT_SCRIPT_INPUT, folderScopeOwner })
            }
          >
            <PlusIcon className="size-3.5" />
            {gt({ context: "verb, adds a project action" })`Add`}
          </Button>
        }
      />
      {t3File.status === "invalid" ? (
        <SettingsRow
          title={gt`t3.json is invalid`}
          description={gt`A t3.json exists in this checkout but fails to parse, so every action and icon it declares is ignored. Check the JSON syntax and icon values.`}
          className="text-warning"
        />
      ) : null}
      {target && (
        <ProjectScriptEditorDialog
          environmentId={target.environmentId}
          editScope={AuthSettingsWriteScope}
          request={request}
          scripts={scripts}
          folders={folders}
          onSubmit={(id, input, onActionCreated, retryingCreation) => {
            if (
              input.folderPath &&
              (!canUseFolderScope || request?.folderScopeOwner !== folderScopeOwner)
            ) {
              return Promise.reject(
                new Error(gt`Choose one checkout before saving an action with a folder scope.`),
              );
            }
            return submit(id, input, onActionCreated, retryingCreation);
          }}
          onDelete={(id) =>
            void persist((current) => current.filter((script) => script.id !== id), id, null)
          }
          onClose={() => setRequest(null)}
        />
      )}
    </SettingsSection>
  );
}
