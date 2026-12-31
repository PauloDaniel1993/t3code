import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Context from "effect/Context";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  CommandId,
  EventId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ProjectMutation } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import * as ProjectHttp from "./http.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { threadPrimaryPath } from "@t3tools/shared/workspaceFolders";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { planThreadWorkspaceUpdate } from "../orchestration-v2/ThreadWorkspaceBinding.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { subscribeOrchestrationV2Shell } from "../ws.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as WorkspaceFiles from "./WorkspaceFiles.ts";
import * as WorkspaceFolderResolver from "./WorkspaceFolderResolver.ts";

/**
 * Watches the tests drive in place of the filesystem's: each watched project's
 * hint, projects whose watch can't start, and reads held until released.
 */
const watches = {
  hints: new Map<ProjectId, { readonly filePath: string; readonly onHint: Effect.Effect<void> }>(),
  failing: new Set<ProjectId>(),
  heldReads: new Map<
    string,
    { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
  >(),
};

const drivenWorkspaceFiles = Layer.effect(
  WorkspaceFiles.WorkspaceFiles,
  WorkspaceFiles.make.pipe(
    Effect.map((real) =>
      WorkspaceFiles.WorkspaceFiles.of({
        resolveProjectPath: real.resolveProjectPath,
        read: (filePath) =>
          Effect.suspend(() => {
            const held = watches.heldReads.get(filePath);
            if (held === undefined) return real.read(filePath);
            watches.heldReads.delete(filePath);
            return Deferred.succeed(held.reached, undefined).pipe(
              Effect.andThen(Deferred.await(held.release)),
              Effect.andThen(real.read(filePath)),
            );
          }),
        watch: (projectId, filePath, onHint) =>
          Effect.sync(() => {
            if (watches.failing.has(projectId)) {
              watches.hints.delete(projectId);
              return false;
            }
            watches.hints.set(projectId, { filePath, onHint });
            return true;
          }),
        unwatch: (projectId) => Effect.sync(() => watches.hints.delete(projectId)),
        isWatching: (projectId, filePath) =>
          Effect.sync(() => watches.hints.get(projectId)?.filePath === filePath),
      }),
    ),
  ),
);

/** Deliver the project's watch hint, as a change to its workspace file would. */
const hint = (projectId: ProjectId) => Effect.suspend(() => watches.hints.get(projectId)!.onHint);

/** The project's committed `project.meta-updated` events, oldest first. */
const metaUpdates = Effect.fn("ProjectWorkspaceFileTest.metaUpdates")(function* (
  projectId: ProjectId,
) {
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const stored = yield* events
    .readApplicationEvents({
      afterSequence: 0,
      throughSequence: yield* events.latestApplicationSequence,
    })
    .pipe(Stream.runCollect);
  return Array.from(stored).flatMap((event) =>
    "aggregateKind" in event &&
    event.aggregateId === projectId &&
    event.type === "project.meta-updated"
      ? [event.payload]
      : [],
  );
});

/** Every dependency of ProjectService.make, with real folders, git and workspace files. */
const dependencies = Layer.mergeAll(
  RuntimeLayer.layerEventSink,
  OrchestrationEventStore.layer,
  ProjectStore.layer,
  ProjectionStore.layer,
  IdAllocator.layer,
  ThreadCommandExecutor.layer,
  drivenWorkspaceFiles,
  TaskFolderStore.layer,
).pipe(
  Layer.provideMerge(LegacyV1ThreadImporter.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink))),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
      WorkspaceFolderResolver.layer,
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "project-workspace-file-" })),
  Layer.provide(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
);

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    const result = yield* processRunner.run({
      command: "git",
      args: ["-C", cwd, "-c", "user.email=t3@example.com", "-c", "user.name=T3", ...args],
    });
    if (result.code !== 0) return yield* Effect.die(new Error(result.stderr));
  }).pipe(Effect.provide(ProcessRunner.layer));

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** A temp directory with the named folders, and a writer for workspace files in it. */
const workspace = Effect.fn("ProjectWorkspaceFileTest.workspace")(function* (
  folders: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-linked-project-" });
  for (const folder of folders)
    yield* fs.makeDirectory(path.join(root, folder), { recursive: true });
  const writeFile = (name: string, folderPaths: ReadonlyArray<string>) =>
    fs
      .writeFileString(
        path.join(root, name),
        encodeJson({ folders: folderPaths.map((folderPath) => ({ path: folderPath })) }),
      )
      .pipe(Effect.as(path.join(root, name)));
  return { root, at: (...segments: Array<string>) => path.join(root, ...segments), writeFile };
});

const seedThread = Effect.fn("ProjectWorkspaceFileTest.seedThread")(function* (input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly worktreePath?: string;
  readonly branch?: string;
}) {
  const eventSink = yield* EventSink.EventSinkV2;
  const createdAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const payload: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: input.projectId,
    title: input.threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: input.branch ?? null,
    worktreePath: input.worktreePath ?? null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId },
    forkedFrom: null,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`created:${input.threadId}`),
        type: "thread.created",
        threadId: input.threadId,
        providerInstanceId,
        occurredAt: createdAt,
        payload,
      },
    ],
  });
});

const commandId = (name: string) => CommandId.make(`command:${name}`);

