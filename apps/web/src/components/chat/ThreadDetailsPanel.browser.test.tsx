import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type AuthSessionState,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import { sentTodosInput } from "@t3tools/client-runtime/project-todos";
import { EnvironmentId, ProjectId, ThreadId, TodoId } from "@t3tools/contracts/baseSchemas";
import { type Todo, TODO_TEXT_MAX_CHARS, TodoError } from "@t3tools/contracts/todo";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VcsRef } from "@t3tools/contracts/git";
import { ThreadIssueLink } from "@t3tools/contracts/issue";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const decodeIssueLink = Schema.decodeUnknownSync(ThreadIssueLink);
const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  issues: [] as unknown[],
  configLoaded: true,
  workspaceFile: undefined as string | undefined,
  configAtom: null as unknown,
  providersAtom: null as unknown,
  hasServerThread: true,
  trackedFolders: [] as string[],
  statusAtom: null as unknown,
  refsAtom: null as unknown,
  runWorkspaceAction: vi.fn(),
  switchWorktreeSetBranch: vi.fn(),
  commitHook: Promise.withResolvers<{ createdBranch?: string }>(),
  /** Lets a test answer a command itself, to hold a save open. */
  answerCommand: null as
    | ((command: unknown, value: unknown) => Promise<unknown> | undefined)
    | null,
}));

// The read of t3.json is a cache: a re-read is the only way to see what is on disk now.
const t3File = vi.hoisted(() => ({
  disk: "",
  cached: "",
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/components/files/projectFilesQueryState"), async (importOriginal) => {
  const actual = await importOriginal();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useProjectFileQuery: ((_environmentId: unknown, _cwd: string, relativePath: string | null) => {
      const contents = useSyncExternalStore(
        (listener) => {
          t3File.listeners.add(listener);
          return () => t3File.listeners.delete(listener);
        },
        () => t3File.cached,
      );
      const refresh = () => {
        t3File.cached = t3File.disk;
        for (const listener of t3File.listeners) listener();
      };
      const data =
        relativePath === "t3.json" && contents !== ""
          ? { relativePath, contents, byteLength: contents.length, truncated: false }
          : null;
      return {
        data,
        error: null,
        isPending: false,
        readError: null,
        isNotFile: false,
        isFile: data !== null,
        refresh,
      };
    }) as never,
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const threadShell = (ref: unknown) =>
    ref === null || !state.hasServerThread
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          runtime: null,
          pullRequests: state.pullRequests,
          issues: state.issues,
        };
  return {
    ...(await importOriginal()),
    useProject: ((ref: unknown) =>
      ref === null
        ? null
        : {
            id: "project",
            environmentId: "environment",
            title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
            workspaceRoot: state.workspaceRoot,
            scripts: [],
            trackedFolders:
              state.trackedFolders.length > 0
                ? state.trackedFolders.map((path) => ({ path, name: path }))
                : state.workspaceFile
                  ? [{ path: "/work/tracked", name: "Tracked" }]
                  : [],
          }) as never,
    useProjects: (() => []) as never,
    useQuietThreadShell: threadShell as never,
    readThreadShell: threadShell as never,
    useThreadIssueLinks: (() => state.issues) as never,
    useServerConfigs: (() =>
      new Map(
        state.configLoaded
          ? [
              [
                EnvironmentId.make("environment"),
                {
                  scratchWorkspaceRoot: SCRATCH_ROOT,
                  environment: { capabilities: { pullRequests: true } },
                },
              ],
            ]
          : [],
      )) as never,
    useServerConfigEnvironmentIds: () =>
      new Set(state.configLoaded ? [EnvironmentId.make("environment")] : []),
  };
});
vi.mock(import("~/state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    providersIgnoringCheckedAtAtom: ((environmentId) =>
      state.providersAtom ??
      actual.providersIgnoringCheckedAtAtom(
        environmentId,
      )) as typeof actual.providersIgnoringCheckedAtAtom,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => state.configAtom) as never,
    },
  };
});
vi.mock(import("~/state/use-atom-command"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomCommand: ((command: never, options: never) => {
      const run = actual.useAtomCommand(command, options);
      return (value: never, call: never) =>
        state.answerCommand?.(command, value) ?? run(value, call);
    }) as never,
  };
});
vi.mock(import("~/state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope, AuthOrchestrationOperateScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    } as const satisfies AuthSessionState),
  );
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => session) as never,
    },
    useEnvironmentScope: (_environmentId, scope) => scope === AuthSourceControlWriteScope,
    readEnvironmentScope: (_environmentId, scope) => scope === AuthSourceControlWriteScope,
  };
});
// Neither folder is a repository by default, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  const emptyRefs = Atom.make(
    AsyncResult.success({
      refs: [],
      isRepo: false,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  const allowed = Atom.make(true);
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: vi.fn(() => state.statusAtom ?? notARepo) as never,
      listRefs: (() => state.refsAtom ?? emptyRefs) as never,
      refreshLocalStatusForPicker: {
        ...actual.vcsEnvironment.refreshLocalStatusForPicker,
        run: () => Effect.void,
      } as never,
      switchRef: {
        ...actual.vcsEnvironment.switchRef,
        run: (_registry: unknown, target: { input: { refName: string } }) =>
          Effect.succeed({ refName: target.input.refName }),
      } as never,
      runWorkspaceAction: {
        ...actual.vcsEnvironment.runWorkspaceAction,
        permissionAtom: () => allowed,
        run: () => Effect.promise(() => state.runWorkspaceAction()),
      } as never,
      switchWorktreeSetBranch: {
        ...actual.vcsEnvironment.switchWorktreeSetBranch,
        permissionAtom: () => allowed,
        run: () => Effect.promise(() => state.switchWorktreeSetBranch()),
      } as never,
    },
    // Every commit waits for the hook, which rejects it.
    vcsActionManager: {
      ...actual.vcsActionManager,
      runStackedAction: () => ({
        label: "commit",
        run: (_registry, input) =>
          Effect.promise(() => state.commitHook.promise).pipe(
            Effect.tap((created) =>
              Effect.sync(() =>
                input.onProgress?.({
                  actionId: input.actionId,
                  cwd: state.folder,
                  action: input.action,
                  kind: "action_failed",
                  phase: "commit",
                  message: "Rejected by hook",
                  ...created,
                }),
              ),
            ),
            Effect.andThen(Effect.fail("Rejected by hook")),
          ),
      }),
    },
  };
});

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { todoContextRecord } from "@t3tools/shared/composerContextReferences";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells, threadKeepsTodos } from "../../state/threads";
import { vcsEnvironment } from "../../state/vcs";
import { useThreadRepositoryPinsStore } from "../../threadRepositoryPinsStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { GitActionsControl } from "../GitActionsControl";
import { PopoverCreateHandle } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";
import { makeComposerMentionDragHandlers } from "./composerMentionDrag";
import { ThreadDetailsTodos } from "./ThreadDetailsTodos";
import { useDraftTodoRefresh } from "./useDraftTodoRefresh";
import { ThreadDetailsContext } from "./ThreadDetailsUsage";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { WorkspaceThread } from "@t3tools/shared/workspaceFolders";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  issues?: ThreadIssueLink[];
  configLoaded?: boolean;
  workspaceFile?: string;
  hasServerThread?: boolean;
  repo?: { currentBranch: string; refs: readonly VcsRef[] };
  workingTree?: { insertions: number; deletions: number; files?: readonly string[] };
  draftId?: DraftId;
}) {
  state.configLoaded = input.configLoaded ?? true;
  state.workspaceFile = input.workspaceFile;
  if (state.configAtom === null) {
    state.configAtom = Atom.make<unknown>(undefined);
  }
  appAtomRegistry.set(
    state.configAtom as Atom.Writable<unknown>,
    state.configLoaded
      ? {
          scratchWorkspaceRoot: SCRATCH_ROOT,
          environment: { capabilities: { pullRequests: true } },
          settings: {},
        }
      : undefined,
  );
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.trackedFolders = [];
  state.pullRequests = input.pullRequests ?? [];
  state.issues = input.issues ?? [];
  state.hasServerThread = input.hasServerThread ?? true;
  state.statusAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: input.repo.currentBranch,
          hasWorkingTreeChanges: input.workingTree !== undefined,
          workingTree: {
            rootPath: input.workspaceRoot,
            files: (input.workingTree?.files ?? []).map((path) => ({
              path,
              insertions: 1,
              deletions: 0,
            })),
            insertions: input.workingTree?.insertions ?? 0,
            deletions: input.workingTree?.deletions ?? 0,
          },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          aheadOfDefaultCount: 0,
          pr: null,
        }),
      )
    : null;
  state.refsAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          refs: input.repo.refs,
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: input.repo.refs.length,
        }),
      )
    : null;
  state.commitHook = Promise.withResolvers();
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    openChanges: vi.fn(),
    [Symbol.dispose]: () => {
      if (input.draftId) useComposerDraftStore.getState().clearDraftThread(input.draftId);
      anchor.remove();
    },
  };
}

