import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHostTestLayer from "../testUtils/providerHostTestLayer.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { layer as idAllocatorLayer } from "@t3tools/provider-core/server/IdAllocator";
import { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../../serverSettings.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as WorkspaceFolderFiles from "../../workspace/WorkspaceFolderFiles.ts";
import { OrchestratorMcpService, layer as mcpLayer } from "../../mcp/OrchestratorMcpService.ts";
import { ProviderAdapterRegistryV2 } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ProviderRegistry } from "../ProviderRegistry.ts";
import { ScheduledTaskService } from "../../scheduledTasks/ScheduledTaskService.ts";
import { makeKimiTestHarness } from "../acp/KimiTestHarness.ts";
import { BUILT_IN_DRIVERS } from "../builtInDrivers.ts";
import {
  NoOpProviderEventLoggers,
  ProviderEventLoggers,
} from "@t3tools/provider-core/server/ProviderEventLoggers";
import type { ProviderMaintenanceResolutionContext } from "@t3tools/provider-core/server/maintenanceResolver";
import { KIMI_MAINTENANCE_RESOLVER, KimiDriver } from "./KimiDriver.ts";

const maintenanceContext = (
  overrides: Partial<ProviderMaintenanceResolutionContext>,
): ProviderMaintenanceResolutionContext => ({
  binaryPath: "kimi",
  resolvedCommandPath: "/usr/local/bin/kimi",
  realCommandPath: "/usr/local/bin/kimi",
  env: {},
  platform: "linux",
  ...overrides,
});

const encodeModelChoices = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ value: Schema.String, name: Schema.String }))),
);

const driverBaseLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-kimi-driver-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(idAllocatorLayer.pipe(Layer.provide(NodeCrypto.layerSecureRandom))),
  Layer.provideMerge(ServerSettings.layerTest({ enableProviderUpdateChecks: false })),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Kimi fixtures must not make HTTP requests.")),
    ),
  ),
);

