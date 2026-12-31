import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import FilePreviewPanel from "./FilePreviewPanel";
import { getProjectFileQueryAtom, optimisticFileAtom } from "./projectFilesQueryState";

const threadRef = {
  environmentId: EnvironmentId.make("file-panel-environment"),
  threadId: ThreadId.make("file-panel-thread"),
};

it("does not open the primary folder's file when a pinned tab's folder is gone", async () => {
  const cwd = "/workspace/api";
  const relativePath = "ui/guide.md";
  const contents = "# Primary checkout guide";
  const fileAtom = optimisticFileAtom(threadRef.environmentId, cwd, relativePath);
  using _file = { [Symbol.dispose]: appAtomRegistry.mount(fileAtom) };
  appAtomRegistry.set(fileAtom, {
    saved: true,
    confirmingQuery: getProjectFileQueryAtom(threadRef.environmentId, cwd, relativePath),
    data: { relativePath, contents, byteLength: contents.length, truncated: false },
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <FilePreviewPanel
        environmentId={threadRef.environmentId}
        cwd={cwd}
        folderPath="/workspace/ui"
        projectName="App"
        projectId={ProjectId.make("file-panel-project")}
        relativePath={relativePath}
        threadRef={threadRef}
        composerDraftTarget={threadRef}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        availableEditors={[]}
        openInShortcutEnabled={false}
        revealLine={null}
        revealRequestId={0}
        onOpenFile={() => {}}
        onNavigateFolder={() => {}}
        folderTrail={undefined}
        onPendingChange={() => {}}
        selectedFilePending={false}
        workspaceMutationId={null}
      />
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByRole("alert")).toHaveTextContent("This file is unavailable.");
  await expect.element(screen.getByText("Primary checkout guide")).not.toBeInTheDocument();
});
