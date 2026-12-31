import { expect, it } from "vite-plus/test";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";

import {
  scheduledTaskWorkspaceStrategy,
  scheduledTaskBaseBranches,
  scheduledTaskWorktreeBaseRef,
} from "./scheduledTaskWorktree.ts";

const ref = (name: string, isDefault = false) => ({ name, isDefault });
const branch = (name: string, isRemote = false) => ({ name, isRemote });

it("keeps a picked base and otherwise uses the project's default branch", () => {
  expect(scheduledTaskWorktreeBaseRef(" release ", [ref("master", true)])).toBe("release");
  expect(scheduledTaskWorktreeBaseRef("feat\u00a0", [ref("main", true)])).toBe("feat\u00a0");
  expect(scheduledTaskWorktreeBaseRef("\u00a0", [ref("main", true)])).toBe("\u00a0");
  expect(scheduledTaskWorktreeBaseRef("", [ref("feature"), ref("master", true)])).toBe("master");
  expect(scheduledTaskWorktreeBaseRef(" ", [ref("origin/develop", true)])).toBe("origin/develop");
});

it("falls back to main, then master, when no ref is marked default", () => {
  expect(scheduledTaskWorktreeBaseRef("", [ref("feature"), ref("master")])).toBe("master");
  expect(scheduledTaskWorktreeBaseRef("", [ref("origin/master")])).toBe("origin/master");
  expect(scheduledTaskWorktreeBaseRef("", [ref("master"), ref("main")])).toBe("main");
  expect(scheduledTaskWorktreeBaseRef("", [])).toBe("main");
});

it("keeps a saved branch and repository selection until the workspace changes", () => {
  const projectId = ProjectId.make("project");
  const saved = {
    projectId,
    workspaceStrategy: {
      type: "worktree",
      baseRef: "main",
      branch: "scheduled/refresh",
      repositories: [{ path: "/repos/main" }],
    },
  } satisfies Pick<ScheduledTask, "projectId" | "workspaceStrategy">;
  const draft = { type: "worktree", baseRef: "main", startFromOrigin: false } as const;
  expect(scheduledTaskWorkspaceStrategy(saved, saved, projectId, draft, "main")).toBe(
    saved.workspaceStrategy,
  );
  expect(
    scheduledTaskWorkspaceStrategy(saved, saved, projectId, { ...draft, baseRef: "" }, "main"),
  ).toEqual(draft);
  expect(
    scheduledTaskWorkspaceStrategy(saved, saved, ProjectId.make("other"), draft, "main"),
  ).toEqual(draft);
  expect(
    scheduledTaskWorkspaceStrategy(
      saved,
      saved,
      projectId,
      { ...draft, startFromOrigin: true },
      "main",
    ),
  ).toEqual({ ...draft, startFromOrigin: true });

  const live = {
    ...saved,
    workspaceStrategy: {
      ...saved.workspaceStrategy,
      baseRef: "release",
      branch: "scheduled/release",
      repositories: [{ path: "/repos/main" }, { path: "/repos/docs" }],
    },
  };
  expect(scheduledTaskWorkspaceStrategy(saved, live, projectId, draft, "main")).toBe(
    live.workspaceStrategy,
  );
  const moved = { ...live, projectId: ProjectId.make("other") };
  expect(scheduledTaskWorkspaceStrategy(saved, moved, projectId, draft, "main")).toBe(
    saved.workspaceStrategy,
  );
  const edited = { ...draft, baseRef: "release" };
  expect(scheduledTaskWorkspaceStrategy(saved, live, projectId, edited, "release")).toEqual(edited);
});

it("matches local base branches when the search has spaces", () => {
  const refs = [
    branch("feature-login"),
    branch("origin/feature-login", true),
    branch("feat\u00a0branch"),
    branch("main"),
  ];
  const names = (query: string) => scheduledTaskBaseBranches(refs, query).map((ref) => ref.name);

  expect(names(" feature login ")).toEqual(["feature-login"]);
  expect(names("feat\u00a0")).toEqual(["feat\u00a0branch"]);
  expect(names("  ")).toEqual(["feature-login", "feat\u00a0branch", "main"]);
});
