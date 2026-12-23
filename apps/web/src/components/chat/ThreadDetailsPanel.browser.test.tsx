import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { WorkspaceThread } from "@t3tools/shared/workspaceFolders";
import {
  AuthSourceControlWriteScope,
  AuthOrchestrationOperateScope,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type AuthSessionState,
  type ScopedThreadRef,
  ThreadIssueLink,
  type ThreadPullRequestLink,
  type VcsRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";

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
  hasServerThread: true,
  statusAtom: null as unknown,
  refsAtom: null as unknown,
  runWorkspaceAction: vi.fn(),
  switchWorktreeSetBranch: vi.fn(),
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
            trackedFolders: state.workspaceFile ? [{ path: "/work/tracked", name: "Tracked" }] : [],
            scripts: [],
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
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => state.configAtom) as never,
    },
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
      status: (() => state.statusAtom ?? notARepo) as never,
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
  };
});

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";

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
  workingTree?: { insertions: number; deletions: number };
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
            files: [],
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
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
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

it("names the Changes row's line counts in words for screen readers", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: {
      currentBranch: "feature",
      refs: [{ name: "feature", current: true, isDefault: false, worktreePath: "/work/repo" }],
    },
    workingTree: { insertions: 84, deletions: 2 },
  });

  await using _screen = await render(<Panel fixture={fixture} isGitRepo />);

  const changes = page.getByRole("button", { name: /^Changes/ });
  await expect.element(changes).toHaveAccessibleName(/84 additions, 2 deletions/);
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