const machines = (["This Mac", "Server"] as const).map((label, index) => ({
  environmentId: EnvironmentId.make(index === 0 ? "environment" : "other"),
  projectId: ProjectId.make("project"),
  label,
  isPrimary: index === 0,
  machine: "server" as const,
}));

function Panel({
  fixture,
  draftId,
  draftEnvMode,
  worktreePath,
  isGitRepo = false,
  offersWorkspaceModes = false,
  forceNewWorktree = false,
  onMachines = false,
  withScripts = false,
  workspaceThread,
  activeThreadRef = threadRef,
}: {
  fixture: ReturnType<typeof setup>;
  draftId?: DraftId;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  worktreePath?: string | null;
  isGitRepo?: boolean;
  offersWorkspaceModes?: boolean;
  forceNewWorktree?: boolean;
  onMachines?: boolean;
  withScripts?: boolean;
  workspaceThread?: WorkspaceThread;
  activeThreadRef?: ScopedThreadRef;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  const detailsPlacement = state.workspaceFile ? { ...placement, height: 1200 } : placement;
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: noop,
          detailsCardTopInset: 0,
          preferredDetailsCard: detailsPlacement,
          detailsCardPlacement: detailsPlacement,
        }}
      >
        <ThreadDetailsPanel
          anchor={fixture.anchor}
          handle={fixture.handle}
          environmentId={activeThreadRef.environmentId}
          threadId={activeThreadRef.threadId}
          projectId={ProjectId.make("project")}
          {...(draftId ? { draftId } : {})}
          composerDraftTarget={draftId ?? activeThreadRef}
          worktreePath={
            worktreePath !== undefined
              ? worktreePath
              : draftEnvMode === undefined && !state.workspaceFile
                ? state.folder
                : null
          }
          {...(state.workspaceFile
            ? {
                workspaceProject: {
                  id: ProjectId.make("project"),
                  workspaceRoot: state.workspaceRoot,
                  workspaceFile: state.workspaceFile,
                },
              }
            : {})}
          isServerThread={draftEnvMode === undefined}
          workspaceThread={workspaceThread}
          activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
          activeProjectScripts={withScripts ? [] : undefined}
          preferredScriptId={null}
          keybindings={[]}
          availableEditors={[]}
          showOpenInPicker={false}
          openInShortcutEnabled={false}
          gitCwd={state.folder}
          workspaceMutationId={null}
          isGitRepo={isGitRepo}
          offersWorkspaceModes={offersWorkspaceModes}
          forceNewWorktree={forceNewWorktree}
          envLocked={draftEnvMode === undefined}
          availableEnvironments={onMachines ? machines : []}
          {...(onMachines ? { onEnvironmentChange: noop } : {})}
          onEnvModeChange={noop}
          envMode={draftEnvMode ?? "local"}
          startFromOrigin={false}
          onStartFromOriginChange={noop}
          onComposerFocusRequest={noop}
          onOpenChanges={fixture.openChanges}
          onRunProjectScript={noop}
          onAddProjectScript={scriptResult}
          onUpdateProjectScript={scriptResult}
          onDeleteProjectScript={scriptResult}
          usage={{} as never}
          taskList={null}
        />
      </ChatCanvasContext>
    </RegistryContext.Provider>
  );
}

it("keeps tracked repositories visible in a workspace-file project", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    workspaceFile: "/work/plain/project.code-workspace",
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect
    .element(page.getByText("Repositories appear here once this thread changes them."))
    .toBeVisible();
});

const workspaceThread = {
  worktreePath: "/set/api",
  workspaceFolders: [
    { path: "/work/api", name: "API", label: "api", checkoutRoot: "/work/api" },
    { path: "/work/web", name: "Web", label: "web", checkoutRoot: "/work/web" },
    { path: "/work/notes", name: "Notes", label: "notes", checkoutRoot: null },
  ],
  worktrees: [
    { repositoryRoot: "/work/api", path: "/set/api", branch: "feature" },
    { repositoryRoot: "/work/web", path: "/set/web", branch: "feature" },
  ],
} satisfies WorkspaceThread;

function setupVersionControl(
  threadDetailsItems: typeof DEFAULT_CLIENT_SETTINGS.threadDetailsItems,
) {
  const previous = getClientSettings();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, threadDetailsItems });
  const fixture = setup({
    workspaceRoot: "/work/api",
    folder: "/set/api",
    workspaceFile: "/work/project.code-workspace",
    repo: {
      currentBranch: "feature",
      refs: [{ name: "release", current: false, isDefault: false, worktreePath: null }],
    },
  });
  return {
    ...fixture,
    [Symbol.dispose]: () => {
      fixture[Symbol.dispose]();
      __setClientSettingsForTests(previous);
    },
  };
}

