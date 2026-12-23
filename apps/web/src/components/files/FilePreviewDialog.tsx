import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EditorId,
  ProjectId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { PanelRightIcon } from "lucide-react";
import { Suspense, useState } from "react";

import type { DraftId } from "../../composerDraftStore";
import { readLocalStorageValue, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { getClientSettings } from "../../hooks/useSettings";
import { lazyPanel } from "../../lib/lazyPanel";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  closeThreadOverlay,
  makeThreadOverlayAtom,
  useThreadOverlay,
} from "../chat/ChatOverlayHosts";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { FileLinkOpenerContext } from "./fileLinkOpener";
import {
  isMarkdownPreviewFile,
  RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY,
  RENDER_MARKDOWN_STORAGE_KEY,
} from "./filePreviewMode";
import { FileSurfaceFailure } from "./fileSurfaceChrome";
import { workspaceFileOpenReference, type WorkspaceFileContext } from "./workspaceFiles";

const FilePreviewPanel = lazyPanel(() => import("./FilePreviewPanel"));

interface FilePreviewRequest {
  readonly relativePath: string;
  readonly line: number | undefined;
  readonly folderPath: string | undefined;
  readonly revealRequestId: number;
}

const filePreviewDialogAtom = makeThreadOverlayAtom<FilePreviewRequest>("file-preview-dialog");
let lastRevealRequestId = 0;

interface Opener {
  readonly element: Element | null;
  readonly focusVisible: boolean;
}

function readOpener(doc: Document): Opener {
  const element = doc.activeElement;
  return { element, focusVisible: element?.matches(":focus-visible") ?? false };
}

/**
 * Refocuses the link that opened the dialog the way it was focused. After a mouse click, visible
 * focus would open the link's path tooltip over the links above it.
 */
function refocusOpener({ element, focusVisible }: Opener): false {
  // Opening the file in the panel can have moved focus there already.
  if (
    element instanceof HTMLElement &&
    element.isConnected &&
    element.ownerDocument.activeElement?.matches(
      "body, [data-slot=dialog-popup], [data-slot=dialog-popup] *",
    ) !== false
  ) {
    element.focus({ preventScroll: true, focusVisible });
  }
  return false;
}

/** Opens a file link where the user chose: in a dialog over the chat, or in the side panel. */
export function openFileLinkFromChat(
  threadRef: ScopedThreadRef,
  relativePath: string,
  line: number | undefined,
  folderPath?: string,
): void {
  const panels = useRightPanelStore.getState();
  if (
    getClientSettings().fileLinkOpenTarget === "panel" ||
    relativePath === "." ||
    /[\\/]$/.test(relativePath)
  ) {
    panels.openFile(threadRef, relativePath, line, undefined, folderPath);
    return;
  }
  // A side chat's links open over the thread whose panel holds it.
  const hostRef = rightPanelHostRef(threadRef);
  // An earlier link may still be looking up its file; the newer click wins.
  panels.markUserAction(hostRef);
  appAtomRegistry.set(filePreviewDialogAtom, {
    threadKey: scopedThreadKey(hostRef),
    value: { relativePath, line, folderPath, revealRequestId: ++lastRevealRequestId },
  });
}

// Anything the dialog's content opens in the side panel (a folder, a diff, a browser tab) would
// land behind the dialog, so the dialog gives way to it.
useRightPanelStore.subscribe((state, previous) => {
  const threadKey = appAtomRegistry.get(filePreviewDialogAtom)?.threadKey;
  if (threadKey === undefined) return;
  const changed = (
    field: "byThreadKey" | "userActionRevisionByThreadKey" | "closeRevisionByThreadKey",
  ) => state[field][threadKey] !== previous[field][threadKey];
  if (
    state.byThreadKey[threadKey]?.isOpen &&
    changed("byThreadKey") &&
    changed("userActionRevisionByThreadKey") &&
    !changed("closeRevisionByThreadKey")
  ) {
    closeThreadOverlay(filePreviewDialogAtom);
  }
});

