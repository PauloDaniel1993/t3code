import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { describe, expect, it } from "vite-plus/test";

import {
  ApplicationProjectCreatedPayload,
  ApplicationProjectMetaUpdatedPayload,
} from "./applicationEvent.ts";
import { CommandId, ProjectId, ThreadId } from "./baseSchemas.ts";
import { VcsStatusInput } from "./git.ts";
import { OrchestrationProjectShell } from "./orchestrationProject.ts";
import {
  TaskFolderRepository,
  WorkspaceAddTaskFolderRepositoryInput,
  WorkspaceListFoldersResult,
} from "./workspaceFolders.ts";

import {
  ProjectScript,
  ProjectFaviconPath,
  ReceivedProjectIcon,
  StoredProjectIcon,
  ProjectReadFileError,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectCreatePayload,
  ProjectUpdatePayload,
  ProjectMutation,
  ProjectMutationError,
  ProjectTrackedFolders,
  ProjectSearchContentsError,
  ProjectSearchEntriesError,
  ProjectSearchEntriesInput,
  ProjectSearchContentsInput,
  ProjectListEntriesInput,
  ProjectWriteFileError,
  ProjectWriteFileInput,
  WorkspaceScopeError,
  ProjectWriteFileResult,
} from "./project.ts";

const decodeProjectScript = Schema.decodeUnknownSync(ProjectScript);
const encodeProjectScript = Schema.encodeSync(ProjectScript);
describe("Action folder scope", () => {
  const script = {
    id: "test",
    name: "Test",
    command: "vp test",
    icon: "test",
    runOnWorktreeCreate: false,
  };
  it("preserves old scripts and round-trips an original folder identity", () => {
    expect(decodeProjectScript(script)).not.toHaveProperty("folderPath");
    const scoped = decodeProjectScript({ ...script, folderPath: "C:\\repos\\ui" });
    expect(encodeProjectScript(scoped)).toHaveProperty("folderPath", "C:\\repos\\ui");
    expect(() => decodeProjectScript({ ...script, folderPath: " " })).toThrow();
  });
});

const decodeProjectCreatePayload = Schema.decodeUnknownSync(ProjectCreatePayload);
const decodeProjectUpdatePayload = Schema.decodeUnknownSync(ProjectUpdatePayload);
const decodeProjectMutation = Schema.decodeUnknownSync(ProjectMutation);
const decodeSearchEntriesInput = Schema.decodeUnknownSync(ProjectSearchEntriesInput);
const decodeSearchContentsInput = Schema.decodeUnknownSync(ProjectSearchContentsInput);
const decodeReadFileInput = Schema.decodeUnknownSync(ProjectReadFileInput);
const decodeWriteFileInput = Schema.decodeUnknownSync(ProjectWriteFileInput);
const decodeListEntriesInput = Schema.decodeUnknownSync(ProjectListEntriesInput);

describe("project search inputs", () => {
  it("allows an empty entries query for bounded frecency browsing", () => {
    const decoded = decodeSearchEntriesInput({
      cwd: "/workspace",
      query: "   ",
      limit: 10,
      kind: "file",
    });
    expect(decoded.query).toBe("");
  });

  it("preserves whitespace in content search queries", () => {
    const decoded = decodeSearchContentsInput({
      cwd: "/workspace",
      query: " foo ",
      limit: 10,
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
    });
    expect(decoded.query).toBe(" foo ");
  });
});