it.each([
  { items: {}, block: "git" },
  { items: { branch: false }, block: "git" },
  { items: { gitActions: false, changes: false }, block: "branch" },
])(
  "renders the workspace breakdown and non-Git rows once in $block for $items",
  async ({ items, block }) => {
    using fixture = setupVersionControl(items);
    await using _screen = await render(
      <Panel fixture={fixture} workspaceThread={workspaceThread} />,
    );
    const breakdown = page.getByRole("button", { name: /Per-repo breakdown/ });
    const sharedFolder = page.getByText("· not checkpointed", { exact: false });
    const owningBlock = () => breakdown.element().closest("[data-thread-details-block-id]");
    await vi.waitFor(() => {
      expect(breakdown.elements()).toHaveLength(1);
      const versionControlBlocks = sharedFolder
        .elements()
        .map((element) =>
          element.closest(
            '[data-thread-details-block-id="branch"], [data-thread-details-block-id="git"]',
          ),
        )
        .filter((element) => element !== null);
      expect(versionControlBlocks).toHaveLength(1);
      expect(versionControlBlocks[0]).toBe(owningBlock());
      expect(owningBlock()).toHaveAttribute("data-thread-details-block-id", block);
    });
    await breakdown.click();
    await vi.waitFor(() => expect(owningBlock()?.textContent).toContain("Web"));
  },
);

it("blocks Push all and switching the shared branch while the other operation is running", async () => {
  using fixture = setupVersionControl({ gitActions: true });
  const push = Promise.withResolvers<{ results: [] }>();
  const switchBranch = Promise.withResolvers<void>();
  state.runWorkspaceAction.mockReset().mockReturnValue(push.promise);
  state.switchWorktreeSetBranch.mockReset().mockReturnValue(switchBranch.promise);
  await using _screen = await render(<Panel fixture={fixture} workspaceThread={workspaceThread} />);
  const branch = page.getByRole("button", { name: "Switch shared branch" });
  const pushAll = page.getByRole("button", { name: "Push all" });
  await expect.element(branch).toBeEnabled();
  const branchButton = branch.element();
  await expect.element(pushAll).toBeEnabled();
  const pushButton = pushAll.element();
  await pushAll.click();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect.element(page.getByRole("button", { name: "Running…" })).toBeDisabled();
  expect(branchButton).toHaveProperty("disabled", true);
  push.resolve({ results: [] });
  await expect.element(branch).toBeEnabled();

  await branch.click();
  const release = page.getByRole("button", { name: "release", exact: true });
  await release.click();
  await expect.element(release).toBeDisabled();
  expect(pushButton).toHaveProperty("disabled", true);
  switchBranch.resolve();
  await expect.element(pushAll).toBeEnabled();
});

it("keeps concurrent workspace operations scoped to their threads in the same panel", async () => {
  using fixture = setupVersionControl({ gitActions: true });
  const push = Promise.withResolvers<{ results: [] }>();
  const switchBranch = Promise.withResolvers<void>();
  state.runWorkspaceAction.mockReset().mockReturnValue(push.promise);
  state.switchWorktreeSetBranch.mockReset().mockReturnValue(switchBranch.promise);
  const otherThreadRef = { ...threadRef, threadId: ThreadId.make("other-thread") };
  await using screen = await render(<Panel fixture={fixture} workspaceThread={workspaceThread} />);
  const branch = page.getByRole("button", { name: "Switch shared branch" });
  const pushAll = page.getByRole("button", { name: "Push all" });

  await expect.element(branch).toBeEnabled();
  const firstBranchButton = branch.element();
  await pushAll.click();
  await page.getByRole("button", { name: "Continue" }).click();
  expect(firstBranchButton).toHaveProperty("disabled", true);
  await screen.rerender(
    <Panel fixture={fixture} workspaceThread={workspaceThread} activeThreadRef={otherThreadRef} />,
  );
  const otherPushButton = pushAll.element();
  expect(otherPushButton).toHaveProperty("disabled", false);
  await branch.click();
  const release = page.getByRole("button", { name: "release", exact: true });
  await release.click();
  await expect.element(release).toBeDisabled();

  await act(() => push.resolve({ results: [] }));
  await expect.element(release).toBeDisabled();
  expect(otherPushButton).toHaveProperty("disabled", true);
  switchBranch.resolve();
  await expect.element(pushAll).toBeEnabled();
});

it("updates the draft base branch instead of checking out a previous worktree when forceNewWorktree is set", async () => {
  const worktreePath = "/work/repo/.t3/worktrees/prev";
  const draftId = DraftId.make("multi-model-draft");
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: worktreePath,
    hasServerThread: false,
    repo: {
      currentBranch: "t3/previous",
      refs: [
        { name: "t3/previous", current: true, isDefault: false, worktreePath },
        { name: "feature", current: false, isDefault: false, worktreePath: null },
        { name: "main", current: false, isDefault: true, worktreePath: "/work/repo" },
      ],
    },
    draftId,
  });
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    scopeProjectRef(threadRef.environmentId, ProjectId.make("project")),
    draftId,
  );
  store.setDraftThreadContext(draftId, {
    branch: "t3/previous",
    worktreePath,
    envMode: "worktree",
  });

  await using _screen = await render(
    <Panel
      fixture={fixture}
      draftId={draftId}
      draftEnvMode="worktree"
      worktreePath={worktreePath}
      isGitRepo
      offersWorkspaceModes
      forceNewWorktree
    />,
  );

  const branchTrigger = page.getByRole("combobox", { name: /^Branch:/ });
  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From t3/previous");
  await branchTrigger.click();
  await page.getByRole("option", { name: "feature", exact: true }).click();

  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From feature");
  expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
    branch: "feature",
    worktreePath: null,
    envMode: "worktree",
  });
});

it("opens uncommitted changes from a pinned checkout under a plain folder", async () => {
  using fixture = setup({
    workspaceRoot: "/work",
    folder: "/work",
    repo: { currentBranch: "five-circuits", refs: [] },
    workingTree: { insertions: 84, deletions: 2, files: ["viewer.c"] },
  });
  const repositoryPath = "/work/tracks";
  const status = vi.mocked(vcsEnvironment.status).mockClear();
  state.trackedFolders = ["/work/main", repositoryPath];
  const pins = useThreadRepositoryPinsStore.getState();
  pins.pin(threadRef, { repositoryPath, name: "tracks" });
  try {
    await using _screen = await render(<Panel fixture={fixture} worktreePath={null} />);
    const row = page.getByRole("group", { name: "Repository tracks" });
    await row.getByRole("button", { name: "tracks five-circuits", exact: true }).click();
    const changes = row.getByRole("button", { name: /^Changes/ });
    await expect.element(changes).toHaveAccessibleName(/84 additions, 2 deletions/);
    expect(
      status.mock.calls.some(
        ([{ input }]) => input.cwd === repositoryPath && input.includeRemote !== false,
      ),
    ).toBe(false);
    await changes.click();
    expect(fixture.openChanges).toHaveBeenCalledWith(repositoryPath, "unstaged");
  } finally {
    pins.unpin(threadRef, repositoryPath);
  }
});

