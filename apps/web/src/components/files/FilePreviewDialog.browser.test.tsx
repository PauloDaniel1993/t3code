import { useAtomInitialValues } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthFilesystemReadScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import appCss from "~/index.css?inline";
import { useRightPanelStore } from "~/rightPanelStore";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import ChatMarkdown from "../ChatMarkdown";
import { FilePreviewDialogHost, openFileLinkFromChat } from "./FilePreviewDialog";
import { FileLinkOpenerContext } from "./fileLinkOpener";
import { getProjectFileQueryAtom, optimisticFileAtom } from "./projectFilesQueryState";
import { workspaceFileContext } from "./workspaceFiles";

const threadRef = {
  environmentId: EnvironmentId.make("file-preview-environment"),
  threadId: ThreadId.make("file-preview-thread"),
};
const projectId = ProjectId.make("file-preview-project");
const workspaceRoot = "/workspace/api";
const secondFolder = "/workspace/ui";
const folderEntries = [
  { name: "API", label: "api", path: workspaceRoot },
  { name: "UI", label: "ui", path: secondFolder },
];
const relativePath = "ui/guide.md";
const scope = { projectId, threadId: threadRef.threadId, folderPath: secondFolder };
const readQuery = getProjectFileQueryAtom(
  threadRef.environmentId,
  workspaceRoot,
  relativePath,
  scope,
);
const fileAtom = optimisticFileAtom(threadRef.environmentId, workspaceRoot, relativePath, scope);
const sessionAtom = environmentSession.sessionStateAtom(threadRef.environmentId);
const session: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
  scopes: [AuthFilesystemReadScope],
};

function WorkspacePreview({ withSecondFolder }: { withSecondFolder: boolean | null }) {
  useAtomInitialValues([Atom.initialValue(sessionAtom, AsyncResult.success(session))]);
  const workspace = workspaceFileContext(
    { id: projectId, workspaceRoot, workspaceFile: "/workspace/app.code-workspace" },
    {
      worktreePath: null,
      workspaceFolders: withSecondFolder ? folderEntries : [folderEntries[0]!],
    },
    threadRef.threadId,
    withSecondFolder !== null,
  );
  return (
    <>
      <FileLinkOpenerContext value={openFileLinkFromChat}>
        <ChatMarkdown
          cwd={workspaceRoot}
          threadRef={threadRef}
          text={`[Read the UI guide](${secondFolder}/guide.md)`}
        />
      </FileLinkOpenerContext>
      <FilePreviewDialogHost
        threadRef={threadRef}
        panelOnThreadPage={false}
        workspaceRoot={workspaceRoot}
        workspace={workspace}
        workspaceRequired
        projectName="App"
        projectId={projectId}
        composerDraftTarget={threadRef}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        availableEditors={[]}
        pendingSurfaceIds={new Set()}
        onPendingChange={() => {}}
        workspaceMutationId={null}
      />
    </>
  );
}

it("pins a chat link to its secondary workspace folder through preview and panel handoff", async () => {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const previousSettings = getClientSettings();
  using _settings = {
    [Symbol.dispose]: () => __setClientSettingsForTests(previousSettings),
  };
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fileLinkOpenTarget: "dialog" });
  using _panel = {
    [Symbol.dispose]: () => useRightPanelStore.getState().removeThread(threadRef),
  };
  const preview = (withSecondFolder: boolean | null) => (
    <AppAtomRegistryProvider>
      <WorkspacePreview withSecondFolder={withSecondFolder} />
    </AppAtomRegistryProvider>
  );
  const contents = "# Secondary checkout guide";
  using _file = { [Symbol.dispose]: appAtomRegistry.mount(fileAtom) };
  appAtomRegistry.set(fileAtom, {
    saved: true,
    confirmingQuery: readQuery,
    data: { relativePath, contents, byteLength: contents.length, truncated: false },
  });
  await using screen = await render(preview(null));
  const link = screen.getByRole("link", { name: "Read the UI guide" });
  const dialog = page.getByRole("dialog");
  await link.click();
  await expect.element(dialog.getByRole("alert")).toHaveTextContent("This file is unavailable.");
  await screen.rerender(preview(true));
  await expect
    .element(dialog.getByRole("heading", { name: "Secondary checkout guide" }))
    .toBeVisible();
  await dialog.getByRole("button", { name: "Open in panel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]).toMatchObject({
    activeSurfaceId: `file:${relativePath}`,
    surfaces: [{ kind: "file", relativePath, folderPath: secondFolder }],
  });

  await link.click();
  await expect
    .element(dialog.getByRole("heading", { name: "Secondary checkout guide" }))
    .toBeVisible();
  await screen.rerender(preview(false));
  await expect.element(dialog.getByRole("alert")).toHaveTextContent("This file is unavailable.");
  await expect
    .element(dialog.getByRole("button", { name: "Open in panel" }))
    .not.toBeInTheDocument();
  await dialog.getByRole("button", { name: "Close" }).click();
});
