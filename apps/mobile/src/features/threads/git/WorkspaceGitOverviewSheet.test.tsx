import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  alert: vi.fn(),
  push: undefined as (() => void) | undefined,
  run: vi.fn(async () => ({ _tag: "Failure" })),
}));

vi.mock("react-native", () => ({ Alert: { alert: state.alert }, View: "div" }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../../../components/ui/AppText", () => ({ AppText: "span" }));
vi.mock("../../../components/ui/Button", () => ({
  Button: (props: { label: string; onPress: () => void }) => {
    if (props.label === "Push") state.push = props.onPress;
    return null;
  },
}));
vi.mock("../../../components/ui/AppBar", () => ({}));
vi.mock("../../../components/ui/SheetPane", () => ({}));
vi.mock("../../../components/ui/ScreenContent", () => ({}));
vi.mock("../../../components/ui/ListRow", () => ({}));
vi.mock("../../../components/ui/ListSection", () => ({}));
vi.mock("../../../native/NativeScrollViewMarker", () => ({}));
vi.mock("../../../native/useOpenPullRequest", () => ({}));
vi.mock("../../../lib/openExternalUrl", () => ({}));
vi.mock("../../../lib/uuid", () => ({ uuidv4: () => "action" }));
vi.mock("../../../state/atom-registry", () => ({ appAtomRegistry: { get: () => true } }));
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));
vi.mock("../../../state/use-vcs-action-state", () => ({
  useVcsActionState: () => ({ isRunning: false }),
}));
vi.mock("../../../state/vcs", () => ({
  vcsActionManager: { runStackedAction: () => state.run },
  vcsEnvironment: {},
  workspaceVcs: {
    runAction: { permissionAtom: () => null },
    switchBranch: { permissionAtom: () => null },
  },
}));
vi.mock("../../../state/filesystem", () => ({}));
vi.mock("../../../state/query", () => ({}));
vi.mock("../../../state/use-remote-environment-registry", () => ({}));
vi.mock("../../layout/workspace-inspector-sheet", () => ({}));
vi.mock("../use-thread-workspace", () => ({}));
vi.mock("../LinkedPullRequestList", () => ({}));
vi.mock("../useLinkedPullRequestActions", () => ({}));
vi.mock("./ThreadRepositoryRows", () => ({}));

import { RepositoryControls } from "./WorkspaceGitOverviewSheet";

it("keeps the branch shown when confirming a repository push", () => {
  const render = (refName: string) =>
    renderToStaticMarkup(
      <RepositoryControls
        target={{ environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("thread") }}
        checkout={{
          repositoryRoot: "/repos/main",
          root: "/repos/main",
          cwd: "/repos/main",
          label: "main",
          expectedBranch: null,
        }}
        status={{
          refName,
          isRepo: true,
          isDefaultRef: true,
          hasPrimaryRemote: true,
          hasWorkingTreeChanges: false,
          hasUpstream: true,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          aheadCount: 1,
          behindCount: 0,
          pr: null,
        }}
        drifted={false}
        batchBusy={false}
        primary={false}
      />,
    );
  render("main");
  state.push?.();
  expect(state.alert).toHaveBeenCalledWith(
    "Default branch",
    "Run push on main?",
    expect.any(Array),
  );
  expect(state.run).not.toHaveBeenCalled();

  render("other");
  state.alert.mock.lastCall?.[2][1].onPress();
  expect(state.run).toHaveBeenCalledWith(
    expect.objectContaining({ action: "push", expectedBranch: "main" }),
  );
});