it.layer(dependencies)("ProjectService workspace files", (it) => {
  it.effect(
    "delivers status-only failure and recovery and folder health to two shell clients",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* ProjectService.make;
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* workspace(["app", "lib"]);
          const projectId = ProjectId.make("project:health-delivery");
          const filePath = yield* dir.writeFile("health.code-workspace", ["app", "lib"]);
          yield* service.importWorkspaceFile({
            commandId: commandId("health-import"),
            projectId,
            workspaceFilePath: filePath,
          });
          const subscribe = subscribeOrchestrationV2Shell({ requestCompletionMarker: true }).pipe(
            Effect.provideService(ProjectService.ProjectService, service),
            Effect.provide(
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                readShellSnapshot: () =>
                  Effect.succeed(
                    Effect.succeed({
                      schemaVersion: 1,
                      snapshotSequence: 0,
                      threads: [],
                      archivedThreads: [],
                    }),
                  ),
              }),
            ),
          );
          const clients = yield* Effect.forEach([0, 1], () =>
            Effect.gen(function* () {
              const ready = yield* Deferred.make<void>();
              const missing = yield* Deferred.make<void>();
              const recovered = yield* Deferred.make<void>();
              const unavailable = yield* Deferred.make<void>();
              const available = yield* Deferred.make<void>();
              const stream = yield* subscribe;
              yield* stream.pipe(
                Stream.runForEach((item) =>
                  Effect.gen(function* () {
                    if (item.kind === "synchronized") yield* Deferred.succeed(ready, undefined);
                    if (item.kind !== "snapshot" || !item.enrichedProjectIds?.includes(projectId))
                      return;
                    const project = item.snapshot.projects.find((entry) => entry.id === projectId);
                    if (project?.workspaceFileStatus?.state === "missing")
                      yield* Deferred.succeed(missing, undefined);
                    if (
                      project?.workspaceFileStatus?.state === "ok" &&
                      (yield* Deferred.isDone(missing))
                    )
                      yield* Deferred.succeed(recovered, undefined);
                    if (project?.folders?.[1]?.availability === "unavailable")
                      yield* Deferred.succeed(unavailable, undefined);
                    if (
                      project?.folders?.[1]?.availability === "available" &&
                      (yield* Deferred.isDone(unavailable))
                    )
                      yield* Deferred.succeed(available, undefined);
                  }),
                ),
                Effect.forkScoped,
              );
              return { ready, missing, recovered, unavailable, available };
            }),
          );
          for (const client of clients) yield* Deferred.await(client.ready);
          yield* fs.remove(filePath);
          yield* service.refreshWorkspaceFile({ projectId, reason: "refresh" });
          for (const client of clients) yield* Deferred.await(client.missing);
          yield* dir.writeFile("health.code-workspace", ["app", "lib"]);
          yield* service.refreshWorkspaceFile({ projectId, reason: "refresh" });
          for (const client of clients) yield* Deferred.await(client.recovered);
          yield* fs.remove(dir.at("lib"), { recursive: true });
          yield* service.refreshWorkspaceFile({ projectId, reason: "refresh" });
          for (const client of clients) yield* Deferred.await(client.unavailable);
          yield* fs.makeDirectory(dir.at("lib"));
          yield* service.refreshWorkspaceFile({ projectId, reason: "refresh" });
          for (const client of clients) yield* Deferred.await(client.available);
          assert.deepEqual(yield* metaUpdates(projectId), []);
          const shell = Option.getOrThrow(yield* service.getShell(projectId));
          assert.equal(shell.workspaceFileStatus?.state, "ok");
          assert.equal(shell.folders?.[1]?.availability, "available");
        }),
      ).pipe(Effect.provideService(Clock.Clock, Clock.Clock.defaultValue())),
  );
  it.effect("imports a workspace file as a project at its first folder, with folder facts", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const dir = yield* workspace(["app", "lib"]);
      const filePath = yield* dir.writeFile("team.code-workspace", ["app", "lib", "gone"]);
      const projectId = ProjectId.make("project:import");

      const project = yield* service.importWorkspaceFile({
        commandId: commandId("import"),
        projectId,
        workspaceFilePath: filePath,
      });

      assert.equal(project.title, "team");
      assert.equal(project.workspaceRoot, dir.at("app"));
      assert.equal(project.workspaceFile, filePath);
      assert.deepEqual(
        project.folders?.map((folder) => [folder.label, folder.path, folder.availability]),
        [
          ["app", dir.at("app"), "available"],
          ["lib", dir.at("lib"), "available"],
          ["gone", dir.at("gone"), "unavailable"],
        ],
      );
      assert.equal(project.folders?.[2]?.unavailableReason, "missing");
      // Folders outside git say so; the primary never repeats the project's identity.
      assert.deepEqual(project.folders?.[0]?.vcs, null);
      const shell = Option.getOrThrow(yield* service.getShell(projectId));
      assert.deepEqual(shell.folders, project.folders);
      assert.deepEqual(shell.workspaceFileStatus, project.workspaceFileStatus);
      assert.deepEqual(
        (yield* service.listShells()).find((entry) => entry.id === projectId)?.folders,
        project.folders,
      );

      const titled = yield* service.importWorkspaceFile({
        commandId: commandId("import-titled"),
        projectId: ProjectId.make("project:import-titled"),
        workspaceFilePath: yield* dir.writeFile("other.code-workspace", ["lib"]),
        title: "Chosen",
      });
      assert.equal(titled.title, "Chosen");
    }),
  );

  it.effect("keeps a plain project at the same folder apart from the linked one", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const dir = yield* workspace(["app"]);
      const filePath = yield* dir.writeFile("app.code-workspace", ["app"]);
      const linked = yield* service.importWorkspaceFile({
        commandId: commandId("coexist-linked"),
        projectId: ProjectId.make("project:coexist-linked"),
        workspaceFilePath: filePath,
      });
      const plain = yield* service.create({
        commandId: commandId("coexist-plain"),
        projectId: ProjectId.make("project:coexist-plain"),
        title: "App",
        workspaceRoot: dir.at("app"),
      });
      assert.equal(plain.workspaceFile, undefined);
      const plainShell = Option.getOrThrow(yield* service.getShell(plain.id));
      assert.isFalse("folders" in plainShell);
      assert.isFalse("workspaceFileStatus" in plainShell);
      assert.isFalse("workspaceFile" in plainShell);
      assert.equal(linked.workspaceRoot, plain.workspaceRoot);

      // Folder lookups (desktop activation, the CLI) find the plain project.
      const byRoot = yield* service.getByWorkspaceRoot(dir.at("app"));
      assert.equal(Option.getOrThrow(byRoot).id, plain.id);

      const again = yield* service
        .importWorkspaceFile({
          commandId: commandId("coexist-again"),
          projectId: ProjectId.make("project:coexist-again"),
          workspaceFilePath: filePath,
        })
        .pipe(Effect.flip);
      assert.equal(again._tag, "ProjectFileConflictError");
      assert.equal(
        again._tag === "ProjectFileConflictError" ? again.conflictingProjectId : undefined,
        linked.id,
      );
      const secondPlain = yield* service
        .create({
          commandId: commandId("coexist-second-plain"),
          projectId: ProjectId.make("project:coexist-second-plain"),
          title: "App",
          workspaceRoot: dir.at("app"),
        })
        .pipe(Effect.flip);
      assert.equal(secondPlain._tag, "ProjectConflictError");
    }),
  );

  it.effect("lists active projects sharing a primary or secondary folder", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const dir = yield* workspace(["app", "lib"]);
      const linked = yield* service.importWorkspaceFile({
        commandId: commandId("overlap-file"),
        projectId: ProjectId.make("project:overlap-file"),
        workspaceFilePath: yield* dir.writeFile("overlap.code-workspace", ["app", "lib"]),
      });
      const plain = yield* service.create({
        commandId: commandId("overlap-folder"),
        projectId: ProjectId.make("project:overlap-folder"),
        title: "Library",
        workspaceRoot: dir.at("lib"),
      });
      assert.deepEqual(
        (yield* service.listProjectsUsingFolder(dir.at("lib"))).map((project) => project.id),
        [linked.id, plain.id],
      );
      assert.deepEqual(
        (yield* service.listProjectsUsingFolder(dir.at("app"))).map((project) => project.id),
        [linked.id],
      );
      assert.deepEqual(yield* service.listProjectsUsingFolder(dir.at("lib/child")), []);
      yield* service.delete({ commandId: commandId("overlap-delete"), projectId: plain.id });
      assert.deepEqual(
        (yield* service.listProjectsUsingFolder(dir.at("lib"))).map((project) => project.id),
        [linked.id],
      );
    }),
  );

  it.effect("rejects a file it can't use without creating anything", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const dir = yield* workspace(["lib"]);
      const reject = (name: string, workspaceFilePath: string) =>
        service
          .importWorkspaceFile({
            commandId: commandId(name),
            projectId: ProjectId.make(`project:${name}`),
            workspaceFilePath,
          })
          .pipe(
            Effect.flip,
            Effect.map((error) =>
              error._tag === "WorkspaceFileUnavailableError" ? error.diagnostic.code : error._tag,
            ),
          );

      assert.equal(
        yield* reject("reject-missing", dir.at("missing.code-workspace")),
        "file-not-found",
      );
      assert.equal(
        yield* reject("reject-primary", yield* dir.writeFile("x.code-workspace", ["gone", "lib"])),
        "primary-unusable",
      );
      assert.isTrue(
        Option.isNone(yield* service.getById(ProjectId.make("project:reject-primary"))),
      );
      // No folder is ever created for a file.
      const fs = yield* FileSystem.FileSystem;
      assert.isFalse(yield* fs.exists(dir.at("gone")));
    }),
  );

  it.effect("links a plain project whose folder leads the file, freezing its threads", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* workspace(["app", "lib"]);
      yield* fs.writeFileString(dir.at("app", "README.md"), "app\n");
      yield* git(dir.at("app"), ["init", "--initial-branch=main"]);
      yield* git(dir.at("app"), ["add", "."]);
      yield* git(dir.at("app"), ["commit", "-m", "init"]);
      yield* git(dir.at("app"), ["worktree", "add", "-b", "feature", dir.at("app-feature")]);

      const projectId = ProjectId.make("project:link");
      yield* service.create({
        commandId: commandId("link-create"),
        projectId,
        title: "App",
        workspaceRoot: dir.at("app"),
      });
      const rootThread = ThreadId.make("thread:link-root");
      const worktreeThread = ThreadId.make("thread:link-worktree");
      yield* seedThread({ projectId, threadId: rootThread });
      yield* seedThread({
        projectId,
        threadId: worktreeThread,
        worktreePath: dir.at("app-feature"),
        branch: "feature",
      });

      const mismatched = yield* service
        .linkWorkspaceFile({
          commandId: commandId("link-mismatch"),
          projectId,
          workspaceFilePath: yield* dir.writeFile("lib-first.code-workspace", ["lib", "app"]),
        })
        .pipe(Effect.flip);
      assert.equal(
        mismatched._tag === "WorkspaceFileUnavailableError" ? mismatched.diagnostic.code : "",
        "primary-unusable",
      );

      const linked = yield* service.linkWorkspaceFile({
        commandId: commandId("link"),
        projectId,
        workspaceFilePath: yield* dir.writeFile("team.code-workspace", ["app", "lib"]),
      });
      assert.equal(linked.id, projectId);
      assert.equal(linked.title, "App");
      assert.deepEqual(
        linked.folders?.map((folder) => folder.path),
        [dir.at("app"), dir.at("lib")],
      );

      // Each existing thread keeps the project's one folder; the link adds none.
      const appCheckout = yield* fs.realPath(dir.at("app"));
      const featureCheckout = yield* fs.realPath(dir.at("app-feature"));
      const appFolder = {
        path: dir.at("app"),
        name: "app",
        label: "app",
        checkoutRoot: appCheckout,
        checkoutPrefix: "",
      };
      const root = yield* projections.getThread(rootThread);
      assert.deepEqual(root.workspaceFolders, [appFolder]);
      assert.isUndefined(root.worktrees);
      // A thread in its worktree keeps working there, the worktree as its set.
      const worktree = yield* projections.getThread(worktreeThread);
      assert.deepEqual(worktree.workspaceFolders, [appFolder]);
      assert.deepEqual(worktree.worktrees, [
        { repositoryRoot: appCheckout, path: featureCheckout, branch: "feature" },
      ]);
      assert.equal(worktree.worktreePath, dir.at("app-feature"));
      // Leaving the worktree drops the set and returns it to the project's folder.
      const local = Result.getOrThrow(
        planThreadWorkspaceUpdate(worktree, { worktreePath: null, branch: null }),
      );
      assert.isUndefined(local.worktrees);
      assert.equal(threadPrimaryPath(local, linked), dir.at("app"));
    }),
  );

  it.effect("freezes threads a link missed before the project's primary can move", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const dir = yield* workspace(["app", "lib", "task"]);
      const projectId = ProjectId.make("project:link-interrupted");
      yield* (yield* ProjectService.make).create({
        commandId: commandId("link-interrupted-create"),
        projectId,
        title: "App",
        workspaceRoot: dir.at("app"),
      });
      const threadId = ThreadId.make("thread:link-interrupted");
      yield* seedThread({ projectId, threadId });
      const taskThreadId = ThreadId.make("thread:link-existing-task-folder");
      const taskPath = dir.at("task");
      yield* seedThread({
        projectId,
        threadId: taskThreadId,
        worktreePath: taskPath,
        branch: "task",
      });
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      yield* taskFolders.put({
        root: taskPath,
        projectId,
        projectRoot: dir.at("app"),
        projectPath: taskPath,
        anchor: dir.root,
        projectIsWorktree: true,
        repositories: [],
      });
      const filePath = yield* dir.writeFile("team.code-workspace", ["app", "lib"]);
      const link = {
        commandId: commandId("link-interrupted"),
        projectId,
        workspaceFilePath: filePath,
      };

      // The link lands, but freezing the thread fails after it.
      const failing = yield* ProjectService.make.pipe(
        Effect.provideService(
          EventSink.EventSinkV2,
          EventSink.EventSinkV2.of({
            ...eventSink,
            commitCommand: (input) =>
              Effect.fail(
                new EventSink.EventSinkWriteError({
                  commandId: input.commandId,
                  eventCount: input.events.length,
                  cause: "simulated crash while freezing threads",
                }),
              ),
          }),
        ),
      );
      assert.equal(
        (yield* failing.linkWorkspaceFile(link).pipe(Effect.flip))._tag,
        "ProjectOperationError",
      );
      assert.equal(Option.getOrThrow(yield* failing.getById(projectId)).workspaceFile, filePath);
      assert.isUndefined((yield* projections.getThread(threadId)).workspaceFolders);

      // Relinking to a file that moves the primary freezes it at the old one first.
      const service = yield* ProjectService.make;
      yield* service.linkWorkspaceFile({
        commandId: commandId("link-interrupted-relink"),
        projectId,
        workspaceFilePath: yield* dir.writeFile("lib-first.code-workspace", ["lib", "app"]),
      });
      assert.deepEqual(
        (yield* projections.getThread(threadId)).workspaceFolders?.map((folder) => folder.path),
        [dir.at("app")],
      );
      const taskThread = yield* projections.getThread(taskThreadId);
      assert.isUndefined(taskThread.workspaceFolders);
      assert.isUndefined(taskThread.worktrees);
      assert.equal(taskThread.worktreePath, taskPath);
      assert.equal(
        Option.getOrThrow(yield* service.getById(projectId)).workspaceRoot,
        dir.at("lib"),
      );
    }),
  );

  it.effect("relinks without moving bound threads, and unlinks back to a plain project", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const dir = yield* workspace(["app", "lib"]);
      const projectId = ProjectId.make("project:relink");
      yield* service.importWorkspaceFile({
        commandId: commandId("relink-import"),
        projectId,
        workspaceFilePath: yield* dir.writeFile("one.code-workspace", ["app", "lib"]),
      });
      const threadId = ThreadId.make("thread:relink");
      yield* seedThread({ projectId, threadId });
      yield* projections.getThread(threadId);
      // A thread of a linked project binds its own snapshot at creation.
      const snapshot = yield* service.snapshotWorkspaceFolders(projectId);
      const eventSink = yield* EventSink.EventSinkV2;
      const thread = yield* projections.getThread(threadId);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("bound:relink"),
            type: "thread.metadata-updated",
            threadId,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: thread.updatedAt,
            payload: { ...thread, workspaceFolders: snapshot! },
          },
        ],
      });

      const relinked = yield* service.linkWorkspaceFile({
        commandId: commandId("relink"),
        projectId,
        workspaceFilePath: yield* dir.writeFile("two.code-workspace", ["lib", "app"]),
      });
      assert.equal(relinked.workspaceRoot, dir.at("lib"));
      assert.equal(
        (yield* projections.getThread(threadId)).workspaceFolders?.[0]?.path,
        dir.at("app"),
      );
      // The shell has no folder list, so it names the thread's own primary.
      const shell = yield* projections.getThreadShell(threadId);
      assert.equal(shell?.workspacePrimaryPath, dir.at("app"));

      // A plain project now at the primary blocks unlinking until it goes.
      const plain = yield* service.create({
        commandId: commandId("relink-plain"),
        projectId: ProjectId.make("project:relink-plain"),
        title: "Lib",
        workspaceRoot: dir.at("lib"),
      });
      const blocked = yield* service
        .unlinkWorkspaceFile({ commandId: commandId("unlink-blocked"), projectId })
        .pipe(Effect.flip);
      assert.equal(
        blocked._tag === "ProjectConflictError" ? blocked.conflictingProjectId : blocked._tag,
        plain.id,
      );
      assert.equal(
        Option.getOrThrow(yield* service.getById(projectId)).workspaceFile,
        relinked.workspaceFile,
      );
      yield* service.delete({ commandId: commandId("relink-plain-delete"), projectId: plain.id });

      const unlinked = yield* service.unlinkWorkspaceFile({
        commandId: commandId("unlink"),
        projectId,
      });
      assert.equal(unlinked.workspaceRoot, dir.at("lib"));
      assert.isUndefined(unlinked.workspaceFile);
      assert.isUndefined(unlinked.folders);
      assert.equal((yield* projections.getThread(threadId)).workspaceFolders?.length, 2);
      assert.isTrue(Option.isSome(yield* service.getByWorkspaceRoot(dir.at("lib"))));
    }),
  );

  it.effect("snapshots a linked project's folders for a new thread", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* workspace(["app/web", "notes"]);
      yield* fs.writeFileString(dir.at("app", "web", "index.ts"), "export {};\n");
      yield* git(dir.at("app"), ["init", "--initial-branch=main"]);
      const filePath = path.join(dir.root, "team.code-workspace");
      yield* fs.writeFileString(
        filePath,
        encodeJson({
          folders: [
            { path: "app/web", name: "Web" },
            { path: "notes" },
            { path: "gone" },
            { uri: "vscode-remote://ssh-remote+devbox/srv/api" },
          ],
        }),
      );
      const projectId = ProjectId.make("project:snapshot");
      yield* service.importWorkspaceFile({
        commandId: commandId("snapshot-import"),
        projectId,
        workspaceFilePath: filePath,
      });

      assert.deepEqual(yield* service.snapshotWorkspaceFolders(projectId), [
        {
          path: dir.at("app", "web"),
          name: "Web",
          label: "Web",
          checkoutRoot: yield* fs.realPath(dir.at("app")),
          checkoutPrefix: "web",
        },
        { path: dir.at("notes"), name: "notes", label: "notes", checkoutRoot: null },
        // Unavailable at binding: no checkout root, so never checkpointed for this thread.
        { path: dir.at("gone"), name: "gone", label: "gone" },
        { uri: "vscode-remote://ssh-remote+devbox/srv/api", name: "api", label: "api" },
      ]);

      yield* fs.remove(dir.at("app"), { recursive: true });
      const blocked = yield* service.snapshotWorkspaceFolders(projectId).pipe(Effect.flip);
      assert.equal(blocked._tag, "WorkspacePrimaryFolderUnavailableError");
    }),
  );

  it.effect("lets one of a competing relink and import claim a workspace file", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const dir = yield* workspace(["app", "lib"]);
      const firstFile = yield* dir.writeFile("first.code-workspace", ["app"]);
      const contested = yield* dir.writeFile("contested.code-workspace", ["lib"]);
      const relinking = ProjectId.make("project:race-relink");
      yield* (yield* ProjectService.make).importWorkspaceFile({
        commandId: commandId("race-relink-import"),
        projectId: relinking,
        workspaceFilePath: firstFile,
      });

      const reachedCommit = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      // Hold the relink between its plan and its commit, inside its locks.
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(
          EventSink.EventSinkV2,
          EventSink.EventSinkV2.of({
            ...eventSink,
            commitProjectCommand: (input) =>
              input.commandId === commandId("race-relink")
                ? Deferred.succeed(reachedCommit, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(eventSink.commitProjectCommand(input)),
                  )
                : eventSink.commitProjectCommand(input),
          }),
        ),
      );
      const relink = yield* service
        .linkWorkspaceFile({
          commandId: commandId("race-relink"),
          projectId: relinking,
          workspaceFilePath: contested,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(reachedCommit);
      const importing = yield* service
        .importWorkspaceFile({
          commandId: commandId("race-import"),
          projectId: ProjectId.make("project:race-import"),
          workspaceFilePath: contested,
        })
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;
      assert.isUndefined(importing.pollUnsafe());
      yield* Deferred.succeed(release, undefined);

      assert.equal((yield* Fiber.join(relink)).workspaceFile, contested);
      const lost = yield* Fiber.join(importing);
      assert.equal(
        lost._tag === "ProjectFileConflictError" ? lost.conflictingProjectId : lost._tag,
        relinking,
      );
    }),
  );

  it.effect("lets one of a competing unlink and plain create claim a folder", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const dir = yield* workspace(["app"]);
      const unlinking = ProjectId.make("project:race-unlink");
      yield* (yield* ProjectService.make).importWorkspaceFile({
        commandId: commandId("race-unlink-import"),
        projectId: unlinking,
        workspaceFilePath: yield* dir.writeFile("app.code-workspace", ["app"]),
      });

      const reachedCommit = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const service = yield* ProjectService.make.pipe(
        Effect.provideService(
          EventSink.EventSinkV2,
          EventSink.EventSinkV2.of({
            ...eventSink,
            commitProjectCommand: (input) =>
              input.commandId === commandId("race-unlink")
                ? Deferred.succeed(reachedCommit, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(eventSink.commitProjectCommand(input)),
                  )
                : eventSink.commitProjectCommand(input),
          }),
        ),
      );
      const unlink = yield* service
        .unlinkWorkspaceFile({ commandId: commandId("race-unlink"), projectId: unlinking })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(reachedCommit);
      const creating = yield* service
        .create({
          commandId: commandId("race-create"),
          projectId: ProjectId.make("project:race-create"),
          title: "App",
          workspaceRoot: dir.at("app"),
        })
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;
      assert.isUndefined(creating.pollUnsafe());
      yield* Deferred.succeed(release, undefined);

      assert.isUndefined((yield* Fiber.join(unlink)).workspaceFile);
      const lost = yield* Fiber.join(creating);
      assert.equal(
        lost._tag === "ProjectConflictError" ? lost.conflictingProjectId : lost._tag,
        unlinking,
      );
    }),
  );

  it.effect(
    "rejects other edits mixed with a workspace-file change, and folder edits when linked",
    () =>
      Effect.gen(function* () {
        const service = yield* ProjectService.make;
        const dir = yield* workspace(["app", "lib"]);
        const projectId = ProjectId.make("project:mixed");
        yield* service.importWorkspaceFile({
          commandId: commandId("mixed-import"),
          projectId,
          workspaceFilePath: yield* dir.writeFile("app.code-workspace", ["app"]),
        });
        const mixed = yield* service
          .update({ commandId: commandId("mixed"), projectId, workspaceFilePath: null, title: "X" })
          .pipe(Effect.flip);
        assert.equal(mixed._tag, "ProjectInvalidRequestError");
        const moved = yield* service
          .update({ commandId: commandId("mixed-root"), projectId, workspaceRoot: dir.at("lib") })
          .pipe(Effect.flip);
        assert.equal(moved._tag, "ProjectInvalidRequestError");
      }),
  );

  it.effect("follows its workspace file with one update per change, and none for formatting", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* workspace(["app", "lib"]);
      const filePath = yield* dir.writeFile("team.code-workspace", ["app", "lib"]);
      const projectId = ProjectId.make("project:follow");
      const imported = yield* service.importWorkspaceFile({
        commandId: commandId("follow-import"),
        projectId,
        workspaceFilePath: filePath,
      });
      assert.isTrue(watches.hints.has(projectId));
      assert.deepEqual(imported.workspaceFileStatus, {
        state: "ok",
        diagnostics: [],
        liveDetection: true,
      });

      // Comments, whitespace and unrelated keys change nothing.
      yield* fs.writeFileString(
        filePath,
        `// team\n{\n  "folders": [ { "path": "app" }, { "path": "lib" }, ],\n  "settings": {},\n}\n`,
      );
      yield* hint(projectId);
      assert.deepEqual(yield* metaUpdates(projectId), []);

      // A burst of hints for one change is one update. A missing folder keeps
      // its place, and the primary stays.
      yield* dir.writeFile("team.code-workspace", ["app", "gone", "lib"]);
      yield* Effect.all([hint(projectId), hint(projectId), hint(projectId)], {
        concurrency: "unbounded",
        discard: true,
      });
      const updates = yield* metaUpdates(projectId);
      assert.equal(updates.length, 1);
      assert.deepEqual(
        updates[0]?.folders?.map((folder) => folder.path),
        [dir.at("app"), dir.at("gone"), dir.at("lib")],
      );
      assert.isUndefined(updates[0]?.workspaceRoot);

      // Refresh is the same path linked again, and probes the folders too.
      const refreshed = yield* service.update({
        commandId: commandId("follow-refresh"),
        projectId,
        workspaceFilePath: filePath,
      });
      assert.equal(refreshed.workspaceRoot, dir.at("app"));
      assert.deepEqual(
        refreshed.folders?.map((folder) => [folder.path, folder.availability]),
        [
          [dir.at("app"), "available"],
          [dir.at("gone"), "unavailable"],
          [dir.at("lib"), "available"],
        ],
      );
      assert.equal((yield* metaUpdates(projectId)).length, 1);
    }),
  );

  it.effect("moves the primary in the same update, freezing unbound threads at the old one", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const dir = yield* workspace(["app", "lib"]);
      const projectId = ProjectId.make("project:reorder");
      yield* service.importWorkspaceFile({
        commandId: commandId("reorder-import"),
        projectId,
        workspaceFilePath: yield* dir.writeFile("team.code-workspace", ["app", "lib"]),
      });
      // A thread from before the link has no folders of its own yet.
      const threadId = ThreadId.make("thread:reorder");
      yield* seedThread({ projectId, threadId });

      yield* dir.writeFile("team.code-workspace", ["lib", "app"]);
      yield* hint(projectId);

      const updates = yield* metaUpdates(projectId);
      assert.equal(updates.length, 1);
      assert.equal(updates[0]?.workspaceRoot, dir.at("lib"));
      assert.deepEqual(
        updates[0]?.folders?.map((folder) => folder.path),
        [dir.at("lib"), dir.at("app")],
      );
      assert.equal(
        Option.getOrThrow(yield* service.getById(projectId)).workspaceRoot,
        dir.at("lib"),
      );
      assert.deepEqual(
        (yield* projections.getThread(threadId)).workspaceFolders?.map((folder) => folder.path),
        [dir.at("app")],
      );
    }),
  );

  it.effect(
    "keeps its folders while the file is broken, blocking new threads until it recovers",
    () =>
      Effect.gen(function* () {
        const service = yield* ProjectService.make;
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* workspace(["app", "lib"]);
        const filePath = yield* dir.writeFile("team.code-workspace", ["app", "lib"]);
        const projectId = ProjectId.make("project:broken");
        yield* service.importWorkspaceFile({
          commandId: commandId("broken-import"),
          projectId,
          workspaceFilePath: filePath,
        });
        const expectBroken = Effect.fn("expectBroken")(function* (state: string, code: string) {
          yield* hint(projectId);
          const project = Option.getOrThrow(yield* service.getById(projectId));
          assert.equal(project.workspaceFileStatus?.state, state);
          assert.deepEqual(
            project.workspaceFileStatus?.diagnostics.map((diagnostic) => diagnostic.code),
            [code],
          );
          assert.deepEqual(
            project.folders?.map((folder) => folder.path),
            [dir.at("app"), dir.at("lib")],
          );
          const blocked = yield* service.snapshotWorkspaceFolders(projectId).pipe(Effect.flip);
          assert.equal(
            blocked._tag === "WorkspaceFileUnavailableError"
              ? blocked.diagnostic.code
              : blocked._tag,
            code,
          );
        });

        yield* fs.writeFileString(filePath, `{ "folders": [ `);
        yield* expectBroken("invalid", "malformed-jsonc");
        yield* fs.writeFileString(filePath, `{ "folders": [] }`);
        yield* expectBroken("invalid", "empty-folders");
        yield* fs.remove(filePath);
        yield* expectBroken("missing", "file-not-found");
        // A Refresh of a missing file reports it rather than failing.
        const stillMissing = yield* service.update({
          commandId: commandId("broken-refresh-missing"),
          projectId,
          workspaceFilePath: filePath,
        });
        assert.equal(stillMissing.workspaceFileStatus?.state, "missing");

        // The file coming back at its path recovers on its own.
        yield* dir.writeFile("team.code-workspace", ["app", "lib"]);
        yield* hint(projectId);
        const recovered = Option.getOrThrow(yield* service.getById(projectId));
        assert.equal(recovered.workspaceFileStatus?.state, "ok");
        assert.equal((yield* service.snapshotWorkspaceFolders(projectId))?.length, 2);
        assert.deepEqual(yield* metaUpdates(projectId), []);
      }),
  );

  it.effect("binds a new thread to what the file says now", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const dir = yield* workspace(["app", "lib"]);
      const projectId = ProjectId.make("project:bind-reads");
      yield* service.importWorkspaceFile({
        commandId: commandId("bind-reads-import"),
        projectId,
        workspaceFilePath: yield* dir.writeFile("team.code-workspace", ["app"]),
      });
      // Changed with no hint, as when the watch missed it.
      yield* dir.writeFile("team.code-workspace", ["app", "lib"]);

      const snapshot = yield* service.snapshotWorkspaceFolders(projectId);
      assert.deepEqual(
        snapshot?.map((folder) => folder.path),
        [dir.at("app"), dir.at("lib")],
      );
      assert.equal((yield* metaUpdates(projectId)).length, 1);
    }),
  );

  it.effect("reports a file it can't watch, and Refresh still follows it and retries", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const dir = yield* workspace(["app", "lib"]);
      const filePath = yield* dir.writeFile("team.code-workspace", ["app"]);
      const projectId = ProjectId.make("project:unwatched");
      watches.failing.add(projectId);
      const imported = yield* service.importWorkspaceFile({
        commandId: commandId("unwatched-import"),
        projectId,
        workspaceFilePath: filePath,
      });
      assert.isFalse(imported.workspaceFileStatus?.liveDetection);

      yield* dir.writeFile("team.code-workspace", ["app", "lib"]);
      const refreshed = yield* service.update({
        commandId: commandId("unwatched-refresh"),
        projectId,
        workspaceFilePath: filePath,
      });
      assert.equal(refreshed.folders?.length, 2);
      assert.isFalse(refreshed.workspaceFileStatus?.liveDetection);

      watches.failing.delete(projectId);
      const watched = yield* service.update({
        commandId: commandId("unwatched-retry"),
        projectId,
        workspaceFilePath: filePath,
      });
      assert.isTrue(watched.workspaceFileStatus?.liveDetection);
      assert.isTrue(watches.hints.has(projectId));
    }),
  );

  it.effect("never lets an older read land after a relink", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const dir = yield* workspace(["app", "lib"]);
      const oldFile = yield* dir.writeFile("old.code-workspace", ["app"]);
      const projectId = ProjectId.make("project:relink-race");
      yield* service.importWorkspaceFile({
        commandId: commandId("relink-race-import"),
        projectId,
        workspaceFilePath: oldFile,
      });
      const newFile = yield* dir.writeFile("new.code-workspace", ["lib", "app"]);

      // The old file changes, and its read is held mid-flight.
      yield* dir.writeFile("old.code-workspace", ["app", "lib"]);
      const held = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
      watches.heldReads.set(oldFile, held);
      const oldRead = yield* hint(projectId).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(held.reached);
      const relink = yield* service
        .linkWorkspaceFile({
          commandId: commandId("relink-race"),
          projectId,
          workspaceFilePath: newFile,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(held.release, undefined);
      yield* Fiber.join(oldRead);
      yield* Fiber.join(relink);

      const project = Option.getOrThrow(yield* service.getById(projectId));
      assert.equal(project.workspaceFile, newFile);
      assert.deepEqual(
        project.folders?.map((folder) => folder.path),
        [dir.at("lib"), dir.at("app")],
      );
      assert.deepEqual(
        (yield* metaUpdates(projectId)).map((update) => update.workspaceFile),
        [undefined, newFile],
      );
    }),
  );

  it.effect("watches and loads every linked project at server start", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const dir = yield* workspace(["app", "lib"]);
      const projectId = ProjectId.make("project:startup");
      yield* service.importWorkspaceFile({
        commandId: commandId("startup-import"),
        projectId,
        workspaceFilePath: yield* dir.writeFile("team.code-workspace", ["app"]),
      });
      // A restart forgets the watch; the file changes while the server is down.
      watches.hints.delete(projectId);
      yield* dir.writeFile("team.code-workspace", ["app", "lib"]);

      yield* service.watchWorkspaceFiles;
      assert.isTrue(watches.hints.has(projectId));
      const project = Option.getOrThrow(yield* service.getById(projectId));
      assert.equal(project.folders?.length, 2);
      assert.isTrue(project.workspaceFileStatus?.liveDetection);
    }),
  );

  it.effect("stops following a file once unlinked or deleted", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const dir = yield* workspace(["app", "lib"]);
      const unlinkedId = ProjectId.make("project:stop-unlink");
      yield* service.importWorkspaceFile({
        commandId: commandId("stop-unlink-import"),
        projectId: unlinkedId,
        workspaceFilePath: yield* dir.writeFile("app.code-workspace", ["app"]),
      });
      yield* service.unlinkWorkspaceFile({
        commandId: commandId("stop-unlink"),
        projectId: unlinkedId,
      });
      const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
      assert.isFalse(watches.hints.has(unlinkedId));
      assert.isUndefined(yield* enrichment.getWorkspaceFileStatus(unlinkedId));

      const deletedId = ProjectId.make("project:stop-delete");
      yield* service.importWorkspaceFile({
        commandId: commandId("stop-delete-import"),
        projectId: deletedId,
        workspaceFilePath: yield* dir.writeFile("lib.code-workspace", ["lib"]),
      });
      yield* service.delete({ commandId: commandId("stop-delete"), projectId: deletedId });
      assert.isFalse(watches.hints.has(deletedId));
      assert.isUndefined(yield* enrichment.getWorkspaceFileStatus(deletedId));
    }),
  );
});

class WorkspaceMutationTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.projects,
) {}

it.effect(
  "transports workspace import, conflicts, unlink and internal failures through the public HTTP API",
  () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.make;
      const dir = yield* workspace(["app", "lib"]);
      const filePath = yield* dir.writeFile("transport.code-workspace", ["app", "lib"]);
      const projectId = ProjectId.make("project:workspace-transport");
      let startupFailed = false;
      const routes = HttpApiBuilder.layer(WorkspaceMutationTestApi).pipe(
        Layer.provide(ProjectHttp.layer),
        Layer.provide(
          Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ discard: () => Effect.void }),
        ),
        Layer.provide(Layer.succeed(ProjectService.ProjectService, service)),
        Layer.provide(
          Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
            awaitCommandReady: Effect.void,
            markHttpListening: Effect.void,
            enqueueCommand: (effect) =>
              Effect.suspend(() =>
                startupFailed
                  ? Effect.fail(
                      new ServerRuntimeStartup.ServerRuntimeStartupError({
                        mode: "web",
                        host: null,
                        port: 0,
                        cause: "private startup detail",
                      }),
                    )
                  : Effect.void,
              ).pipe(Effect.andThen(effect)),
          }),
        ),
        Layer.provide(
          Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
            effect.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("workspace-transport"),
                subject: "test",
                method: "bearer-access-token",
                scopes: new Set(AuthStandardClientScopes),
              }),
            ),
          ),
        ),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provide(NodeServices.layer),
      );
      const web = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        (web) => Effect.promise(() => web.dispose()),
      );
      const mutate = (payload: ProjectMutation) =>
        Effect.promise(() =>
          web.handler(
            new Request(
              `http://workspace.test${EnvironmentHttpApi.groups.projects.endpoints.mutate.path}`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(payload),
              },
            ),
            Context.empty(),
          ),
        );
      assert.equal(
        (yield* mutate({
          type: "project.import-workspace-file",
          commandId: commandId("transport-import"),
          projectId,
          workspaceFilePath: filePath,
        })).status,
        200,
      );
      const conflict = yield* mutate({
        type: "project.import-workspace-file",
        commandId: commandId("transport-conflict"),
        projectId: ProjectId.make("project:workspace-transport-other"),
        workspaceFilePath: filePath,
      });
      assert.equal(conflict.status, 400);
      expect(yield* Effect.promise(() => conflict.json())).toMatchObject({
        code: "invalid_request",
        reason: "invalid_command",
        diagnostic: { code: "conflict" },
        conflictingProjectId: projectId,
      });
      assert.equal(
        (yield* mutate({
          type: "project.update",
          commandId: commandId("transport-unlink"),
          projectId,
          workspaceFilePath: null,
        })).status,
        200,
      );
      assert.isUndefined(Option.getOrThrow(yield* service.getById(projectId)).workspaceFile);
      const missing = yield* mutate({
        type: "project.import-workspace-file",
        commandId: commandId("transport-missing"),
        projectId: ProjectId.make("project:workspace-transport-missing"),
        workspaceFilePath: `${filePath}.missing`,
      });
      assert.equal(missing.status, 400);
      expect(yield* Effect.promise(() => missing.json())).toMatchObject({
        code: "invalid_request",
        diagnostic: { code: "file-not-found" },
      });
      startupFailed = true;
      const internal = yield* mutate({
        type: "project.update",
        commandId: commandId("transport-startup"),
        projectId,
        title: "Unavailable",
      });
      assert.equal(internal.status, 500);
      const body = yield* Effect.promise(() => internal.json());
      expect(body).toMatchObject({ code: "internal_error", reason: "project_mutation_failed" });
      assert.notInclude(JSON.stringify(body), "private startup detail");
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
