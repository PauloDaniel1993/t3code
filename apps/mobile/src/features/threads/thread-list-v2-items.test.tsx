import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ View: "div", Text: "span", Platform: { OS: "ios" } }));
vi.mock("@react-navigation/native", () => ({}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../components/ui/RowPressable", () => ({}));
vi.mock("../../components/ui/Menu", () => ({}));
vi.mock("../../components/ui/useControlTheme", () => ({}));
vi.mock("./ThreadGroupEditSheet", () => ({}));
vi.mock("./threadGroupActions", () => ({}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({}));
vi.mock("../../components/ProjectFavicon", () => ({}));
vi.mock("../../components/ProviderIcon", () => ({}));
vi.mock("../../lib/copyTextWithHaptic", () => ({}));
vi.mock("../../lib/copyThreadReference", () => ({}));
vi.mock("../../lib/useUniwindTheme", () => ({}));
vi.mock("../../state/atom-registry", () => ({}));
vi.mock("../../state/entities", () => ({}));
vi.mock("../../state/thread-order", () => ({}));
vi.mock("../../state/threads", () => ({}));
vi.mock("../../state/queries", () => ({}));
vi.mock("../../state/use-atom-command", () => ({}));
vi.mock("../../state/use-thread-pr", () => ({}));
vi.mock("../home/thread-swipe-actions", () => ({}));
vi.mock("../home/swipe-row-activation", () => ({}));
vi.mock("../settings/appearance/useScaledTextRole", () => ({}));
vi.mock("./CustomSnoozeSheet", () => ({}));
vi.mock("./FlowRunStatusChip", () => ({}));
vi.mock("./ThreadHostPressureIcon", () => ({}));
vi.mock("./WorkspaceFoldersChip", () => ({}));
vi.mock("./turnThreadIntoProject", () => ({}));
vi.mock("./use-new-task-project-defaults", () => ({}));
vi.mock("./useThreadWorkspace", () => ({}));

import { ThreadRowLines, type ThreadRowItemContent } from "./thread-list-items";

it.each([null, "branch:compact", "branch:wide"])(
  "shows workspace branch drift independently of branch placement (%s)",
  (branch) => {
    const layout = resolveSidebarRowLayout(
      branch === null ? {} : { bottom: [branch] },
      MOBILE_DEFAULT_STORED_LAYOUT,
    );
    const content: ThreadRowItemContent = {
      environmentId: EnvironmentId.make("local"),
      title: "Work on task",
      titleClassName: "",
      branch: "feature-branch",
      branchHint: <span>· 1/3 drifted</span>,
      project: null,
      projectDisplayName: null,
      issues: undefined,
      pr: null,
      environmentLabel: null,
      agents: null,
      subagents: 0,
      timeLabel: "",
      metrics: {
        titleLineHeight: 20,
        metadataLineHeight: 16,
        projectIconSize: 16,
        machineIconSize: 12,
        onTitleTextLayout: undefined,
      },
      tone: { text: "", icon: "", mutedIcon: "", time: "", providerSurfaceColor: undefined },
    };
    const row = renderToStaticMarkup(<ThreadRowLines content={content} layout={layout} />);
    expect(row).toContain("· 1/3 drifted");
    expect(row.includes("feature-branch")).toBe(branch === "branch:wide");
  },
);
