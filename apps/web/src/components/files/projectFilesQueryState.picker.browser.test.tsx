import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectSearchEntriesResult } from "@t3tools/contracts/project";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const searches = vi.hoisted(() => ({
  atoms: new Map<string, unknown>(),
  requested: [] as string[],
  scoped: false,
}));

const primaryEnvironmentId = EnvironmentId.make("primary");
const activeThreadRef = {
  environmentId: primaryEnvironmentId,
  threadId: ThreadId.make("thread-1"),
} as const;

vi.mock(import("../../hooks/useActiveProjectTarget"), () => ({
  useActiveProjectTarget: () => ({
    environmentId: primaryEnvironmentId,
    cwd: "/repo",
    projectName: "demo-app",
    threadRef: activeThreadRef,
    workspace: searches.scoped ? workspace : undefined,
  }),
}));
vi.mock(import("../../state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("../../state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      searchEntries: ((target: { input: { query: string } }) => {
        searches.requested.push(target.input.query);
        return searches.atoms.get(target.input.query);
      }) as unknown as typeof actual.projectEnvironment.searchEntries,
    },
  };
});

import { render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";

import { ProjectFilePicker } from "./ProjectFilePicker";

import { workspaceFileContext } from "./workspaceFiles";

const workspace = workspaceFileContext(
  {
    id: ProjectId.make("project"),
    workspaceRoot: "/repo",
    workspaceFile: "/project.code-workspace",
  },
  {
    worktreePath: null,
    workspaceFolders: [
      { path: "/repo", name: "Repo", label: "repo" },
      { path: "/api", name: "API", label: "api" },
    ],
  },
  activeThreadRef.threadId,
  true,
);

function searchAtom(query: string) {
  const atom = Atom.make<AsyncResult.AsyncResult<ProjectSearchEntriesResult, Error>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  searches.atoms.set(query, atom);
  return atom;
}

function fileResults(
  ...paths: ReadonlyArray<string>
): AsyncResult.Success<ProjectSearchEntriesResult> {
  return AsyncResult.success({
    entries: paths.map((path) => ({
      path: searches.scoped ? `api/${path}` : path,
      kind: "file" as const,
    })),
    truncated: false,
    ...(searches.scoped
      ? {
          folders: [
            { folderPath: "/repo", label: "repo", status: "ok" },
            { folderPath: "/api", label: "api", status: "ok" },
          ],
        }
      : {}),
  });
}

function resetSearches() {
  searches.atoms.clear();
  searches.requested.length = 0;
  searches.scoped = false;
  return AtomRegistry.make();
}

describe("useProjectFilePickerQuery", () => {
  it.each([false, true])(
    "ignores stale Enter and clicks while a narrower search loads (scoped: %s)",
    async (scoped) => {
      const registry = resetSearches();
      searches.scoped = scoped;
      const initial = searchAtom("");
      const narrowedMulti = searchAtom("d");
      const narrowedSingle = searchAtom("de");
      const setOpen = vi.fn();

      // Isolated picker test; no router navigation is exercised.
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <ProjectFilePicker setOpen={setOpen} />
        </RegistryContext.Provider>,
        { router: false },
      );
      using openFile = vi
        .spyOn(useRightPanelStore.getState(), "openFile")
        .mockImplementation(() => {});

      await vi.waitFor(() => expect(searches.requested).toContain(""));
      registry.set(initial, fileResults("src/alpha.ts", "src/beta.ts", "src/gamma.ts"));
      await expect.element(screen.getByRole("option", { name: /beta\.ts/ })).toBeVisible();

      const search = screen.getByPlaceholder("Search files…");
      await userEvent.type(search, "d");
      await userEvent.keyboard("{ArrowDown}");
      await vi.waitFor(() => expect(searches.requested).toContain("d"));

      registry.set(narrowedMulti, fileResults("src/alpha.ts", "src/delta.ts"));
      await expect
        .element(screen.getByRole("option", { name: /delta\.ts/ }))
        .toHaveAttribute("data-active", "true");

      await userEvent.type(search, "e");
      await vi.waitFor(() => expect(searches.requested).toContain("de"));

      await userEvent.keyboard("{Enter}");
      await screen.getByRole("option", { name: /alpha\.ts/ }).click();
      expect(openFile).not.toHaveBeenCalled();
      expect(setOpen).not.toHaveBeenCalled();

      await userEvent.keyboard("{ArrowDown}");

      registry.set(narrowedSingle, fileResults("src/delta.ts"));
      await expect
        .element(screen.getByRole("option", { name: /delta\.ts/ }))
        .toHaveAttribute("data-active", "true");

      await userEvent.keyboard("{Enter}");
      const ownerArgs = scoped ? [undefined, undefined, "/api"] : [];
      expect(openFile).toHaveBeenCalledExactlyOnceWith(
        activeThreadRef,
        scoped ? "api/src/delta.ts" : "src/delta.ts",
        ...ownerArgs,
      );
      expect(setOpen).toHaveBeenCalledWith(false);
    },
  );
});