describe("scoped file inputs", () => {
  const scope = { projectId: "project-1", threadId: "thread-1", folderPath: "/srv/api" };

  it("preserves whitespace in a scoped directory path", () => {
    expect(decodeListEntriesInput({ scope, directoryPath: " src " })).toEqual({
      scope,
      directoryPath: " src ",
    });
  });

  it.each([
    ["cwd", { cwd: "/workspace" }],
    ["scope", { scope }],
  ] as const)(
    "preserves image filters and optional file reads for %s inputs",
    (_kind, location) => {
      expect(
        decodeSearchEntriesInput({ ...location, query: "", limit: 10, imageOnly: true }),
      ).toHaveProperty("imageOnly", true);
      const file =
        "scope" in location ? { path: "api/optional.txt" } : { relativePath: "optional.txt" };
      const input = { ...location, ...file };
      expect(decodeReadFileInput(input)).not.toHaveProperty("allowMissing");
      for (const allowMissing of [false, true]) {
        expect(decodeReadFileInput({ ...input, allowMissing })).toHaveProperty(
          "allowMissing",
          allowMissing,
        );
      }
    },
  );

  it("keep decoding today's cwd form, and decode the scoped form by its scope", () => {
    expect(decodeSearchEntriesInput({ cwd: "/workspace", query: "main", limit: 10 })).toEqual({
      cwd: "/workspace",
      query: "main",
      limit: 10,
    });
    expect(decodeSearchEntriesInput({ scope, query: "main", limit: 10 })).toEqual({
      scope,
      query: "main",
      limit: 10,
    });
    expect(
      decodeSearchContentsInput({
        scope: { projectId: "project-1" },
        query: " foo ",
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: false,
      }),
    ).toMatchObject({ scope: { projectId: "project-1" }, query: " foo " });
  });

  it("address files by canonical path in read, write and list", () => {
    expect(decodeReadFileInput({ scope, path: "api/src/main.ts" })).toEqual({
      scope,
      path: "api/src/main.ts",
    });
    expect(decodeWriteFileInput({ scope, path: "api/a.ts", contents: "" })).toEqual({
      scope,
      path: "api/a.ts",
      contents: "",
    });
    expect(decodeListEntriesInput({ scope, directoryPath: "" })).toEqual({
      scope,
      directoryPath: "",
    });
    expect(() => decodeReadFileInput({ scope: { threadId: "thread-1" }, path: "a" })).toThrow();
  });

  it("name the folder a scope error concerns", () => {
    const error = new WorkspaceScopeError({
      failure: "folder-unavailable",
      projectId: ProjectId.make("project-1"),
      folder: "/srv/api",
    });
    expect(error.message).toBe("Workspace folder '/srv/api' is unavailable.");
  });
});