export function FilePreviewDialogHost(props: {
  readonly threadRef: ScopedThreadRef;
  /** Shown without the thread's side panel, as in a workflow run, so the panel needs its page. */
  readonly panelOnThreadPage: boolean;
  readonly workspaceRoot: string | undefined;
  readonly workspace?: WorkspaceFileContext | undefined;
  readonly workspaceRequired?: boolean;
  readonly projectName: string | null;
  readonly projectId: ProjectId | undefined;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly pendingSurfaceIds: ReadonlySet<string>;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
  readonly workspaceMutationId: string | null;
}) {
  const { threadRef, workspaceRoot, workspace, workspaceRequired, projectName } = props;
  const gt = useGT();
  const file = useThreadOverlay(filePreviewDialogAtom, scopedThreadKey(threadRef));
  const open = file !== null && workspaceRoot !== undefined && projectName !== null;
  const [openedFile, setOpenedFile] = useState<{
    readonly request: FilePreviewRequest;
    readonly path: string;
    readonly scope: WorkspaceFileContext["scope"] | undefined;
  } | null>(null);
  if (open && file !== openedFile?.request && (!workspaceRequired || workspace !== undefined)) {
    const reference = workspaceFileOpenReference(
      workspace,
      file.relativePath,
      workspaceRoot,
      file.folderPath,
    );
    setOpenedFile({
      request: file,
      path: reference?.canonicalPath ?? file.relativePath,
      scope: reference?.scope ?? workspace?.scope,
    });
  }
  // Revalidate the original pin when the host's workspace changes.
  const pinned = file === openedFile?.request ? openedFile : null;
  const relativePath = pinned?.path ?? file?.relativePath ?? "";
  const scope = pinned?.scope;
  const folderPath = scope?.folderPath ?? file?.folderPath;
  const liveReference =
    workspaceRoot !== undefined && folderPath !== undefined
      ? workspaceFileOpenReference(workspace, relativePath, workspaceRoot, folderPath)
      : null;
  const unavailable =
    (workspaceRequired ||
      workspace !== undefined ||
      scope !== undefined ||
      folderPath !== undefined) &&
    (liveReference?.absolutePath == null ||
      liveReference.scope.projectId !== scope?.projectId ||
      liveReference.scope.threadId !== scope?.threadId);
  const doc = useOwnerWindow().document;
  const [opener, setOpener] = useState(() => readOpener(doc));
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setOpener(readOpener(doc));
  }
  const navigate = useNavigate();
  const openPanelFile = (relativePath: string, line?: number, folderPath?: string) => {
    useRightPanelStore.getState().openFile(threadRef, relativePath, line, undefined, folderPath);
    if (props.panelOnThreadPage) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
    }
  };
  const openInPanel = (relativePath: string, line: number | undefined, folderPath?: string) => {
    // The panel remembers its own Markdown view; keep the one being read.
    if (line === undefined && isMarkdownPreviewFile(relativePath)) {
      writeLocalStorageValue(
        RENDER_MARKDOWN_STORAGE_KEY,
        readLocalStorageValue(RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY, true, Schema.Boolean),
        false,
        Schema.Boolean,
      );
    }
    openPanelFile(relativePath, line, folderPath);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) return;
        // A link clicked in the dialog may still be looking up its file; it must not reopen this.
        useRightPanelStore.getState().markUserAction(threadRef);
        closeThreadOverlay(filePreviewDialogAtom);
      }}
    >
      <DialogPopup
        className="h-[min(85dvh,56rem)] max-w-5xl overflow-hidden"
        closeButtonSize="icon-xs"
        finalFocus={() => refocusOpener(opener)}
      >
        {open ? (
          <>
            <DialogTitle className="sr-only" dir="ltr">
              {file.relativePath}
            </DialogTitle>
            {unavailable ? (
              <FileSurfaceFailure message={gt`This file is unavailable.`} />
            ) : (
              <>
                <div className="flex shrink-0 justify-end py-2 pe-10">
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => openInPanel(relativePath, file.line, folderPath)}
                  >
                    <PanelRightIcon />
                    <T>Open in panel</T>
                  </Button>
                </div>
                <FileLinkOpenerContext value={openFileLinkFromChat}>
                  <Suspense fallback={null}>
                    <FilePreviewPanel
                      dialog
                      environmentId={threadRef.environmentId}
                      cwd={workspaceRoot}
                      workspace={workspace}
                      folderPath={folderPath}
                      projectName={projectName}
                      projectId={props.projectId}
                      threadRef={threadRef}
                      composerDraftTarget={props.composerDraftTarget}
                      keybindings={props.keybindings}
                      availableEditors={props.availableEditors}
                      openInShortcutEnabled
                      relativePath={relativePath}
                      revealLine={file.line ?? null}
                      revealRequestId={file.revealRequestId}
                      onOpenFile={(path, _tabMode, targetFolderPath) =>
                        openFileLinkFromChat(threadRef, path, undefined, targetFolderPath)
                      }
                      onNavigateFolder={(path, _trail, _keepSource, targetFolderPath) =>
                        openPanelFile(path || ".", undefined, targetFolderPath)
                      }
                      folderTrail={undefined}
                      onPendingChange={props.onPendingChange}
                      selectedFilePending={props.pendingSurfaceIds.has(`file:${relativePath}`)}
                      workspaceMutationId={props.workspaceMutationId}
                    />
                  </Suspense>
                </FileLinkOpenerContext>
              </>
            )}
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
