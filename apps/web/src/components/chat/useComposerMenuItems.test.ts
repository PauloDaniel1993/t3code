import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { matchComposerProjectItems } from "@t3tools/client-runtime/composerThreadItems";
import { expect, it } from "vite-plus/test";

import { workspaceFileContext } from "../files/workspaceFiles";
import { composerPathSuggestionMention } from "./useComposerMenuItems";

it("inserts a project outside the current workspace folders", () => {
  const environmentId = EnvironmentId.make("local");
  const folders = [
    { path: "/repos/main", name: "main", label: "main" },
    { path: "/repos/secondary", name: "secondary", label: "secondary" },
  ];
  const workspace = workspaceFileContext(
    { id: ProjectId.make("current"), workspaceRoot: "/repos/main", folders },
    { worktreePath: null, workspaceFolders: folders },
    ThreadId.make("thread"),
    true,
  );
  expect(workspace?.folders).toHaveLength(2);
  const [project] = matchComposerProjectItems({
    projects: [
      {
        environmentId,
        id: ProjectId.make("other"),
        title: "other",
        workspaceRoot: "/repos/other",
        archivedAt: null,
      },
    ],
    environmentId,
    query: "other",
  });
  if (!project) throw new Error("Expected other in the project suggestions");
  const searchTarget = { environmentId, cwd: "/repos/main", query: "other" };
  expect(
    composerPathSuggestionMention(
      { ...project, pathKind: "directory", searchTarget },
      workspace,
      "/repos/main",
    ),
  ).toBe("[other](/repos/other)");
});