describe("project RPC errors", () => {
  it("accepts deeply nested file paths longer than 512 characters", () => {
    const relativePath = ["a".repeat(200), "b".repeat(200), "c".repeat(110), "demo.txt"].join("/");
    expect(relativePath).toHaveLength(521);
    const cwd = "/workspace";
    expect(decodeReadFileInput({ cwd, relativePath })).toEqual({
      cwd,
      relativePath,
    });
    expect(decodeWriteFileInput({ cwd, relativePath, contents: "edited" })).toEqual({
      cwd,
      relativePath,
      contents: "edited",
    });
  });

  it("keeps whitespace in file paths across the wire", () => {
    const roundTrip = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S["Type"]) =>
      Schema.decodeUnknownSync(schema)(Schema.encodeSync(schema)(value));
    const storedRepositories = Schema.fromJsonString(Schema.Array(TaskFolderRepository));

    for (const relativePath of [" ", " report.txt", "report.txt\t"]) {
      const cwd = "/workspace";
      const resolvedPath = `${cwd}/${relativePath}`;
      expect(roundTrip(ProjectReadFileInput, { cwd, relativePath })).toHaveProperty(
        "relativePath",
        relativePath,
      );
      expect(roundTrip(ProjectWriteFileInput, { cwd, relativePath, contents: "" })).toHaveProperty(
        "relativePath",
        relativePath,
      );
      expect(
        roundTrip(ProjectReadFileResult, {
          relativePath,
          contents: "",
          byteLength: 0,
          truncated: false,
        }).relativePath,
      ).toBe(relativePath);
      expect(roundTrip(ProjectWriteFileResult, { relativePath }).relativePath).toBe(relativePath);
      const scope = { projectId: ProjectId.make("project-1") };
      for (const path of [relativePath, `api/${relativePath}`]) {
        expect(roundTrip(ProjectReadFileInput, { scope, path })).toHaveProperty("path", path);
        expect(roundTrip(ProjectWriteFileInput, { scope, path, contents: "" })).toHaveProperty(
          "path",
          path,
        );
      }
      const folderPath = resolvedPath;
      const folder = { path: folderPath, name: "deps" };
      expect(roundTrip(ProjectTrackedFolders, [folder])).toEqual([folder]);
      const listing = { folders: [{ ...folder, state: "plain" as const }] };
      expect(roundTrip(WorkspaceListFoldersResult, listing)).toEqual(listing);
      const addRepository = { threadId: ThreadId.make("thread-1"), repositoryPath: folderPath };
      expect(roundTrip(WorkspaceAddTaskFolderRepositoryInput, addRepository)).toEqual(
        addRepository,
      );
      const repositories = [
        { repositoryPath: folderPath, worktreePath: `/task/${relativePath}`, name: folder.name },
      ];
      expect(roundTrip(storedRepositories, repositories)).toEqual(repositories);
      const status = { cwd: repositories[0]!.worktreePath };
      expect(roundTrip(VcsStatusInput, status)).toEqual(status);
      const untrack = {
        type: "project.update" as const,
        commandId: CommandId.make("untrack-folder"),
        projectId: ProjectId.make("project-1"),
        untrackFolders: [folderPath],
      };
      expect(roundTrip(ProjectMutation, untrack)).toEqual(untrack);
      for (const FileError of [ProjectReadFileError, ProjectWriteFileError]) {
        const error = new FileError({
          cwd,
          relativePath,
          failure: "operation_failed",
          resolvedPath,
          operationPath: resolvedPath,
        });
        expect(roundTrip(FileError, error)).toMatchObject({
          relativePath,
          resolvedPath,
          operationPath: resolvedPath,
        });
      }
    }
  });

  it("derives stable messages from structured request context while retaining causes", () => {
    const cause = new Error("sensitive platform detail");
    const searchError = new ProjectSearchEntriesError({
      cwd: "/workspace",
      queryLength: "authorization: Bearer secret-token".length,
      limit: 20,
      failure: "search_index_search_failed",
      normalizedCwd: "/workspace",
      detail: "index unavailable",
      cause,
    });
    const readError = new ProjectReadFileError({
      cwd: "/workspace",
      relativePath: "src/index.ts",
      failure: "operation_failed",
      operation: "read",
      operationPath: "/workspace/src/index.ts",
      resolvedPath: "/workspace/src/index.ts",
      cause,
    });

    expect(searchError.message).toBe("Failed to search workspace entries in '/workspace'.");
    expect(searchError.message).not.toContain(cause.message);
    expect(searchError.normalizedCwd).toBe("/workspace");
    expect(searchError.queryLength).toBe("authorization: Bearer secret-token".length);
    expect(searchError).not.toHaveProperty("query");
    expect(searchError.message).not.toMatch(/Bearer|secret-token/);
    expect(searchError.cause).toBe(cause);
    expect(readError.message).toBe("Failed to read workspace file 'src/index.ts' in '/workspace'.");
    expect(readError.message).not.toContain(cause.message);
    expect(readError.cause).toBe(cause);

    const contentSearchError = new ProjectSearchContentsError({
      cwd: "/workspace",
      queryLength: "authorization: Bearer secret-token".length,
      limit: 100,
      failure: "search_index_search_failed",
      cause,
    });
    expect(contentSearchError.message).toBe("Failed to search workspace contents in '/workspace'.");
    expect(contentSearchError.message).not.toContain(cause.message);
    expect(contentSearchError).not.toHaveProperty("query");
    expect(contentSearchError.cause).toBe(cause);
  });

  it("decodes legacy message-only errors during rolling upgrades", () => {
    const decodeSearchError = Schema.decodeUnknownSync(ProjectSearchEntriesError);
    const decodeWriteError = Schema.decodeUnknownSync(ProjectWriteFileError);

    const searchError = decodeSearchError({
      _tag: "ProjectSearchEntriesError",
      message: "Legacy project search failure.",
      query: "legacy sensitive query",
    });
    const writeError = decodeWriteError({
      _tag: "ProjectWriteFileError",
      message: "Legacy project write failure.",
    });

    expect(searchError.message).toBe("Legacy project search failure.");
    expect(searchError.cwd).toBeUndefined();
    expect(searchError.queryLength).toBeUndefined();
    expect(searchError).not.toHaveProperty("query");
    expect(searchError.failure).toBeUndefined();
    expect(writeError.message).toBe("Legacy project write failure.");
    expect(writeError.relativePath).toBeUndefined();
    expect(writeError.failure).toBeUndefined();
  });
});

