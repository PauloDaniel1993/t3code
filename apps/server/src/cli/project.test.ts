import * as Context from "effect/Context";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
// @effect-diagnostics nodeBuiltinImport:off - CLI integration uses temporary Node paths.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  AuthStandardClientScopes,
  AuthSessionId,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentInternalError,
  EnvironmentRequestInvalidError,
  EventId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type ProjectId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import { Etag, FetchHttpClient, HttpPlatform, HttpRouter } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as WorkspaceFolderResolver from "../project/WorkspaceFolderResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectHttp from "../project/http.ts";
import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
import {
  ProjectIdentifierAmbiguousError,
  ProjectLiveServerDeclaredResponseError,
} from "./project.ts";

const encodeEnvironmentRequestInvalidError = Schema.encodeEffect(
  Schema.fromJsonString(EnvironmentRequestInvalidError),
);
const encodeEnvironmentInternalError = Schema.encodeEffect(
  Schema.fromJsonString(EnvironmentInternalError),
);
const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);
const runCli = (args: ReadonlyArray<string>) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(
    Effect.provide(
      Layer.mergeAll(layerCliRuntime, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
    ),
  );

const makeConfig = (baseDir: string) =>
  Effect.gen(function* () {
    const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
    return {
      logLevel: "Info",
      traceMinLevel: "Info",
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otelEnvironment: OtelEnvironment.none,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpLogsUrl: undefined,
      otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
      otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
      otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
      mode: "web",
      port: 0,
      host: "127.0.0.1",
      cwd: process.cwd(),
      baseDir,
      ...derivedPaths,
      staticDir: undefined,
      devUrl: undefined,
      devAllowedOrigins: [],
      noBrowser: true,
      startupPresentation: "browser",
      desktopBootstrapToken: undefined,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    } satisfies ServerConfig.ServerConfig["Service"];
  });

const withProjectService = <A, E>(
  baseDir: string,
  use: (projects: ProjectService.ProjectService["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const config = yield* makeConfig(baseDir);
    const layer = RuntimeLayer.layerProjectService.pipe(
      Layer.provideMerge(ProjectEnrichmentService.layer),
      Layer.provideMerge(RepositoryIdentityResolver.layer),
      Layer.provideMerge(WorkspaceFolderResolver.layer),
      Layer.provideMerge(ProjectFaviconResolver.layer),
      Layer.provideMerge(T3ProjectFileLoader.layer),
      Layer.provideMerge(WorkspacePaths.layer),
      Layer.provideMerge(
        ServerSettings.layer.pipe(
          Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
        ),
      ),
      Layer.provideMerge(SqlitePersistence.layerConfig),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
    );
    return yield* ProjectService.ProjectService.pipe(Effect.flatMap(use), Effect.provide(layer));
  });

const readProjects = (baseDir: string) =>
  withProjectService(baseDir, (projects) => projects.snapshot);

class ProjectCliTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.projects,
) {}

it.effect.each(["import", "link"] as const)(
  "allows slow live %s completion and preserves its file conflict",
  (operation) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-live-file-" });
      const baseDir = NodePath.join(root, "state");
      const primary = NodePath.join(root, "app");
      const filePath = NodePath.join(root, "Live Team.code-workspace");
      yield* fs.makeDirectory(primary);
      yield* fs.writeFileString(filePath, '{"folders":[{"path":"app"}]}');
      const existingProjectId =
        operation === "link"
          ? (yield* runCli(["project", "add", primary, "--base-dir", baseDir]).pipe(
              Effect.andThen(readProjects(baseDir)),
            )).projects[0]!.id
          : undefined;
      const config = yield* makeConfig(baseDir);
      const serviceLayer = RuntimeLayer.layerProjectService.pipe(
        Layer.provideMerge(ProjectEnrichmentService.layer),
        Layer.provideMerge(RepositoryIdentityResolver.layer),
        Layer.provideMerge(WorkspaceFolderResolver.layer),
        Layer.provideMerge(ProjectFaviconResolver.layer),
        Layer.provideMerge(T3ProjectFileLoader.layer),
        Layer.provideMerge(WorkspacePaths.layer),
        Layer.provideMerge(
          ServerSettings.layer.pipe(
            Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
          ),
        ),
        Layer.provideMerge(SqlitePersistence.layerConfig),
        Layer.provide(ServerConfig.layer(config)),
      );
      const authLayer = Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
        effect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            sessionId: AuthSessionId.make("test"),
            subject: "test",
            method: "bearer-access-token",
            scopes: new Set(AuthStandardClientScopes),
          }),
        ),
      );
      const startupLayer = Layer.succeed(ServerRuntimeStartup, {
        awaitCommandReady: Effect.void,
        markHttpListening: Effect.void,
        enqueueCommand: (effect) => effect,
      });
      const routesLayer = HttpApiBuilder.layer(ProjectCliTestApi).pipe(
        Layer.provide(ProjectHttp.layer),
        Layer.provide(
          Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ discard: () => Effect.void }),
        ),
        Layer.provide(serviceLayer),
        Layer.provide(authLayer),
        Layer.provide(startupLayer),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provide(layerCliRuntime),
      );
      const web = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routesLayer, { disableLogger: true })),
        (web) => Effect.promise(() => web.dispose()),
      );
      // Start the handler before sending the first CLI request.
      const ready = yield* Effect.promise(() =>
        web.handler(
          new Request(
            `http://project.test${EnvironmentHttpApi.groups.projects.endpoints.snapshot.path}`,
          ),
          Context.empty(),
        ),
      );
      assert.equal(ready.status, 200);
      yield* persistServerRuntimeState({
        path: config.serverRuntimeStatePath,
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const requests: string[] = [];
      const mutationStarted = yield* Deferred.make<void>();
      const finishMutation = Promise.withResolvers<void>();
      let delayMutation = true;
      const fetch: typeof globalThis.fetch = (input, init) => {
        const request = new Request(input, init);
        requests.push(`${request.method} ${new URL(request.url).pathname}`);
        if (request.method === "POST" && delayMutation) {
          delayMutation = false;
          Deferred.doneUnsafe(mutationStarted, Effect.void);
          return finishMutation.promise.then(() => web.handler(request, Context.empty()));
        }
        return web.handler(request, Context.empty());
      };
      const mutation = yield* runCli(
        operation === "import"
          ? ["project", "add", filePath, "--title", "  Explicit title  ", "--base-dir", baseDir]
          : ["project", "link", existingProjectId!, filePath, "--base-dir", baseDir],
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch), Effect.forkChild);
      yield* Deferred.await(mutationStarted);
      yield* TestClock.adjust("2 seconds");
      finishMutation.resolve();
      yield* Fiber.join(mutation);
      const added = (yield* readProjects(baseDir)).projects[0]!;
      assert.equal(added.title, operation === "import" ? "Explicit title" : "app");
      assert.equal(added.workspaceFile, filePath);
      assert.include(requests, "POST /api/projects/mutate");
      const duplicate = yield* runCli(["project", "add", filePath, "--base-dir", baseDir]).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.flip,
      );
      assert.instanceOf(duplicate, ProjectLiveServerDeclaredResponseError);
      assert.equal(duplicate.diagnostic?.code, "conflict");
      assert.equal(duplicate.conflictingProjectId, added.id);
      assert.equal((yield* readProjects(baseDir)).projects.length, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("directory mutations preserve a linked project with the same stored file path", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-file-directory-" });
    const baseDir = NodePath.join(root, "state");
    const primary = NodePath.join(root, "app");
    const filePath = NodePath.join(root, "team.code-workspace");
    yield* fs.makeDirectory(primary);
    yield* fs.writeFileString(filePath, '{"folders":[{"path":"app"}]}');
    yield* runCli(["project", "add", filePath, "--base-dir", baseDir]);
    const linked = (yield* readProjects(baseDir)).projects[0]!;
    const threadId = ThreadId.make("linked-history");
    yield* seedNativeThreads(baseDir, [{ id: threadId, projectId: linked.id, archived: false }]);
    const threadBefore = yield* readNativeThreadState(baseDir, threadId);
    yield* fs.remove(filePath);
    yield* fs.makeDirectory(filePath);
    yield* runCli(["project", "add", filePath, "--base-dir", baseDir]);
    yield* runCli(["project", "rename", filePath, "Plain directory", "--base-dir", baseDir]);
    const renamed = (yield* readProjects(baseDir)).projects;
    assert.equal(renamed.find((project) => project.id === linked.id)?.title, linked.title);
    assert.equal(
      renamed.find((project) => project.workspaceFile == null)?.title,
      "Plain directory",
    );
    yield* fs.rename(filePath, `${filePath}-removed`);
    const ambiguous = yield* runCli([
      "project",
      "remove",
      filePath,
      "--force",
      "--base-dir",
      baseDir,
    ]).pipe(Effect.flip);
    assert.instanceOf(ambiguous, ProjectIdentifierAmbiguousError);
    assert.equal(ambiguous.fileProjectId, linked.id);
    assert.equal((yield* readProjects(baseDir)).projects.length, 2);
    assert.deepEqual(yield* readNativeThreadState(baseDir, threadId), threadBefore);
    yield* fs.rename(`${filePath}-removed`, filePath);
    yield* runCli(["project", "remove", filePath, "--force", "--base-dir", baseDir]);
    assert.deepEqual((yield* readProjects(baseDir)).projects, [linked]);
    assert.deepEqual(yield* readNativeThreadState(baseDir, threadId), threadBefore);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("imports workspace files alongside plain projects and preserves file identity", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-file-" });
    const baseDir = NodePath.join(root, "state");
    const primary = NodePath.join(root, "app");
    const secondary = NodePath.join(root, "shared");
    const filePath = NodePath.join(root, "Team Space.CODE-WORKSPACE");
    yield* fs.makeDirectory(primary);
    yield* fs.makeDirectory(secondary);
    yield* fs.writeFileString(
      filePath,
      '{ // JSONC\n "folders": [{"path":"app"}, {"path":"shared", "name":"Shared"}], }',
    );
    yield* runCli(["project", "add", filePath, "--base-dir", baseDir]);
    yield* runCli(["project", "add", primary, "--base-dir", baseDir]);
    const snapshot = yield* readProjects(baseDir);
    assert.equal(snapshot.projects.length, 2);
    const linked = snapshot.projects.find((project) => project.workspaceFile != null)!;
    assert.equal(linked.title, "Team Space");
    assert.equal(linked.workspaceRoot, primary);
    assert.deepEqual(
      linked.folders?.map((folder) => folder.path),
      [primary, secondary],
    );
    const duplicate = yield* runCli(["project", "add", filePath, "--base-dir", baseDir]).pipe(
      Effect.flip,
    );
    assert.equal((duplicate as { conflictingProjectId?: string }).conflictingProjectId, linked.id);
    yield* runCli(["project", "rename", primary, "Plain", "--base-dir", baseDir]);
    assert.equal(
      (yield* readProjects(baseDir)).projects.find((project) => project.id === linked.id)?.title,
      "Team Space",
    );
    const plain = (yield* readProjects(baseDir)).projects.find(
      (project) => project.workspaceFile == null,
    )!;
    const unlinkConflict = yield* runCli([
      "project",
      "unlink",
      filePath,
      "--base-dir",
      baseDir,
    ]).pipe(Effect.flip);
    assert.equal(
      (unlinkConflict as { conflictingProjectId?: string }).conflictingProjectId,
      plain.id,
    );
    assert.equal(
      (yield* readProjects(baseDir)).projects.find((project) => project.id === linked.id)
        ?.workspaceFile,
      filePath,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("links, relinks, rereads and unlinks through the project mutation service", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({
      directory: process.cwd(),
      prefix: " t3-cli-link-",
    });
    const baseDir = NodePath.join(root, "state");
    const primary = NodePath.join(root, "app");
    yield* fs.makeDirectory(primary);
    yield* runCli(["project", "add", primary, "--base-dir", baseDir]);
    const id = (yield* readProjects(baseDir)).projects[0]!.id;
    const first = NodePath.join(root, "first.code-workspace");
    const second = NodePath.join(root, "second.code-workspace");
    yield* fs.writeFileString(first, '{"folders":[{"path":"app"}]}');
    yield* fs.writeFileString(second, '{"folders":[{"path":"app"},{"path":"other"}]}');
    const relative = (file: string) => NodePath.relative(process.cwd(), file);
    yield* runCli(["project", "link", id, relative(first), "--base-dir", baseDir]);
    yield* runCli(["project", "link", relative(first), second, "--base-dir", baseDir]);
    assert.equal((yield* readProjects(baseDir)).projects[0]?.workspaceFile, second);
    yield* fs.writeFileString(second, '{"folders":[{"path":"app"},{"path":"shared"}]}');
    yield* runCli(["project", "link", id, second, "--base-dir", baseDir]);
    assert.deepEqual(
      (yield* readProjects(baseDir)).projects[0]?.folders?.map((folder) => folder.path),
      [primary, NodePath.join(root, "shared")],
    );
    yield* fs.remove(second);
    yield* runCli(["project", "unlink", relative(second), "--base-dir", baseDir]);
    const unlinked = (yield* readProjects(baseDir)).projects[0]!;
    assert.isTrue(unlinked.workspaceFile == null);
    assert.isUndefined(unlinked.folders);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps suffix-named directories plain and never creates missing file paths", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-file-errors-" });
    const baseDir = NodePath.join(root, "state");
    const directory = NodePath.join(root, "folder.code-workspace");
    yield* fs.makeDirectory(directory);
    yield* runCli(["project", "add", directory, "--base-dir", baseDir]);
    assert.isTrue((yield* readProjects(baseDir)).projects[0]?.workspaceFile == null);
    const missing = NodePath.join(root, "missing.code-workspace");
    const absent = yield* runCli(["project", "add", missing, "--base-dir", baseDir]).pipe(
      Effect.flip,
    );
    assert.equal((absent as { diagnostic?: { code: string } }).diagnostic?.code, "file-not-found");
    assert.isFalse(yield* fs.exists(missing));
    const malformed = NodePath.join(root, "bad.code-workspace");
    yield* fs.writeFileString(malformed, '{"folders":[');
    const broken = yield* runCli(["project", "add", malformed, "--base-dir", baseDir]).pipe(
      Effect.flip,
    );
    assert.equal((broken as { diagnostic?: { code: string } }).diagnostic?.code, "malformed-jsonc");
    const emptyTitle = yield* runCli([
      "project",
      "add",
      malformed,
      "--title",
      "   ",
      "--base-dir",
      baseDir,
    ]).pipe(Effect.flip);
    assert.equal((emptyTitle as { _tag?: string })._tag, "ProjectTitleEmptyError");
  }).pipe(Effect.provide(NodeServices.layer)),
);