it("names the Changes row's line counts in words for screen readers", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: {
      currentBranch: "feature",
      refs: [{ name: "feature", current: true, isDefault: false, worktreePath: "/work/repo" }],
    },
    workingTree: { insertions: 9_999, deletions: 10_000 },
  });

  await using _screen = await render(<Panel fixture={fixture} isGitRepo />);

  const changes = page.getByRole("button", { name: /^Changes/ });
  await expect.element(changes.getByText("+9,999")).toBeVisible();
  await expect.element(changes.getByText("-10k")).toBeVisible();
  await expect.element(changes).toHaveAccessibleName(/9,?999 additions, 10,?000 deletions/);
});

it("keeps the message and left-out files of a commit that fails after you left the folder", async () => {
  const folder = "/work/failed-commit";
  const open = (currentBranch: string) =>
    setup({
      workspaceRoot: folder,
      folder,
      repo: { currentBranch, refs: [] },
      workingTree: { insertions: 2, deletions: 0, files: ["now.txt", "later.txt"] },
    });
  const openCommitDialog = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  };
  const gitActions = (
    <RegistryContext.Provider value={appAtomRegistry}>
      <GitActionsControl
        target={{ key: folder, cwd: folder, name: "repo" }}
        threadRef={threadRef}
      />
    </RegistryContext.Provider>
  );
  const message = page.getByPlaceholder("Leave empty to auto-generate");

  using _before = open("feature");
  await using screen = await render(gitActions);
  await openCommitDialog();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("checkbox", { name: "Include later.txt" }).click();
  await message.fill("Explain the change");
  await page.getByRole("button", { name: "Commit on new branch", exact: true }).click();
  await expect.element(message).not.toBeInTheDocument();

  using toast = vi.spyOn(toastManager, "add");
  const { commitHook } = state;
  await screen.unmount();
  commitHook.resolve({ createdBranch: "new" });
  await vi.waitFor(() => expect(toast).toHaveBeenCalled());

  using _after = open("new");
  await using _returned = await render(gitActions);
  await openCommitDialog();
  await expect.element(message).toHaveValue("Explain the change");
  await expect.element(page.getByText("Excluded", { exact: true })).toBeInTheDocument();

  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(message).not.toBeInTheDocument();
  await openCommitDialog();
  await expect.element(message).toHaveValue("");
});

it("lists a linked issue when the project root is not a repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    issues: [
      decodeIssueLink({
        tracker: "jira",
        host: "example.atlassian.net",
        scope: "PROJ",
        key: "PROJ-7",
        projectId: "project",
        url: "https://example.atlassian.net/browse/PROJ-7",
        source: "agent",
        linkedAt: "2026-12-10T00:00:00.000Z",
        displayKey: "PROJ-7",
        title: "Linked from a plain folder",
      }),
    ],
  });

  await using _screen = await render(<Panel fixture={fixture} />);

  await expect
    .element(page.getByRole("link", { name: "Issue PROJ-7: Linked from a plain folder" }))
    .toBeInTheDocument();
});

it("gives screen readers the context row's details in its name, on an element with a role", async () => {
  await using _screen = await render(
    <ThreadDetailsContext
      usage={{
        usedTokens: 91_325,
        maxTokens: 1_000_000,
        usedPercentage: 9.1325,
        remainingTokens: 908_675,
        remainingPercentage: 90.8675,
        inputTokens: 91_273,
        cachedInputTokens: 90_810,
        outputTokens: 52,
        autoCompactThreshold: 967_000,
        updatedAt: "2026-12-24T00:00:00.000Z",
      }}
    />,
  );

  const row = page.getByLabelText(/^Context: 9% used/);
  // NVDA browse mode ignores the name of an element without a role.
  await expect.element(row).toHaveAttribute("role");
  await expect.element(row).toHaveAccessibleName(/cached.*output.*compact/i);
});