describe("shared project payloads", () => {
  it("preserves omitted, false, and null values through RPC envelopes", () => {
    const create = decodeProjectCreatePayload({
      title: " Example ",
      workspaceRoot: "/workspace",
      createWorkspaceRootIfMissing: false,
    });
    const update = decodeProjectUpdatePayload({
      autoPull: false,
      defaultModelSelection: null,
      faviconPath: null,
    });
    const envelope = { commandId: "command", projectId: "project" };
    expect(decodeProjectMutation({ type: "project.create", ...envelope, ...create })).toEqual({
      type: "project.create",
      ...envelope,
      title: "Example",
      workspaceRoot: "/workspace",
      createWorkspaceRootIfMissing: false,
    });
    expect(decodeProjectMutation({ type: "project.update", ...envelope, ...update })).toEqual({
      type: "project.update",
      ...envelope,
      autoPull: false,
      defaultModelSelection: null,
      faviconPath: null,
    });
    expect(Object.hasOwn(create, "scripts")).toBe(false);
    expect(Object.hasOwn(update, "title")).toBe(false);
    expect(
      decodeProjectMutation({ type: "project.update", ...envelope, title: undefined }),
    ).toHaveProperty("title", undefined);
  });
});

const decodeFaviconPath = Schema.decodeUnknownEffect(ProjectFaviconPath);

effectIt.effect("project favicon paths accept only supported image files", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* decodeFaviconPath("brand/icon.svg"), "brand/icon.svg");
    assert.strictEqual(
      yield* decodeFaviconPath("Resources/AppIcon.icns"),
      "Resources/AppIcon.icns",
    );
    assert.strictEqual((yield* Effect.exit(decodeFaviconPath(".env")))._tag, "Failure");
  }),
);

const decodeStoredIcon = Schema.decodeUnknownEffect(StoredProjectIcon);
const decodeReceivedIcon = Schema.decodeUnknownEffect(ReceivedProjectIcon);
const decodeProjectShell = Schema.decodeUnknownEffect(OrchestrationProjectShell);

effectIt.effect("reads monograms stored in the pre-v2 fallback shape", () =>
  Effect.gen(function* () {
    const monogram = { kind: "monogram", text: "T3", color: "violet" } as const;
    const fallback = { kind: "lucide", name: "folder-code", color: "violet" } as const;
    for (const legacy of [
      { ...fallback, monogramText: "T3" },
      { ...fallback, monogram: "T3" },
    ]) {
      assert.deepEqual(yield* decodeStoredIcon(legacy), monogram);
      assert.deepEqual(yield* decodeReceivedIcon(legacy), monogram);
    }
  }),
);

