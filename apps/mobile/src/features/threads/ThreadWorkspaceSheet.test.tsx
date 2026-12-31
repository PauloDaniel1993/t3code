import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { missingWorkspaceMessage } from "@t3tools/contracts/orchestrationV2";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";

const mocks = vi.hoisted(() => ({
  useProject: vi.fn(),
  workspaceRecovery: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("@react-navigation/native", () => ({
  StackActions: {},
  useNavigation: () => ({}),
}));
vi.mock("react-native", () => ({ View: "div" }));
vi.mock("react-native-safe-area-context", () => ({}));
vi.mock("../../components/ProjectFavicon", () => ({}));
vi.mock("../../components/ui/AppBar", () => ({}));
vi.mock("../../components/ui/AppSymbol", () => ({}));
vi.mock("../../components/ui/AppText", () => ({ AppText: "span" }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label }: { label: string }) => <button>{label}</button>,
}));
vi.mock("../../components/ui/ScreenContent", () => ({}));
vi.mock("../../components/ui/SheetHeader", () => ({}));
vi.mock("../../state/entities", () => ({ useProject: mocks.useProject }));
vi.mock("../../state/filesystem", () => ({
  filesystemEnvironment: { workspaceRecovery: mocks.workspaceRecovery },
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: { moveThreadWorkspace: { permissionAtom: () => null } },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ error: null, isPending: false, refresh: () => {} }),
}));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: null }));
vi.mock("../../state/threads", () => ({ environmentThreadShells: {} }));
vi.mock("../../state/use-atom-command", () => ({}));
vi.mock("../home/projects-in-sidebar-order", () => ({}));

import { MissingWorkspaceCard } from "./ThreadWorkspaceSheet";
import { useMissingWorkspace } from "./useThreadWorkspace";

function Recovery({ thread }: { thread: EnvironmentThreadShell }) {
  const workspace = useMissingWorkspace(thread);
  return workspace === null ? null : <MissingWorkspaceCard thread={thread} workspace={workspace} />;
}

it.each([
  {
    workspaceFile: "/team.code-workspace",
    workspacePrimaryPath: "/frozen",
    missingPath: "/frozen",
    warning: true,
    canRepair: false,
  },
  {
    workspaceFile: "/team.code-workspace",
    workspacePrimaryPath: "/frozen",
    missingPath: "/project",
    warning: false,
    canRepair: false,
  },
  {
    workspaceFile: null,
    workspacePrimaryPath: undefined,
    missingPath: "/project",
    warning: true,
    canRepair: true,
  },
])("offers workspace recovery for $missingPath with workspace file $workspaceFile", (row) => {
  mocks.useProject.mockReset().mockReturnValue({
    workspaceFile: row.workspaceFile,
    workspaceRoot: "/project",
  });
  mocks.workspaceRecovery.mockReset();
  const fixture = makeThreadShellFixture();
  const thread = {
    ...fixture,
    ...(row.workspacePrimaryPath === undefined
      ? {}
      : { workspacePrimaryPath: row.workspacePrimaryPath }),
    runtime: {
      status: "failed",
      activeRunId: null,
      providerInstanceId: fixture.providerInstanceId,
      providerName: "Codex",
      lastError: missingWorkspaceMessage(row.missingPath),
      updatedAt: fixture.updatedAt,
    },
  } satisfies EnvironmentThreadShell;
  const markup = renderToStaticMarkup(<Recovery thread={thread} />);

  if (!row.warning) {
    expect(mocks.workspaceRecovery).not.toHaveBeenCalled();
    expect(markup).toBe("");
    return;
  }
  expect(mocks.workspaceRecovery).toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ path: row.missingPath }) }),
  );
  expect(markup).toContain("Workspace folder missing");
  expect(markup).toContain(row.missingPath);
  expect(markup).toContain("Continue without project");
  expect(markup).not.toContain("Choose folder");
  expect(markup.includes("Change project folder")).toBe(row.canRepair);
});