const failingLiveMutation = Effect.fn("ProjectCliTest.failingLiveMutation")(function* (
  respond: () => Promise<Response>,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-live-error-" });
  const baseDir = NodePath.join(root, "state");
  const workspaceRoot = NodePath.join(root, "workspace");
  yield* fs.makeDirectory(workspaceRoot);
  const config = yield* makeConfig(baseDir);
  yield* persistServerRuntimeState({
    path: config.serverRuntimeStatePath,
    state: {
      version: 1,
      pid: process.pid,
      port: 1,
      origin: "http://project.test",
      startedAt: "2026-10-10T00:00:00Z",
    },
  });
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    return request.method === "POST"
      ? respond()
      : Promise.resolve(Response.json({ projects: [], updatedAt: "2026-10-10T00:00:00Z" }));
  };
  return yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]).pipe(
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.flip,
  );
});

it.effect("preserves live workspace diagnostics and conflict identity", () =>
  Effect.gen(function* () {
    const diagnostic = {
      code: "conflict" as const,
      message: "Already linked",
      path: "C:/Team Space/team.code-workspace",
    };
    const cause = new EnvironmentRequestInvalidError({
      code: "invalid_request",
      reason: "invalid_command",
      traceId: "trace",
      detail: diagnostic.message,
      diagnostic,
      conflictingProjectId: "existing" as ProjectId,
    });
    const body = yield* encodeEnvironmentRequestInvalidError(cause);
    const error = yield* failingLiveMutation(() =>
      Promise.resolve(
        new Response(body, { status: 400, headers: { "content-type": "application/json" } }),
      ),
    );
    assert.instanceOf(error, ProjectLiveServerDeclaredResponseError);
    assert.equal(error.message, diagnostic.message);
    assert.deepEqual(error.diagnostic, diagnostic);
    assert.equal(error.conflictingProjectId, cause.conflictingProjectId);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("maps declared server failures into structural project command errors", () =>
  Effect.gen(function* () {
    const cause = new EnvironmentInternalError({
      code: "internal_error",
      reason: "access_token_issuance_failed",
      traceId: "trace-123",
    });
    const body = yield* encodeEnvironmentInternalError(cause);
    const error = yield* failingLiveMutation(() =>
      Promise.resolve(
        new Response(body, { status: 500, headers: { "content-type": "application/json" } }),
      ),
    );
    assert.instanceOf(error, ProjectLiveServerDeclaredResponseError);
    assert.strictEqual(error.operation, "callLiveServer");
    assert.strictEqual(error.code, "internal_error");
    assert.strictEqual(error.traceId, "trace-123");
    assert.strictEqual(error.message, "Server request failed (internal_error, trace trace-123).");
    assert.instanceOf(error.cause, EnvironmentInternalError);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["notes", "notes.code-workspace"])(
  "uses the literal folder when a relative project path starts with a space (%s)",
  (name) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const baseDir = NodePath.join(cwd, "state");
      const relative = ` ${name}`;
      const intended = NodePath.join(cwd, relative);
      const tracked = NodePath.join(cwd, " subdir");
      yield* fs.makeDirectory(intended);
      if (name.endsWith(".code-workspace")) {
        yield* fs.writeFileString(NodePath.join(cwd, name), '{"folders":[{"path":" subdir"}]}');
      } else {
        yield* fs.makeDirectory(NodePath.join(cwd, name));
      }
      yield* fs.makeDirectory(tracked);

      const runProject = Effect.fn("test.runProject")(function* (args: ReadonlyArray<string>) {
        const entrypoint = NodePath.join(import.meta.dirname, "../bin.ts");
        const command = ChildProcess.make(
          process.execPath,
          [entrypoint, "project", ...args, "--base-dir", baseDir],
          { cwd },
        );
        assert.equal(Number(yield* spawner.exitCode(command)), 0, args.join(" "));
      });

      yield* runProject(["add", relative, "--title", "Literal", "--track", " subdir"]);
      yield* runProject(["rename", relative, "Renamed"]);
      assert.deepEqual(
        (yield* readProjects(baseDir)).projects.map(({ title, workspaceRoot, trackedFolders }) => ({
          title,
          workspaceRoot,
          trackedFolders,
        })),
        [
          {
            title: "Renamed",
            workspaceRoot: intended,
            trackedFolders: [{ path: tracked, name: "subdir" }],
          },
        ],
      );
    }).pipe(Effect.provide(layerCliRuntime)),
);

it.effect.each([
  { basename: "deps ", name: "deps" },
  { basename: "   ", name: "folder" },
])("tracks the exact absolute folder with basename $basename", ({ basename, name }) =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const baseDir = NodePath.join(cwd, "state");
    const workspaceRoot = NodePath.join(cwd, "proj");
    const trackedPath = NodePath.join(cwd, basename);
    yield* fs.makeDirectory(workspaceRoot);
    yield* fs.makeDirectory(NodePath.join(cwd, "deps"));
    yield* fs.makeDirectory(trackedPath);

    yield* runCli(["project", "add", "--base-dir", baseDir, "--track", trackedPath, workspaceRoot]);

    const project = (yield* readProjects(baseDir)).projects[0];
    if (!project) return assert.fail("Expected the project to be stored.");
    assert.deepEqual(project.trackedFolders, [{ path: trackedPath, name }]);
  }).pipe(Effect.provide(layerCliRuntime)),
);

it.effect.each(["", "   "])(
  "refuses a blank project path (%j) instead of adding this folder",
  (path) =>
    Effect.gen(function* () {
      const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-blank-"));
      const error = yield* runCli(["project", "add", path, "--base-dir", baseDir]).pipe(
        Effect.match({
          onFailure: (failure) => failure,
          onSuccess: () => assert.fail("Expected a blank project path to fail."),
        }),
      );
      assert.equal(error.message, "Project path cannot be empty.");
      assert.deepEqual((yield* readProjects(baseDir)).projects, []);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "adds, renames, and removes projects, and tracks folders on add, through the V2 project CLI domain",
  () =>
    Effect.gen(function* () {
      const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-cli-"));
      const workspaceRoot = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "t3-v2-project-workspace-"),
      );

      yield* runCli(["project", "add", workspaceRoot, "--title", "Alpha", "--base-dir", baseDir]);
      const added = (yield* readProjects(baseDir)).projects[0];
      assert.equal(added?.title, "Alpha");
      assert.equal(added?.workspaceRoot, workspaceRoot);

      yield* runCli(["project", "rename", workspaceRoot, "Beta", "--base-dir", baseDir]);
      assert.equal((yield* readProjects(baseDir)).projects[0]?.title, "Beta");

      yield* runCli(["project", "remove", added?.id ?? "", "--base-dir", baseDir]);
      assert.deepEqual((yield* readProjects(baseDir)).projects, []);

      const shared = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-shared-"));
      const liveBaseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-live-"));
      yield* persistServerRuntimeState({
        path: NodePath.join(liveBaseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      let liveRequests = 0;
      const liveFetch: typeof globalThis.fetch = async () => {
        liveRequests++;
        return Response.json({ projects: [], updatedAt: "2026-01-01T00:00:00.000Z" });
      };
      const localError = yield* runCli([
        "project",
        "add",
        workspaceRoot,
        "--track",
        shared,
        "--track",
        "   ",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected a whitespace-only --track to fail."),
        }),
      );
      assert.equal(localError.message, "--track folder path cannot be empty.");
      const liveError = yield* runCli([
        "project",
        "add",
        workspaceRoot,
        "--track",
        "",
        "--base-dir",
        liveBaseDir,
      ]).pipe(
        Effect.provideService(FetchHttpClient.Fetch, liveFetch),
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected blank --track to fail before live-server RPC."),
        }),
      );
      assert.equal(liveError.message, "--track folder path cannot be empty.");
      assert.deepEqual((yield* readProjects(baseDir)).projects, []);
      assert.equal(liveRequests, 0);

      // Repositories inside the folder are found; `--track` adds one from outside it.
      const homeShared = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-home-"));
      NodeFS.mkdirSync(NodePath.join(workspaceRoot, "api", ".git"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(workspaceRoot, "notes"));
      // Names are cut to 128 UTF-16 units, never between the halves of an emoji.
      const named = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-project-names-"));
      const straddling = NodePath.join(named, `${"a".repeat(127)}🚀`);
      const fitting = NodePath.join(named, `${"b".repeat(126)}🚀`);
      const padded = NodePath.join(named, `${" ".repeat(127)}🚀`);
      for (const folder of [straddling, fitting, padded]) NodeFS.mkdirSync(folder);
      yield* runCli([
        "project",
        "add",
        workspaceRoot,
        "--track",
        `${shared}${NodePath.sep}`,
        "--track",
        `~/${NodePath.basename(homeShared)}`,
        "--track",
        straddling,
        "--track",
        fitting,
        "--track",
        padded,
        "--base-dir",
        baseDir,
      ]).pipe(Effect.provideService(HostProcess.HomeDirectory, NodeOS.tmpdir()));
      assert.deepEqual((yield* readProjects(baseDir)).projects[0]?.trackedFolders, [
        { path: NodePath.join(workspaceRoot, "api"), name: "api", discovered: true },
        { path: shared, name: NodePath.basename(shared) },
        { path: homeShared, name: NodePath.basename(homeShared) },
        { path: straddling, name: "a".repeat(127) },
        { path: fitting, name: `${"b".repeat(126)}🚀` },
        { path: padded, name: "🚀" },
      ]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["snapshot", "mutation"] as const)(
  "waits for a busy live server's %s response",
  (slowRequest) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-live-project-cli-" });
      const baseDir = NodePath.join(root, "state");
      const workspaceRoot = NodePath.join(root, "workspace");
      yield* fs.makeDirectory(workspaceRoot);
      yield* persistServerRuntimeState({
        path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const now = "2026-01-01T00:00:00.000Z";
      const requestReceived = Promise.withResolvers<void>();
      const releaseResponse = Promise.withResolvers<void>();
      let snapshotRequests = 0;
      let mutations = 0;
      const fetch: typeof globalThis.fetch = async (_input, init) => {
        const isMutation = init?.method === "POST";
        if (isMutation) mutations++;
        else snapshotRequests++;
        if (slowRequest === "mutation" ? isMutation : !isMutation) {
          requestReceived.resolve();
          await releaseResponse.promise;
        }
        return Response.json(
          isMutation
            ? {
                id: "live-project",
                title: NodePath.basename(workspaceRoot),
                workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: now,
                updatedAt: now,
                deletedAt: null,
              }
            : { projects: [], updatedAt: now },
        );
      };

      const add = yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.forkChild,
      );
      yield* Effect.promise(() => requestReceived.promise);
      yield* TestClock.adjust("2 seconds");
      releaseResponse.resolve();
      yield* Fiber.join(add);

      assert.equal(snapshotRequests, 1);
      assert.equal(mutations, 1);
      assert.deepEqual((yield* readProjects(baseDir)).projects, []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not send a token to whatever took over a dead server's port", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dead-project-cli-" });
    const baseDir = NodePath.join(root, "state");
    const workspaceRoot = NodePath.join(root, "workspace");
    yield* fs.makeDirectory(workspaceRoot);
    const state = yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    });
    yield* persistServerRuntimeState({
      path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
      // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
      state: { ...state, pid: 4_194_305 },
    });
    let requests = 0;
    const fetch: typeof globalThis.fetch = async () => {
      requests++;
      return Response.json({ projects: [], updatedAt: "2026-01-01T00:00:00.000Z" });
    };

    yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );

    assert.equal(requests, 0);
    assert.equal((yield* readProjects(baseDir)).projects[0]?.workspaceRoot, workspaceRoot);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const makeProjectLookupFixture = Effect.fn("ProjectCliTest.makeProjectLookupFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-project-lookup-" });
  const baseDir = NodePath.join(root, "state");
  const workspaceRoot = NodePath.join(root, "workspace");
  yield* fs.makeDirectory(workspaceRoot);
  yield* runCli(["project", "add", workspaceRoot, "--base-dir", baseDir]);
  const project = (yield* readProjects(baseDir)).projects[0];
  assert.isDefined(project);
  return { baseDir, workspaceRoot, project: project! };
});

it.effect.each([
  { label: "keeps its title", args: [], expectedTitle: undefined, named: false },
  {
    label: "applies --title",
    args: ["--title", " Back again "],
    expectedTitle: "Back again",
    named: false,
  },
  { label: "adds the --track folders to the ones it had", args: [], named: true },
])(
  "adding an archived project's folder again unarchives it and $label",
  ({ args, expectedTitle, named }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
      const kept = { path: NodePath.join(baseDir, "..", "cli-kept"), name: "Kept" };
      const added = { path: NodePath.join(baseDir, "..", "cli-named"), name: "cli-named" };
      yield* fs.makeDirectory(kept.path);
      yield* fs.makeDirectory(added.path);
      yield* withProjectService(baseDir, (projects) =>
        projects.update({
          commandId: CommandId.make("project-cli-archive"),
          projectId: project.id,
          archived: true,
          trackedFolders: [kept],
        }),
      );

      yield* runCli([
        "project",
        "add",
        workspaceRoot,
        ...args,
        ...(named ? ["--track", kept.path, "--track", added.path] : []),
        "--base-dir",
        baseDir,
      ]);

      const projects = (yield* readProjects(baseDir)).projects;
      assert.deepEqual(
        projects.map((entry) => ({
          id: entry.id,
          title: entry.title,
          archivedAt: entry.archivedAt,
          trackedFolders: entry.trackedFolders,
        })),
        [
          {
            id: project.id,
            title: expectedTitle ?? project.title,
            archivedAt: null,
            trackedFolders: named ? [kept, added] : [kept],
          },
        ],
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);

const makeThreadPersistenceLayer = Effect.fn("ProjectCliTest.makeThreadPersistenceLayer")(
  function* (baseDir: string) {
    const config = yield* makeConfig(baseDir);
    return Layer.mergeAll(
      RuntimeLayer.layerEventSink,
      ProjectionStore.layer,
      EventStore.layer,
    ).pipe(
      Layer.provideMerge(SqlitePersistence.layerConfig),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
    );
  },
);

const seedNativeThreads = Effect.fn("ProjectCliTest.seedNativeThreads")(function* (
  baseDir: string,
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly archived: boolean;
  }>,
) {
  const layer = yield* makeThreadPersistenceLayer(baseDir);
  const createdAt = DateTime.makeUnsafe("2026-09-04T12:00:00.000Z");
  const providerInstanceId = ProviderInstanceId.make("codex");
  yield* Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    yield* eventSink.write({
      commandId: CommandId.make("project-cli-seed-threads"),
      events: threads.map(({ id, projectId, archived }) => {
        const payload: OrchestrationV2AppThread = {
          createdBy: "user",
          creationSource: "web",
          id,
          projectId,
          title: id,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
          forkedFrom: null,
          createdAt,
          updatedAt: createdAt,
          archivedAt: archived ? createdAt : null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        return {
          id: EventId.make(`project-cli-create-${id}`),
          type: "thread.created" as const,
          threadId: id,
          providerInstanceId,
          occurredAt: createdAt,
          payload,
        };
      }),
    });
  }).pipe(Effect.provide(layer));
});

const readNativeThreadState = Effect.fn("ProjectCliTest.readNativeThreadState")(function* (
  baseDir: string,
  threadId: ThreadId,
) {
  const layer = yield* makeThreadPersistenceLayer(baseDir);
  return yield* Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventStore.EventStoreV2;
    return {
      thread: yield* projections.getThread(threadId),
      events: yield* events.read({ threadId }).pipe(Stream.runCollect),
    };
  }).pipe(Effect.provide(layer));
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "project deletion with native V2 threads",
  (it) => {
    it.effect.each([
      { label: "an active thread", archived: false, missing: false },
      {
        label: "an archived thread after its workspace disappears",
        archived: true,
        missing: true,
      },
    ])("rejects unforced removal of a project with $label", ({ archived, missing }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        const threadId = ThreadId.make("project-cli-preserved-thread");
        yield* seedNativeThreads(baseDir, [{ id: threadId, projectId: project.id, archived }]);
        const before = yield* readNativeThreadState(baseDir, threadId);
        if (missing) yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);

        const error = yield* runCli([
          "project",
          "remove",
          missing ? workspaceRoot : project.id,
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => assert.fail("Removing a nonempty project must require --force."),
          }),
        );

        assert.include(error.message, "not empty");
        assert.deepEqual(
          (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
          [project.id],
        );
        assert.deepEqual(yield* readNativeThreadState(baseDir, threadId), before);
        assert.equal(yield* fs.exists(workspaceRoot), !missing);
      }),
    );

    it.effect.each(["present", "missing"] as const)(
      "force-removes active and archived V2 threads with the workspace %s, preserving unrelated projects",
      (workspace) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
          const otherWorkspace = `${workspaceRoot}-other`;
          yield* fs.makeDirectory(otherWorkspace);
          yield* runCli(["project", "add", otherWorkspace, "--base-dir", baseDir]);
          const otherProject = (yield* readProjects(baseDir)).projects.find(
            (entry) => entry.workspaceRoot === otherWorkspace,
          );
          assert.isDefined(otherProject);
          const activeId = ThreadId.make("project-cli-deleted-active");
          const archivedId = ThreadId.make("project-cli-deleted-archived");
          const unrelatedId = ThreadId.make("project-cli-unrelated-thread");
          yield* seedNativeThreads(baseDir, [
            { id: activeId, projectId: project.id, archived: false },
            { id: archivedId, projectId: project.id, archived: true },
            { id: unrelatedId, projectId: otherProject!.id, archived: false },
          ]);
          const unrelatedBefore = yield* readNativeThreadState(baseDir, unrelatedId);
          if (workspace === "missing") {
            yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);
          }

          yield* runCli([
            "project",
            "remove",
            workspace === "missing" ? workspaceRoot : project.id,
            "--force",
            "--base-dir",
            baseDir,
          ]);

          assert.deepEqual(
            (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
            [otherProject!.id],
          );
          for (const threadId of [activeId, archivedId]) {
            const state = yield* readNativeThreadState(baseDir, threadId);
            assert.isNotNull(state.thread.deletedAt);
            assert.lengthOf(
              state.events.filter((record) => record.event.type === "thread.deleted"),
              1,
            );
          }
          assert.deepEqual(yield* readNativeThreadState(baseDir, unrelatedId), unrelatedBefore);
          assert.equal(yield* fs.exists(workspaceRoot), workspace === "present");
          assert.isTrue(yield* fs.exists(otherWorkspace));
        }),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "project lookup with unavailable workspaces",
  (it) => {
    it.effect.each([
      "id",
      "stored path",
      "relative path",
      "path with a trailing separator",
    ] as const)("removes an empty project by %s after its directory is gone", (identifier) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);
        const target = {
          id: project.id,
          "stored path": workspaceRoot,
          "relative path": NodePath.relative(process.cwd(), workspaceRoot),
          "path with a trailing separator": `${workspaceRoot}${NodePath.sep}`,
        }[identifier];
        yield* runCli(["project", "remove", target, "--base-dir", baseDir]);
        assert.deepEqual((yield* readProjects(baseDir)).projects, []);
        assert.isFalse(yield* fs.exists(workspaceRoot));
      }),
    );

    it.effect("does not resolve another environment's project ID in an empty database", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        yield* fs.rename(workspaceRoot, `${workspaceRoot}-removed`);
        const replacementDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-v2-project-empty-",
        });
        const error = yield* runCli([
          "project",
          "remove",
          project.id,
          "--force",
          "--base-dir",
          replacementDir,
        ]).pipe(Effect.flip);
        assert.include(error.message, "No active project found");
        assert.deepEqual(
          (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
          [project.id],
        );
        assert.deepEqual((yield* readProjects(replacementDir)).projects, []);
      }),
    );

    it.effect("normalizes existing paths without conflating separately registered symlinks", () =>
      Effect.gen(function* () {
        const { baseDir, workspaceRoot, project } = yield* makeProjectLookupFixture();
        yield* runCli([
          "project",
          "rename",
          `${workspaceRoot}${NodePath.sep}.`,
          "Normalized",
          "--base-dir",
          baseDir,
        ]);
        assert.equal((yield* readProjects(baseDir)).projects[0]?.title, "Normalized");
        const aliasPath = `${workspaceRoot}-alias`;
        NodeFS.symlinkSync(workspaceRoot, aliasPath, "junction");
        const unknownAlias = yield* runCli([
          "project",
          "remove",
          aliasPath,
          "--base-dir",
          baseDir,
        ]).pipe(Effect.flip);
        assert.include(unknownAlias.message, "No active project found");
        yield* runCli(["project", "add", aliasPath, "--base-dir", baseDir]);
        const added = (yield* readProjects(baseDir)).projects;
        assert.equal(added.length, 2);
        const aliasProject = added.find((entry) => entry.workspaceRoot === aliasPath);
        assert.isDefined(aliasProject);
        assert.notEqual(aliasProject?.id, project.id);
        yield* runCli(["project", "remove", `${aliasPath}${NodePath.sep}.`, "--base-dir", baseDir]);
        assert.deepEqual(
          (yield* readProjects(baseDir)).projects.map((entry) => entry.id),
          [project.id],
        );
        assert.isTrue(NodeFS.existsSync(workspaceRoot));
      }),
    );
  },
);