effectIt.effect("an icon kind from a newer server shows the default icon", () =>
  Effect.gen(function* () {
    assert.isNull(yield* decodeReceivedIcon({ kind: "image", url: "https://example.com/a.png" }));
    const shell = yield* decodeProjectShell({
      id: "project-1",
      title: "Project",
      workspaceRoot: "/tmp/project",
      defaultModelSelection: null,
      scripts: [],
      projectIcon: { kind: "image", url: "https://example.com/a.png" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.isNull(shell.projectIcon);
    const broken = yield* Effect.exit(decodeReceivedIcon({ kind: "emoji" }));
    assert.strictEqual(broken._tag, "Failure");
  }),
);

const decodeShell = Schema.decodeUnknownSync(OrchestrationProjectShell);
const encodeShell = Schema.encodeSync(OrchestrationProjectShell);
const decodeProjectCreated = Schema.decodeUnknownSync(ApplicationProjectCreatedPayload);
const decodeProjectMetaUpdated = Schema.decodeUnknownSync(ApplicationProjectMetaUpdatedPayload);
const encodeProjectMetaUpdated = Schema.encodeSync(ApplicationProjectMetaUpdatedPayload);
// The shell as clients knew it before workspace files.
const decodeShellWithoutWorkspaceFiles = Schema.decodeUnknownSync(
  OrchestrationProjectShell.mapFields(
    Struct.omit(["workspaceFile", "folders", "workspaceFileStatus"]),
  ),
);

describe("workspace-file projects", () => {
  const plainShell = {
    id: "project",
    title: "Project",
    workspaceRoot: "/work/app",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("decodes shells and events from before workspace files as plain projects", () => {
    const shell = decodeShell(plainShell);
    for (const field of ["workspaceFile", "folders", "workspaceFileStatus"]) {
      expect(Object.hasOwn(shell, field)).toBe(false);
    }
    const created = decodeProjectCreated({
      projectId: "project",
      title: "Project",
      workspaceRoot: "/work/app",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(Object.hasOwn(created, "folders")).toBe(false);
  });

  const linkedShell = {
    ...plainShell,
    workspaceFile: "/work/app.code-workspace",
    folders: [
      {
        path: "/work/app",
        name: "app",
        label: "app",
        availability: "available",
        vcs: { checkoutRoot: "/work/app" },
      },
      {
        uri: "vscode-remote://wsl+Ubuntu/srv/api",
        name: "api",
        label: "api",
        availability: "unavailable",
        unavailableReason: "wsl",
      },
    ],
    workspaceFileStatus: {
      state: "invalid",
      diagnostics: [
        { code: "too-many-folders", message: "Too many folders." },
        { code: "malformed-jsonc", message: "Expected a comma.", line: 3, column: 5 },
      ],
      liveDetection: true,
    },
  };

  it("keeps decoding a shell when a newer server adds reasons, codes or states", () => {
    const shell = decodeShell(linkedShell);
    expect(decodeShell(encodeShell(shell))).toEqual(shell);
    expect(shell.folders?.map((folder) => folder.label)).toEqual(["app", "api"]);
    expect(shell.folders?.[1]?.availability).toBe("unavailable");
    expect(shell.folders?.[1]?.unavailableReason).toBeUndefined();
    expect(shell.workspaceFileStatus?.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "malformed-jsonc",
    ]);
    const unknownState = decodeShell({
      ...linkedShell,
      workspaceFileStatus: { ...linkedShell.workspaceFileStatus, state: "stale" },
    });
    expect(unknownState.workspaceFileStatus).toBeUndefined();
    expect(unknownState.folders).toHaveLength(2);
  });

  it("lets clients from before workspace files decode a linked project", () => {
    const shell = decodeShellWithoutWorkspaceFiles(linkedShell);
    expect(shell.workspaceRoot).toBe("/work/app");
    expect(Object.hasOwn(shell, "folders")).toBe(false);
  });

  it("keeps an unlink's nulls distinct from unchanged fields", () => {
    const unlink = decodeProjectMetaUpdated({
      projectId: "project",
      workspaceFile: null,
      folders: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const roundTripped = decodeProjectMetaUpdated(encodeProjectMetaUpdated(unlink));
    expect(roundTripped).toEqual(unlink);
    expect(roundTripped).toHaveProperty("folders", null);
    expect(roundTripped).toHaveProperty("workspaceFile", null);
    // Only an update can clear folders; a created project has them or omits them.
    expect(() =>
      decodeProjectCreated({
        projectId: "project",
        title: "Project",
        workspaceRoot: "/work/app",
        folders: null,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toThrow();
  });

  it("decodes an import, and keeps an unlink's null apart from an unchanged link", () => {
    expect(
      decodeProjectMutation({
        type: "project.import-workspace-file",
        commandId: "command",
        projectId: "project",
        workspaceFilePath: "  /work/team.code-workspace ",
      }),
    ).toEqual({
      type: "project.import-workspace-file",
      commandId: "command",
      projectId: "project",
      workspaceFilePath: "/work/team.code-workspace",
    });
    expect(() =>
      decodeProjectMutation({
        type: "project.import-workspace-file",
        commandId: "command",
        projectId: "project",
        workspaceFilePath: " ",
      }),
    ).toThrow();
    expect(decodeProjectUpdatePayload({ workspaceFilePath: null })).toHaveProperty(
      "workspaceFilePath",
      null,
    );
    expect(
      Object.hasOwn(decodeProjectUpdatePayload({ title: "Renamed" }), "workspaceFilePath"),
    ).toBe(false);
  });

  it("carries a refused import's diagnostic, dropping codes this build doesn't know", () => {
    const decodeError = Schema.decodeUnknownSync(ProjectMutationError);
    const error = decodeError({
      _tag: "ProjectMutationError",
      commandId: "command",
      message: "Workspace file not found.",
      diagnostic: { code: "file-not-found", message: "Workspace file not found." },
      conflictingProjectId: "project:other",
    });
    expect(error.diagnostic?.code).toBe("file-not-found");
    expect(error.conflictingProjectId).toBe("project:other");
    const newer = decodeError({
      _tag: "ProjectMutationError",
      commandId: "command",
      message: "Something new.",
      diagnostic: { code: "too-many-folders", message: "Something new." },
    });
    expect(newer.diagnostic).toBeUndefined();
    expect(newer.message).toBe("Something new.");
  });
});