const driverTestLayer = ProviderHostTestLayer.layer.pipe(
  Layer.provideMerge(driverBaseLayer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
);

const makeInstance = Effect.fn("KimiDriverTest.makeInstance")(function* (
  name: string,
  fixtureEnvironment: NodeJS.ProcessEnv = {},
  enabled = true,
) {
  const h = yield* makeKimiTestHarness(fixtureEnvironment);
  const recreate = () =>
    KimiDriver.create({
      instanceId: ProviderInstanceId.make(name),
      displayName: name,
      enabled,
      config: {
        ...KimiDriver.defaultConfig(),
        binaryPath: process.execPath,
        homePath: h.home,
        customModels: [`${name}-model`],
      },
      environment: Object.entries(h.environment).flatMap(([name, value]) =>
        value === undefined ? [] : [{ name, value, sensitive: false }],
      ),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, h.childProcessSpawner));
  const instance = yield* recreate();
  return { ...h, instance, recreate };
});

it.layer(driverTestLayer, { excludeTestServices: true })("Kimi driver lifecycle", (it) => {
  it.effect(
    "restores the catalog before delegation and keeps the chosen model on a config-free resume",
    () =>
      Effect.gen(function* () {
        const h = yield* makeInstance("restart-account", { T3_KIMI_RESUME_NO_CONFIG: "1" });
        const threadId = ThreadId.make("kimi-restart-thread");
        const modelSelection = { instanceId: h.instance.instanceId, model: "kimi-saved" };
        const runtimePolicy = ProviderAdapterRuntimePolicy.make({
          additionalDirectories: [],
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: h.root,
        });
        const providerThread = yield* Effect.scoped(
          Effect.gen(function* () {
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("before-restart"),
              modelSelection,
              runtimePolicy,
            });
            return yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        );
        const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
        if (!nativeThreadId) {
          return yield* Effect.die(new Error("Kimi did not return a native thread ID"));
        }
        const restarted = yield* h.recreate();
        const restoredModels = (yield* restarted.snapshot.getSnapshot).models.map(
          (model) => model.slug,
        );
        expect(restoredModels).toContain("kimi-saved");
        yield* restarted.snapshot.refresh;
        const delegationCountBeforeSession = (yield* h.requests).filter(
          (request) => request.method === "session/new",
        ).length;

        const parentThreadId = ThreadId.make("delegating-parent");
        const parentInstanceId = ProviderInstanceId.make("codex");
        const runId = RunId.make("parent-run");
        const parentNodeId = NodeId.make("parent-node");
        let dispatchedModel: string | undefined;
        const task = {
          id: NodeId.make("kimi-delegation"),
          threadId: parentThreadId,
          runId,
          parentNodeId,
          origin: "app_owned",
          driver: "kimi",
          providerInstanceId: restarted.instanceId,
          childThreadId: ThreadId.make("kimi-child"),
          model: "kimi-saved",
          status: "running",
          result: null,
        };
        const parent = {
          thread: {
            id: parentThreadId,
            projectId: ProjectId.make("kimi-project"),
            worktreePath: h.root,
            runtimeMode: "full-access",
            interactionMode: "default",
            modelSelection: { instanceId: parentInstanceId, model: "parent-model" },
          },
          runs: [
            {
              id: runId,
              ordinal: 1,
              status: "running",
              rootNodeId: parentNodeId,
              providerInstanceId: parentInstanceId,
            },
          ],
          contextTransfers: [],
          subagents: [task],
        } as unknown as OrchestrationV2ThreadProjection;
        const child = {
          thread: { id: task.childThreadId },
          runs: [],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          turnItems: [],
          runtimeRequests: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const delegate = (model = "kimi-saved") =>
          Effect.gen(function* () {
            const mcp = yield* OrchestratorMcpService;
            const result = yield* mcp.delegateTask(
              {
                environmentId: EnvironmentId.make("kimi-test"),
                requestNamespace: "provider-session:parent-session",
                thread: {
                  threadId: parentThreadId,
                  providerInstanceId: parentInstanceId,
                  providerSessionId: "parent-session",
                },
                client: undefined,
                capabilities: new Set(["orchestration"]),
                issuedAt: 1,
              },
              {
                task: "Summarize the diff",
                target: { driverKind: ProviderDriverKind.make("kimi"), model },
                mode: "async",
              },
            );
            expect(result.status).toBe("running");
            expect(result.providerInstanceId).toBe(restarted.instanceId);
            expect(dispatchedModel).toBe(model);
          }).pipe(
            Effect.provide(
              mcpLayer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
                    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
                    Layer.mock(ProjectService.ProjectService)({}),
                    Layer.mock(SecretRequests.SecretRequests)({}),
                    Layer.mock(WorkspaceFolderFiles.WorkspaceFolderFiles)({}),
                    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                    Layer.mock(ProviderRegistry)({
                      getProviders: restarted.snapshot.getSnapshot.pipe(
                        Effect.map((snapshot) => [snapshot]),
                      ),
                    }),
                    Layer.mock(ProviderAdapterRegistryV2)({
                      list: () => Effect.succeed([restarted.instanceId]),
                      get: () => Effect.succeed(restarted.orchestrationAdapter),
                    }),
                    Layer.mock(ThreadManagementService)({
                      hasReceipt: () => Effect.succeed(false),
                      assertProviderInstanceEnabled: () => Effect.void,
                      isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                      getThreadRecords: (id) =>
                        Effect.succeed(id === parentThreadId ? parent : child),
                      delegatedWaitState: (_, { subagents }) =>
                        Effect.succeed({ limitedRunIds: new Set(), subagents }),
                      dispatch: (command) =>
                        Effect.sync(() => {
                          if (command.type !== "delegated_task.request")
                            throw new Error("Expected delegation");
                          dispatchedModel = command.modelSelection.model;
                          return {
                            sequence: 1,
                            storedEvents: [
                              {
                                sequence: 1,
                                commandId: command.commandId,
                                event: { type: "subagent.updated", payload: task },
                              },
                            ],
                          } as never;
                        }),
                    }),
                    Layer.mock(ScheduledTaskService)({}),
                    SqlitePersistence.layerMemory,
                  ),
                ),
              ),
            ),
          );
        yield* delegate();
        expect(
          (yield* h.requests).filter((request) => request.method === "session/new"),
        ).toHaveLength(delegationCountBeforeSession);
        const session = yield* restarted.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("after-restart"),
          modelSelection,
          runtimePolicy,
          initialNativeThreadId: nativeThreadId,
        });
        const resumed = yield* session.resumeThread({
          providerThread,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn({
          appThread: {
            id: threadId,
            projectId: ProjectId.make("kimi-project"),
            title: "Kimi restart",
            createdBy: "user",
            creationSource: "web",
            providerInstanceId: restarted.instanceId,
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: resumed.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make("resumed-run"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("resumed-attempt"),
          rootNodeId: NodeId.make("resumed-node"),
          providerThread: resumed,
          modelSelection,
          runtimePolicy,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("resumed-message"),
            text: "Continue",
            attachments: [],
          },
        });
        const events = yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        expect(events.at(-1)).toMatchObject({ type: "turn.terminal", status: "completed" });
        expect(
          (yield* h.requests).find((request) => request.method === "session/prompt")?.params
            .modelAtPrompt,
        ).toBe("kimi-saved");
        expect((yield* h.requests).map((request) => request.method)).toContain("session/resume");
        expect(
          (yield* h.requests).filter(
            (request) =>
              request.method === "session/set_config_option" && request.params.configId === "llm",
          ),
        ).toHaveLength(1);
        expect((yield* restarted.snapshot.refresh).models.map((model) => model.slug)).toEqual(
          restoredModels,
        );
        yield* delegate();
        const promptCount = (yield* h.requests).filter(
          (request) => request.method === "session/prompt",
        ).length;
        yield* (yield* FileSystem.FileSystem).writeFileString(
          (yield* Path.Path).join(h.home, "models.json"),
          encodeModelChoices([
            { value: "kimi-live", name: "Live model" },
            { value: "kimi-added", name: "Added model" },
          ]),
        );
        const removedModel = yield* restarted.orchestrationAdapter
          .openSession({
            threadId: ThreadId.make("removed-model-thread"),
            providerSessionId: ProviderSessionId.make("removed-model-session"),
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.flip);
        expect(removedModel).toMatchObject({
          cause: {
            _tag: "AcpModelSelectionError",
            model: "kimi-saved",
            cause: {
              errorMessage: expect.stringContaining('Kimi model "kimi-saved" is not available'),
            },
          },
        });
        const refreshedModels = (yield* restarted.snapshot.refresh).models.map(
          (model) => model.slug,
        );
        expect(refreshedModels).not.toContain("kimi-saved");
        expect(refreshedModels).toContain("kimi-added");
        expect(yield* delegate().pipe(Effect.flip)).toMatchObject({ code: "model_unavailable" });
        yield* delegate("kimi-added");
        expect(
          (yield* h.requests).filter((request) => request.method === "session/prompt"),
        ).toHaveLength(promptCount);
        const restored = yield* h.recreate();
        expect((yield* restored.snapshot.getSnapshot).models.map((model) => model.slug)).toEqual(
          refreshedModels,
        );
      }).pipe(Effect.scoped),
  );
  it.effect("checks existing login without creating a native session", () =>
    Effect.gen(function* () {
      const h = yield* makeInstance("signed-in");
      expect(yield* h.instance.snapshot.refresh).toMatchObject({
        instanceId: "signed-in",
        driver: "kimi",
        displayName: "signed-in",
        version: "0.29.0",
        status: "ready",
        auth: { status: "authenticated" },
        supportsTextGeneration: true,
      });
      expect((yield* h.requests).every((request) => !request.method.startsWith("session/"))).toBe(
        true,
      );
      expect(yield* (yield* FileSystem.FileSystem).exists(h.home)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("reports a signed-out account and leaves disabled accounts untouched", () =>
    Effect.gen(function* () {
      const h = yield* makeInstance("signed-out", { T3_KIMI_AUTH_FAIL: "1" });
      expect(yield* h.instance.snapshot.refresh).toMatchObject({
        status: "error",
        auth: { status: "unauthenticated" },
      });
      const disabled = yield* makeInstance("disabled", {}, false);
      expect(yield* disabled.instance.snapshot.refresh).toMatchObject({ status: "disabled" });
      expect(yield* (yield* FileSystem.FileSystem).exists(disabled.log)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("passes the Kimi instance environment to MCP command servers", () =>
    Effect.gen(function* () {
      const h = yield* makeInstance("mcp-account", { T3_KIMI_MCP_FIXTURE: "instance-value" });
      const threadId = ThreadId.make("kimi-mcp-thread");
      const providerSessionId = ProviderSessionId.make("kimi-mcp-session");
      const modelSelection = { instanceId: h.instance.instanceId, model: "kimi-default" };
      const runtimePolicy = ProviderAdapterRuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: h.root,
      });
      const environments: Array<{ fixture: string | undefined; kimiHome: string | undefined }> = [];
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("kimi-test"),
        threadId,
        providerSessionId,
        providerInstanceId: h.instance.instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer fixture",
        browserToolsAvailable: false,
        relayCommands: (session, host) =>
          Effect.sync(() => {
            environments.push({
              fixture: host.environment.T3_KIMI_MCP_FIXTURE,
              kimiHome: host.environment.KIMI_CODE_HOME,
            });
            return session;
          }),
      });

      const session = yield* h.instance.orchestrationAdapter.openSession({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy,
      });
      yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });

      expect(environments.at(-1)).toEqual({ fixture: "instance-value", kimiHome: h.home });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps native homes, model catalogs and continuation identities per instance", () =>
    Effect.gen(function* () {
      const first = yield* makeInstance("account-one");
      const second = yield* makeInstance("account-two");
      yield* first.instance.snapshot.refresh;
      yield* second.instance.snapshot.refresh;
      const selection = { instanceId: first.instance.instanceId, model: "kimi-default" };
      const policy = ProviderAdapterRuntimePolicy.make({
        additionalDirectories: [],
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: first.root,
      });
      const session = yield* first.instance.orchestrationAdapter.openSession({
        threadId: ThreadId.make("account-one-thread"),
        providerSessionId: ProviderSessionId.make("account-one-session"),
        modelSelection: selection,
        runtimePolicy: policy,
      });
      yield* session.ensureThread({
        threadId: ThreadId.make("account-one-thread"),
        modelSelection: selection,
        runtimePolicy: policy,
      });
      expect((yield* first.instance.snapshot.refresh).models.map((model) => model.slug)).toEqual([
        "kimi-default",
        "kimi-live",
        "kimi-saved",
        "account-one-model",
      ]);
      expect((yield* second.instance.snapshot.refresh).models.map((model) => model.slug)).toEqual([
        "kimi-default",
        "account-two-model",
      ]);
      expect(first.instance.continuationIdentity).not.toEqual(second.instance.continuationIdentity);
      const initialized = (yield* first.requests).filter(
        (request) => request.method === "initialize",
      );
      for (const request of initialized) {
        expect(request.params.environment).toEqual({
          KIMI_CODE_HOME: first.home,
          KIMI_CODE_NO_AUTO_UPDATE: "1",
        });
      }
      expect(yield* (yield* FileSystem.FileSystem).exists(second.home)).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("KimiDriver", () => {
  it("registers a disabled, multi-instance Kimi driver", () => {
    expect(KimiDriver.driverKind).toBe("kimi");
    expect(KimiDriver.metadata).toEqual({
      displayName: "Kimi",
      supportsMultipleInstances: true,
    });
    expect(KimiDriver.defaultConfig()).toEqual({
      enabled: false,
      binaryPath: "kimi",
      homePath: "",
      customModels: [],
    });
    expect(BUILT_IN_DRIVERS.map((driver) => driver.driverKind)).toContain("kimi");
  });

  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("maintenance ownership", (it) => {
    it.effect("keeps missing and custom installations manual", () =>
      Effect.gen(function* () {
        const missing = yield* KIMI_MAINTENANCE_RESOLVER.resolve(null);
        expect(missing.packageName).toBe("@moonshot-ai/kimi-code");
        expect(missing.update).toBeNull();

        const custom = yield* KIMI_MAINTENANCE_RESOLVER.resolve(
          maintenanceContext({
            binaryPath: "/opt/custom/kimi",
            resolvedCommandPath: "/opt/custom/kimi",
            realCommandPath: "/opt/custom/kimi",
          }),
        );
        expect(custom.packageName).toBe("@moonshot-ai/kimi-code");
        expect(custom.update).toBeNull();
      }),
    );

    it.effect("updates an npm-owned installation through its proven prefix", () =>
      Effect.gen(function* () {
        const npmGlobal = yield* KIMI_MAINTENANCE_RESOLVER.resolve(
          maintenanceContext({
            resolvedCommandPath: "/usr/local/bin/kimi",
            realCommandPath: "/usr/local/lib/node_modules/@moonshot-ai/kimi-code/bin/kimi.js",
          }),
        );
        expect(npmGlobal.update?.command).toBe(
          "npm install -g --prefix /usr/local --allow-scripts=@moonshot-ai/kimi-code @moonshot-ai/kimi-code@latest",
        );
      }),
    );

    it.effect("updates a native macOS or Linux installation with `kimi upgrade`", () =>
      Effect.gen(function* () {
        for (const platform of ["darwin", "linux"] as const) {
          const native = yield* KIMI_MAINTENANCE_RESOLVER.resolve(
            maintenanceContext({
              platform,
              resolvedCommandPath: "/home/user/.kimi-code/bin/kimi",
              realCommandPath: "/home/user/.kimi-code/bin/kimi",
            }),
          );
          expect(native.update?.command).toBe("/home/user/.kimi-code/bin/kimi upgrade");
          expect(native.update?.lockKey).toBe("kimi-native");
        }
      }),
    );

    it.effect("keeps a native Windows install manual instead of offering a no-op update", () =>
      Effect.gen(function* () {
        const native = yield* KIMI_MAINTENANCE_RESOLVER.resolve(
          maintenanceContext({
            platform: "win32",
            resolvedCommandPath: "C:\\Users\\user\\.kimi-code\\bin\\kimi.exe",
            realCommandPath: "C:\\Users\\user\\.kimi-code\\bin\\kimi.exe",
          }),
        );
        expect(native.update).toBeNull();

        const viaShim = yield* KIMI_MAINTENANCE_RESOLVER.resolve(
          maintenanceContext({
            platform: "win32",
            resolvedCommandPath:
              "C:\\Users\\user\\AppData\\Local\\Microsoft\\WinGet\\Links\\kimi.exe",
            realCommandPath: "C:\\Users\\user\\.kimi-code\\bin\\kimi.exe",
          }),
        );
        expect(viaShim.update).toBeNull();
      }),
    );

    it.effect("updates a WinGet-managed install with `winget upgrade`", () =>
      Effect.gen(function* () {
        const viaLinksShim = yield* KIMI_MAINTENANCE_RESOLVER.resolve(
          maintenanceContext({
            platform: "win32",
            resolvedCommandPath:
              "C:\\Users\\user\\AppData\\Local\\Microsoft\\WinGet\\Links\\kimi.exe",
            realCommandPath:
              "C:\\Users\\user\\AppData\\Local\\Microsoft\\WinGet\\Packages\\MoonshotAI.KimiCodeCLI_Microsoft.Winget.Source_8wekyb3d8bbwe\\kimi.exe",
          }),
        );
        expect(viaLinksShim.update?.executable).toBe("winget");
        expect(viaLinksShim.update?.args).toContain("MoonshotAI.KimiCodeCLI");
        expect(viaLinksShim.update?.lockKey).toBe("winget");
      }),
    );

    it.effect("recognizes a Windows npm shim only when its package manifest exists", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const prefix = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-kimi-npm-" });
          const packageDirectory = path.join(prefix, "node_modules", "@moonshot-ai", "kimi-code");
          yield* fileSystem.makeDirectory(packageDirectory, { recursive: true });
          yield* fileSystem.writeFileString(path.join(packageDirectory, "package.json"), "{}");

          const npmGlobal = yield* KIMI_MAINTENANCE_RESOLVER.resolve(
            maintenanceContext({
              platform: "win32",
              resolvedCommandPath: path.join(prefix, "kimi.cmd"),
              realCommandPath: path.join(prefix, "kimi.cmd"),
            }),
          );
          expect(npmGlobal.update?.executable).toBe("npm");
          expect(npmGlobal.update?.args).toContain(prefix);
        }),
      ),
    );
  });
});
