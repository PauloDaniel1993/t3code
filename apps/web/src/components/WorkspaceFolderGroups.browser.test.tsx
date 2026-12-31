import { RegistryProvider, useAtomInitialValues, useAtomMount } from "@effect/atom-react";
import {
  SshConnectionProfile,
  SshConnectionTarget,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../test/render";
import { environmentPresentations } from "../state/presentation";
import { WorkspaceFolderGroups } from "./WorkspaceFolderGroups";
import { workspaceFolderRows } from "./workspaceFolders.logic";

function ConnectedFolderGroups({
  presentation,
  ...props
}: ComponentProps<typeof WorkspaceFolderGroups> & { presentation: EnvironmentPresentation }) {
  const atom = environmentPresentations.presentationAtom(props.environmentId);
  useAtomInitialValues([Atom.initialValue(atom, presentation)]);
  useAtomMount(atom);
  return <WorkspaceFolderGroups {...props} />;
}

it("opens a workspace folder's editor submenu and runs the selected editor from the keyboard", async () => {
  const environmentId = EnvironmentId.make("workspace-folder-menu");
  const environment = { environmentId, connectionId: "ssh-folder", label: "Build host" };
  const presentation: EnvironmentPresentation = {
    entry: {
      target: SshConnectionTarget.make(environment),
      profile: Option.some(
        SshConnectionProfile.make({
          ...environment,
          target: { alias: "build", hostname: "build", username: null, port: null },
        }),
      ),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    serverConfig: null,
    refusedRouteIds: [],
  };
  const openExternal = vi.fn(async (_url: string) => true);
  using _desktop = stubGlobal("desktopBridge", {
    openExternal,
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentEnabled: () => false,
  });
  const rows = workspaceFolderRows(
    {
      id: ProjectId.make("workspace-folder-menu"),
      workspaceRoot: "/checkout/api",
      folders: [
        { path: "/checkout/api", label: "api", name: "API" },
        { path: "/checkout/ui", label: "ui", name: "UI" },
      ],
    },
    null,
  );
  await using screen = await render(
    <RegistryProvider>
      <ConnectedFolderGroups
        environmentId={environmentId}
        presentation={presentation}
        rows={rows}
        availableEditors={["vscode"]}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
      />
    </RegistryProvider>,
  );
  const actions = screen.getByRole("button", { name: "Actions for UI" });
  (actions.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const submenu = page.getByRole("menuitem", { name: "Open in…" });
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(submenu).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  const editor = page.getByRole("menuitem", { name: /^VS Code/ });
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(submenu).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(actions).toHaveFocus();

  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("{ArrowDown}{ArrowRight}");
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => openExternal.mock.calls)
    .toEqual([["vscode://vscode-remote/ssh-remote+build/checkout/ui?windowId=_blank"]]);
  await expect.element(submenu).not.toBeInTheDocument();
});