it("keeps the project's tasks reachable on a short card", async () => {
  onTestFinished(() => localStorage.removeItem("t3code:project-todos-open"));
  const projectId = ProjectId.make("project");
  const task = (id: string, text: string, status: "todo" | "done") => ({
    id: TodoId.make(id),
    projectId,
    text,
    status,
    createdAt: "2026-12-31T00:00:00.000Z",
    ...(status === "done" ? { completedAt: "2026-12-31T01:00:00.000Z" } : {}),
  });
  const requested: Array<number | "counts" | undefined> = [];
  const firstStatus = Atom.make<"todo" | "done">("todo");
  const canEdit = Atom.make(true);
  using _live = vi.spyOn(serverEnvironment, "todosLive").mockImplementation(({ input }) => {
    requested.push(input.todoIds ? "counts" : input.completedLimit);
    return Atom.make((get) =>
      AsyncResult.success({
        // Completed tasks are only sent when asked for. The last one is on screen past its page.
        todos: [
          ...(input.todoIds ? [] : [task("todo:1", "Fix the sidebar", get(firstStatus))]),
          ...[
            task("todo:2", "Write the notes", "done"),
            ...Array.from({ length: 11 }, (_, index) =>
              task(`old:${index}`, `Old ${index}`, "done"),
            ),
          ].filter((_, index) =>
            input.completedLimit === 6
              ? index < 4 || index > 9
              : index < (input.completedLimit ?? 0),
          ),
        ],
        openCount: get(firstStatus) === "done" ? 0 : 1,
        completedCount: get(firstStatus) === "done" ? 113 : 112,
      }),
    ) as never;
  });
  using _canEdit = vi
    .spyOn(serverEnvironment.addTodo, "permissionAtom")
    .mockReturnValue(canEdit as never);
  const todos = (compact: boolean) => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadDetailsTodos
        environmentId={threadRef.environmentId}
        projectId={projectId}
        threadId={threadRef.threadId}
        composerTarget={threadRef}
        onComposerFocusRequest={() => {}}
        answeringQuestion={false}
        compact={compact}
      />
    </RegistryContext.Provider>
  );
  await using screen = await render(todos(true));

  const row = page.getByRole("button", { name: "Expand project tasks, 1 open" });
  // Closed, it keeps no rows: each follows its threads.
  await expect.element(page.getByText("Fix the sidebar")).not.toBeInTheDocument();
  // The row is the block's only toggle, so focus has somewhere to go when the last task leaves.
  expect(screen.container.querySelector("[data-project-todos] button[aria-expanded]")).toBe(
    row.element(),
  );
  await row.click();
  // The mark is a checkbox named by its task, inside a list named by its section.
  const list = page.getByRole("list", { name: "To do" });
  await expect.element(list.getByRole("checkbox", { name: "Fix the sidebar" })).not.toBeChecked();
  // Closed, the list was asked for its counts alone.
  expect([...new Set(requested)]).toEqual(["counts", 0]);

  await page.getByRole("button", { name: /^Complete/ }).click();
  await expect
    .element(
      page.getByRole("list", { name: "Complete" }).getByRole("checkbox", {
        name: "Write the notes",
      }),
    )
    .toBeChecked();
  // A section opens with a few, so the rest of the card stays near.
  const completed = page.getByRole("list", { name: "Complete" }).getByRole("checkbox");
  await expect.element(completed).toHaveLength(5);
  // The keyboard goes to the first new row, for someone who can only read the list to its menu.
  appAtomRegistry.set(canEdit, false);
  await page.getByRole("button", { name: "Show 100 more" }).click();
  await expect.element(completed).toHaveLength(12);
  await expect.element(page.getByRole("button", { name: "Task actions Old 3" })).toHaveFocus();
  // Short again before all of them were shown.
  await page.getByRole("button", { name: "Show fewer" }).click();
  await expect.element(completed).toHaveLength(5);
  await expect.element(page.getByRole("button", { name: "Show 100 more" })).toHaveFocus();
  await page.getByRole("button", { name: "Show 100 more" }).click();
  await expect.element(completed).toHaveLength(12);
  appAtomRegistry.set(canEdit, true);
  expect([...new Set(requested)]).toEqual(["counts", 0, 6, 106]);

  // A row drags as a whole, so its words are copied from its menu.
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await page.getByRole("button", { name: "Task actions Write the notes" }).click();
  await page.getByRole("menuitem", { name: "Copy text" }).click();
  expect(write).toHaveBeenCalledWith("Write the notes");

  // What is being typed survives the card growing back to full size.
  await page.getByRole("textbox", { name: "Add a project task" }).fill("Half a thought");
  await screen.rerender(todos(false));
  await expect
    .element(page.getByRole("textbox", { name: "Add a project task" }))
    .toHaveValue("Half a thought");

  // So does a rewording, when the agent completes the task while the user is typing it.
  await page.getByRole("button", { name: "Task actions Fix the sidebar" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  const edit = page
    .getByRole("list", { name: "To do" })
    .getByRole("textbox", { name: "Edit task" });
  await edit.fill("Fix the sidebar today");
  appAtomRegistry.set(firstStatus, "done");
  // It stays on screen where its edit holds it, and is counted once, where it is now.
  await expect.element(page.getByRole("button", { name: /^To do\s*0/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /^Complete\s*113/ })).toBeVisible();
  await expect.element(edit).toHaveValue("Fix the sidebar today");

  // A second row can be reworded at the same time; the first keeps its words.
  await page.getByRole("button", { name: "Task actions Write the notes" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  const second = page
    .getByRole("list", { name: "Complete" })
    .getByRole("textbox", { name: "Edit task" });
  await second.fill("Write the release notes");
  await expect.element(edit).toHaveValue("Fix the sidebar today");

  // Closing the card takes the list off the page. Nothing unsaved is lost when it opens again.
  await screen.unmount();
  await using _reopened = await render(todos(false));
  await expect
    .element(page.getByRole("textbox", { name: "Add a project task" }))
    .toHaveValue("Half a thought");
  await expect.element(edit).toHaveValue("Fix the sidebar today");
  await expect.element(second).toHaveValue("Write the release notes");
  // Nor how far a section was opened.
  await expect.element(page.getByRole("button", { name: "Show fewer" })).toBeVisible();
  // An edit that came back with the card does not take the keyboard from the chat.
  expect(document.activeElement).toBe(document.body);

  // Closing that section makes it short again, so a long one is not sent with every change.
  const section = page.getByRole("button", { name: /^Complete/ });
  await section.click();
  await section.click();
  await expect.element(page.getByRole("button", { name: "Show 100 more" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Show fewer" })).not.toBeInTheDocument();

  // Cancelling ends an edit and drops its words; focus stays in the list.
  await second.click();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(
      page
        .getByRole("list", { name: "Complete" })
        .getByRole("checkbox", { name: "Write the notes" }),
    )
    .toBeChecked();
  await edit.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(edit).not.toBeInTheDocument();
  expect(document.activeElement).not.toBe(document.body);
  await page.getByRole("textbox", { name: "Add a project task" }).fill("");
});

it("shows the task block and its add field while the list loads", async () => {
  using _live = vi
    .spyOn(serverEnvironment, "todosLive")
    .mockReturnValue(Atom.make(AsyncResult.initial(true)) as never);
  using _canEdit = vi
    .spyOn(serverEnvironment.addTodo, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadDetailsTodos
        environmentId={threadRef.environmentId}
        projectId={ProjectId.make("project")}
        threadId={threadRef.threadId}
        composerTarget={threadRef}
        onComposerFocusRequest={() => {}}
        answeringQuestion={false}
        compact={false}
      />
    </RegistryContext.Provider>,
  );
  // Nothing below the block jumps when the list arrives, and no count is claimed before it does.
  await expect.element(page.getByRole("textbox", { name: "Add a project task" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Project tasks" })).toHaveTextContent("");
  await expect.element(page.getByText(/^To do/)).not.toBeInTheDocument();

  // A paste past the limit stays whole in the field and is refused in words, not saved cut.
  using toast = vi.spyOn(toastManager, "add");
  const field = page.getByRole("textbox", { name: "Add a project task" });
  const long = "x".repeat(TODO_TEXT_MAX_CHARS + 1);
  await field.click();
  document.execCommand("insertText", false, long);
  await expect.element(field).toHaveValue(long);
  await page.getByRole("button", { name: "Add project task" }).click();
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "This task is too long" })),
  );
  await expect.element(field).toHaveValue(long);
  await field.fill("");
});

it("drags a task onto the composer", async () => {
  const todo: Todo = {
    id: TodoId.make("todo:1"),
    projectId: ProjectId.make("project"),
    text: "Fix the sidebar",
    status: "todo",
    createdAt: "2026-12-31T00:00:00.000Z",
  };
  using _live = vi
    .spyOn(serverEnvironment, "todosLive")
    .mockReturnValue(
      Atom.make(AsyncResult.success({ todos: [todo], openCount: 1, completedCount: 0 })) as never,
    );
  const dropped: unknown[] = [];
  const handlers = makeComposerMentionDragHandlers({
    insertMentionAtEnd: () => false,
    insertPullRequestAtEnd: () => false,
    insertTodoAtEnd: (task) => {
      dropped.push(task);
      return "inserted";
    },
    setDragActive: () => {},
    onInsertRejected: () => {},
  });
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadDetailsTodos
        environmentId={threadRef.environmentId}
        projectId={todo.projectId}
        threadId={threadRef.threadId}
        composerTarget={threadRef}
        onComposerFocusRequest={() => {}}
        answeringQuestion={false}
        compact={false}
      />
      <div
        data-testid="composer"
        className="h-20"
        onDragEnterCapture={handlers.onDragEnter}
        onDragOverCapture={handlers.onDragOver}
        onDropCapture={handlers.onDrop}
      />
    </RegistryContext.Provider>,
  );
  await userEvent.dragAndDrop(page.getByText("Fix the sidebar"), page.getByTestId("composer"));
  const { createdAt: _createdAt, ...task } = todo;
  expect(dropped).toEqual([task]);
});

it("says when the thread that holds a Doing task stopped, and lets another take it", async () => {
  const projectId = ProjectId.make("project");
  const running = Atom.make(true);
  const asking = Atom.make<object>({});
  const listed = Atom.make(true).pipe(Atom.keepAlive);
  const doing = { status: "doing", threadId: threadRef.threadId } as const;
  const held =
    Atom.make<Pick<Todo, "status" | "threadId" | "threadTitle" | "otherThreadIds" | "byThread">>(
      doing,
    );
  const secondModel = ThreadId.make("second model");
  const secondRuns = Atom.make(true).pipe(Atom.keepAlive);
  const secondShell = Atom.make((get) => ({
    title: "Fix the build, again",
    modelSelection: { instanceId: "codex", model: "gpt-5.5" },
    runtime: null,
    source: get(secondRuns) ? { activityRunStatus: "running" } : { status: "completed" },
  }));
  using shells = vi.spyOn(environmentThreadShells, "quietThreadShellAtom");
  const firstShell = Atom.make((get) =>
    get(listed)
      ? {
          title: "Fix the build",
          modelSelection: { instanceId: "codex", model: "gpt-5.5" },
          runtime: null,
          ...get(asking),
          source: get(running) ? { activityRunStatus: "running" } : { status: "completed" },
        }
      : null,
  );
  shells.mockImplementation(
    ({ threadId }) => (threadId === secondModel ? secondShell : firstShell) as never,
  );
  const threadList = Atom.make("live");
  using _list = vi.spyOn(environmentShell, "statusAtom").mockReturnValue(threadList as never);
  using _live = vi.spyOn(serverEnvironment, "todosLive").mockReturnValue(
    Atom.make((get) =>
      AsyncResult.success({
        todos: [
          {
            id: TodoId.make("todo:1"),
            projectId,
            text: "Fix the sidebar",
            ...get(held),
            createdAt: "2026-12-31T00:00:00.000Z",
          },
        ],
        openCount: 1,
        completedCount: 0,
      }),
    ) as never,
  );
  using _canEdit = vi
    .spyOn(serverEnvironment.addTodo, "permissionAtom")
    .mockReturnValue(Atom.make(true) as never);
  const models = [{ slug: "gpt-5.5", name: "GPT-5.5" }];
  state.providersAtom = Atom.make([
    { instanceId: "codex", driver: "codex", displayName: "Codex", models },
  ]);
  onTestFinished(() => void (state.providersAtom = null));
  const listIn = (threadId: ThreadId) => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadDetailsTodos
        environmentId={threadRef.environmentId}
        projectId={projectId}
        threadId={threadId}
        composerTarget={threadRef}
        onComposerFocusRequest={() => {}}
        answeringQuestion={false}
        compact={false}
      />
    </RegistryContext.Provider>
  );
  await using screen = await render(listIn(threadRef.threadId));
  await expect.element(page.getByText("In this thread")).toBeVisible();
  // Not read out as unchecked, like one nobody has started.
  await expect
    .element(page.getByRole("checkbox", { name: "Fix the sidebar" }))
    .toBePartiallyChecked();
  await expect.element(page.getByText(/idle/i)).not.toBeInTheDocument();
  const mark = () =>
    getComputedStyle(page.getByRole("checkbox", { name: "Fix the sidebar" }).element()).color;
  const working = mark();
  // It waits for the user, as the sidebar says of it too.
  const loggingIn = { pendingBackgroundTasks: [{ needsUserAction: true }] };
  for (const [request, words] of [
    [{ hasPendingApprovals: true }, "· Approval"],
    [{ hasPendingUserInput: true }, "· Input"],
    [{ hasPendingUserInput: true, ...loggingIn }, "· Needs you"],
  ] as const) {
    appAtomRegistry.set(asking, request);
    await expect.element(page.getByText(words)).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: /^Doing · 1 waiting on you/ }))
      .toBeVisible();
  }
  appAtomRegistry.set(asking, {});
  // The turn ended or was stopped without completing the task: it is still this thread's.
  appAtomRegistry.set(running, false);
  await expect.element(page.getByText("· Idle")).toBeVisible();
  expect(mark()).not.toBe(working);
  // The section says how many have stopped, also while it is closed.
  await expect.element(page.getByRole("button", { name: "Doing · 1 idle 1" })).toBeVisible();
  // One that needs another try is not one that just stopped.
  for (const [lastErrorClass, word] of [
    [null, "Failed"],
    ["usage_limit", "Limited"],
  ] as const) {
    appAtomRegistry.set(asking, { runtime: { status: "failed", lastErrorClass } });
    await expect.element(page.getByText(`· ${word}`)).toBeVisible();
    const heading = `Doing · 1 ${word.toLowerCase()} 1`;
    await expect.element(page.getByRole("button", { name: heading })).toBeVisible();
    expect(mark()).not.toBe(working);
  }
  appAtomRegistry.set(asking, {});
  // Another of the models it was sent to is at work with it still: each has its own link and state.
  appAtomRegistry.set(held, { ...doing, otherThreadIds: [secondModel] });
  const second = (note = "") =>
    page.getByRole("link", { name: `Codex · GPT-5.5, Fix the build, again${note}`, exact: true });
  await expect.element(second()).toBeVisible();
  // They share their title, so this one is shown by its model.
  await expect.element(page.getByText("GPT-5.5", { exact: true })).toBeVisible();
  await expect.element(page.getByText("In this thread· Idle")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Doing 1" })).toBeVisible();
  expect(mark()).toBe(working);
  // Until that one has stopped as well.
  appAtomRegistry.set(secondRuns, false);
  await expect.element(second(" · Idle")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Doing · 1 idle 1" })).toBeVisible();
  appAtomRegistry.set(held, doing);
  // From another thread the link names the model: threads of one send share their title.
  await screen.rerender(listIn(ThreadId.make("other")));
  await expect
    .element(page.getByRole("link", { name: "Codex · GPT-5.5, Fix the build · Idle" }))
    .toBeInTheDocument();

  // One that settled long ago is not in the list of threads, which says so only once it is live.
  appAtomRegistry.set(listed, false);
  const keeps = () => threadKeepsTodos(threadRef.environmentId)(threadRef.threadId);
  // Its row still opens it, by the title its server sends with the task.
  const link = (name: string) => page.getByRole("link", { name });
  const old = { threadTitle: "Fix the old build" };
  appAtomRegistry.set(held, { ...doing, ...old });
  await expect.element(link("Fix the old build · Idle")).toBeVisible();
  // One that gave the task back is where it was worked on.
  appAtomRegistry.set(held, { ...doing, ...old, status: "todo" });
  await expect.element(link("Worked on in Fix the old build")).toBeVisible();
  // One that finished the task is named too, and one that was deleted is not with the task.
  appAtomRegistry.set(held, { ...doing, ...old, status: "done", byThread: true });
  await expect.element(page.getByRole("button", { name: /^Complete/ })).toBeVisible();
  // An earlier test may have left it open.
  const closed = page.getByRole("button", { name: /^Complete/, expanded: false });
  if (closed.query() !== null) await closed.click();
  await expect
    .element(page.getByRole("link", { name: old.threadTitle, exact: true }))
    .toBeVisible();
  // The user ticked it: that thread only worked on it.
  appAtomRegistry.set(held, { ...doing, ...old, status: "done" });
  await expect.element(link("Worked on in Fix the old build")).toBeVisible();
  appAtomRegistry.set(held, { status: "done" });
  await expect.element(page.getByRole("link")).not.toBeInTheDocument();
  await expect.element(page.getByText("Fix the sidebar")).toBeVisible();
  appAtomRegistry.set(held, doing);
  expect(keeps()).toBe(false);
  appAtomRegistry.set(threadList, "synchronizing");
  await expect.element(page.getByText(/idle/i)).not.toBeInTheDocument();
  expect(keeps()).toBe(true);
  appAtomRegistry.set(threadList, "live");
  appAtomRegistry.set(listed, true);

  // While it works it keeps the task from that other thread's message, and gives it up after.
  using toast = vi.spyOn(toastManager, "add");
  const drafts = useComposerDraftStore.getState();
  onTestFinished(() => drafts.setEnvironmentContexts(threadRef, []));
  const choose = async (action: string) => {
    await page.getByRole("button", { name: "Task actions Fix the sidebar" }).click();
    await page.getByRole("menuitem", { name: action }).click();
  };
  appAtomRegistry.set(running, true);
  await choose("Add to message");
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Unable to add to chat" }));
  expect(drafts.getComposerDraft(threadRef)?.environmentContexts ?? []).toEqual([]);
  appAtomRegistry.set(running, false);
  await expect.element(page.getByText("· Idle")).toBeVisible();
  await choose("Add to message");
  expect(drafts.getComposerDraft(threadRef)?.environmentContexts).toMatchObject([
    { text: "Fix the sidebar" },
  ]);

  // A delete and a tick name the words they are meant for, and say so when the task has others.
  const asked: unknown[] = [];
  let reason: TodoError["reason"] = "reworded";
  state.answerCommand = (command, value) => {
    if (command !== serverEnvironment.deleteTodo && command !== serverEnvironment.updateTodo)
      return undefined;
    asked.push((value as { input: unknown }).input);
    const error = new TodoError({ message: "As the server words it.", reason });
    return Promise.resolve({ _tag: "Failure", cause: Cause.fail(error) });
  };
  onTestFinished(() => void (state.answerCommand = null));
  using _confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const id = "todo:1";
  const refused = async (input: object, why = /^This task was reworded in the meantime/) => {
    await expect.poll(() => asked.at(-1)).toEqual(input);
    await expect.poll(() => toast.mock.calls.at(-1)?.[0].description).toMatch(why);
    toast.mockClear();
  };
  await choose("Delete");
  await refused({ id, text: "Fix the sidebar" });
  await choose("Move to To do");
  await refused({ id, replaces: "Fix the sidebar", status: "todo" });
  await page.getByRole("checkbox", { name: "Fix the sidebar" }).click();
  await refused({ id, replaces: "Fix the sidebar", status: "done" });
  // The other refusals are worded here as well, so they are translated.
  const back = { id, replaces: "Fix the sidebar", status: "todo" };
  for (const [refusal, words] of [
    ["full", /^This project already has 200 open tasks/],
    ["missing", /^This task no longer exists/],
    ["no-project", /^This project no longer exists/],
  ] as const) {
    reason = refusal;
    await choose("Move to To do");
    await refused(back, words);
  }
});

it("keeps each task's edit apart from the others, and the keyboard in the list", async () => {
  // The sections as a new user has them: Complete is closed, so finished tasks are not sent.
  localStorage.removeItem("t3code:project-todos-open");
  const projectId = ProjectId.make("project");
  const sidebarDone = Atom.make(false);
  const notes = Atom.make("Write the notes");
  const offline = Atom.make(false);
  const canEdit = Atom.make(true);
  const asked: unknown[] = [];
  using _live = vi.spyOn(serverEnvironment, "todosLive").mockImplementation(({ input }) => {
    asked.push(input);
    return Atom.make((get) =>
      get(offline)
        ? AsyncResult.fail("offline")
        : AsyncResult.success({
            todos: [
              ...(get(sidebarDone) ? [] : ["Fix the sidebar"]),
              get(notes),
              "Tidy the tests",
            ].map((text, index) => ({
              id: TodoId.make(text.startsWith("Write") ? "todo:notes" : `todo:${index}`),
              projectId,
              text,
              status: "todo" as const,
              createdAt: "2026-12-31T00:00:00.000Z",
            })),
            openCount: get(sidebarDone) ? 2 : 3,
            completedCount: get(sidebarDone) ? 1 : 0,
          }),
    ) as never;
  });
  using _canEdit = vi
    .spyOn(serverEnvironment.addTodo, "permissionAtom")
    .mockReturnValue(canEdit as never);
  const saves: Array<(failure?: object) => void> = [];
  const saved: unknown[] = [];
  state.answerCommand = (command, value) => {
    if (command !== serverEnvironment.updateTodo && command !== serverEnvironment.addTodo) {
      return undefined;
    }
    saved.push((value as { input: unknown }).input);
    return new Promise((resolve) => saves.push((answer = { _tag: "Success" }) => resolve(answer)));
  };
  const card = (
    <RegistryContext.Provider value={appAtomRegistry}>
      <ThreadDetailsTodos
        environmentId={threadRef.environmentId}
        projectId={projectId}
        threadId={threadRef.threadId}
        composerTarget={threadRef}
        onComposerFocusRequest={() => {}}
        answeringQuestion={false}
        compact={false}
      />
    </RegistryContext.Provider>
  );
  let screen = await render(card);
  await using _cleanup = { [Symbol.asyncDispose]: () => screen.unmount() };
  // The composer's part, which is there whether or not the card is.
  function ComposerChips() {
    useDraftTodoRefresh(threadRef.environmentId, projectId, threadRef);
    return null;
  }
  await using _composer = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ComposerChips />
    </RegistryContext.Provider>,
  );
  const editing = page.getByRole("textbox", { name: "Edit task" });
  const openEdit = async (task: string) => {
    await page.getByRole("button", { name: `Task actions ${task}` }).click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
  };

  // A save that is slow to land closes its own edit, not one opened while it was on its way.
  await openEdit("Fix the sidebar");
  await editing.fill("Fix the sidebar today");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => saves.length).toBe(1);
  await openEdit("Write the notes");
  await expect.element(editing.last()).toHaveValue("Write the notes");
  saves[0]!();
  await expect.element(page.getByRole("checkbox", { name: "Fix the sidebar" })).toBeVisible();
  await expect.element(editing).toHaveValue("Write the notes");
  // Nor does it take the keyboard from that edit.
  await expect.element(editing).toHaveFocus();

  // The agent rewords the task under an untouched edit: Enter keeps the agent's words, and the
  // task's chip in the message being written takes them too.
  const drafts = useComposerDraftStore.getState();
  drafts.addEnvironmentContexts(threadRef, [
    todoContextRecord({ id: TodoId.make("todo:notes"), projectId, text: "Write the notes" }),
  ]);
  appAtomRegistry.set(notes, "Write the release notes");
  await expect
    .poll(() => drafts.getComposerDraft(threadRef)?.environmentContexts)
    .toMatchObject([{ text: "Write the release notes" }]);
  // So does a chip that arrives later with the old words: restored from a stash, or pasted.
  drafts.setEnvironmentContexts(threadRef, [
    todoContextRecord({ id: TodoId.make("todo:notes"), projectId, text: "Write the notes" }),
  ]);
  await expect
    .poll(() => drafts.getComposerDraft(threadRef)?.environmentContexts)
    .toMatchObject([{ text: "Write the release notes" }]);
  drafts.setEnvironmentContexts(threadRef, []);
  // A task's words may hold blank lines, two in a row too. The composer asks for its tasks by
  // their ids, and never reads an id back out of the words.
  const paragraphs = todoContextRecord({
    id: TodoId.make("todo:paragraphs"),
    projectId,
    text: "Fix the export.\n\n\nThen check it.\n\nTwice.",
  });
  drafts.addEnvironmentContexts(threadRef, [paragraphs]);
  await expect.poll(() => asked).toContainEqual(sentTodosInput(projectId, [paragraphs]));
  drafts.setEnvironmentContexts(threadRef, []);
  await editing.click();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("checkbox", { name: "Write the release notes" }))
    .toBeVisible();
  expect(saves).toHaveLength(1);

  // The agent completes a task while it is being reworded. Complete is closed, so the row is
  // on screen only for its edit, and counted once, where it is now. Nobody did the new words,
  // so the save asks the server to open the task again if it was completed. When the edit ends,
  // the keyboard stays in the list.
  await openEdit("Fix the sidebar");
  appAtomRegistry.set(sidebarDone, true);
  await expect.element(page.getByRole("button", { name: /^To do\s*2/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /^Complete\s*1/ })).toBeVisible();
  await editing.fill("Fix the sidebar and the header");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => saves.length).toBe(2);
  expect(saved.at(-1)).toEqual({
    id: "todo:0",
    text: "Fix the sidebar and the header",
    replaces: "Fix the sidebar",
    reopen: true,
  });
  saves[1]!();
  await expect.element(editing).not.toBeInTheDocument();
  expect(document.activeElement?.getAttribute("role")).toBe("checkbox");

  // A save that is on its way when the card closes and comes back holds the edit in the card
  // that is on screen now, and ends there. A new task leaves its field at once, so the next one
  // can be typed; its words come back before those if it could not be saved.
  await openEdit("Tidy the tests");
  await editing.fill("Tidy the tests today");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => saves.length).toBe(3);
  const adding = page.getByRole("textbox", { name: "Add a project task" });
  await adding.fill("Check the logs");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => saves.length).toBe(4);
  await screen.unmount();
  // With the card closed, a task reworded elsewhere still reaches its chip in the message.
  drafts.setEnvironmentContexts(threadRef, [
    todoContextRecord({ id: TodoId.make("todo:notes"), projectId, text: "Write the notes" }),
  ]);
  appAtomRegistry.set(notes, "Write the notes for the release");
  await expect
    .poll(() => drafts.getComposerDraft(threadRef)?.environmentContexts)
    .toMatchObject([{ text: "Write the notes for the release" }]);
  drafts.setEnvironmentContexts(threadRef, []);
  screen = await render(card);
  await expect.element(editing).toHaveValue("Tidy the tests today");
  await expect.element(editing).toHaveAttribute("readonly");
  await expect.element(adding).toHaveValue("");
  await adding.fill("Check the clock");
  saves[2]!();
  await expect.element(editing).not.toBeInTheDocument();
  const offlineError = new TodoError({ message: "No connection." });
  saves[3]!({ _tag: "Failure", cause: Cause.fail(offlineError) });
  await expect.element(adding).toHaveValue("Check the logs\nCheck the clock");
  await userEvent.keyboard("{Control>}a{/Control}Check the disk{Enter}");
  await expect.poll(() => saves.length).toBe(5);
  saves[4]!();
  await expect.element(adding).toHaveValue("");

  // An agent completes the task whose row has the keyboard: the next row takes it.
  appAtomRegistry.set(sidebarDone, false);
  const sidebar = page.getByRole("checkbox", { name: "Fix the sidebar" });
  await expect.element(sidebar).toBeVisible();
  (sidebar.element() as HTMLElement).focus();
  appAtomRegistry.set(sidebarDone, true);
  await expect
    .element(page.getByRole("checkbox", { name: "Write the notes for the release" }))
    .toHaveFocus();
  // For someone who can only read the list, its menu does.
  appAtomRegistry.set(canEdit, false);
  appAtomRegistry.set(sidebarDone, false);
  const actions = page.getByRole("button", { name: "Task actions Fix the sidebar" });
  await expect.element(actions).toBeInTheDocument();
  (actions.element() as HTMLElement).focus();
  appAtomRegistry.set(sidebarDone, true);
  await expect
    .element(page.getByRole("button", { name: "Task actions Write the notes for the release" }))
    .toHaveFocus();
  appAtomRegistry.set(canEdit, true);

  // The list stops loading: it says so, and the tasks already here stay on screen.
  appAtomRegistry.set(offline, true);
  await expect.element(page.getByText(/^Could not load project tasks/)).toBeVisible();
  await expect.element(page.getByRole("checkbox", { name: "Tidy the tests" })).toBeVisible();
  appAtomRegistry.set(offline, false);
  await expect.element(page.getByText(/^Could not load project tasks/)).not.toBeInTheDocument();
  state.answerCommand = null;

  // A thread in a window of its own keeps the keyboard there too.
  await screen.unmount();
  appAtomRegistry.set(sidebarDone, false);
  const popout = document.createElement("iframe");
  document.body.append(popout);
  onTestFinished(() => popout.remove());
  const { body } = popout.contentDocument!;
  screen = await render(card, { container: body.appendChild(document.createElement("div")) });
  const marks = () => body.querySelectorAll<HTMLElement>('[role="checkbox"]');
  await expect.poll(() => marks().length).toBe(3);
  marks()[0]!.focus();
  appAtomRegistry.set(sidebarDone, true);
  await expect.poll(() => marks().length).toBe(2);
  await expect.poll(() => popout.contentDocument!.activeElement === marks()[0]).toBe(true);
});
