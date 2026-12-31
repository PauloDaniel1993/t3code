import * as PortScanner from "../../preview/PortScanner.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Digest from "effect/crypto/Digest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  ProviderAdapterRuntimePolicy,
  type ProviderAdapterEvent,
  type ProviderAdapterSessionRuntime,
  type ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { ServerConfig } from "../../config.ts";
import * as CodexSampleUsage from "../../usage/CodexSampleUsage.ts";
import * as CodexAdapter from "./CodexAdapter.ts";
import * as CodexAdapterSupport from "./CodexAdapterSupport.ts";
import { makeReplayServerConfig } from "../../../testkit/ProviderReplayHarness.ts";
import * as ServerSettings from "../../serverSettings.ts";

const environment = { ...process.env };
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: environment.T3_CODEX_WORKSPACE_FOLDERS_MODEL ?? "gpt-6.1-sol",
  options: [{ id: "reasoningEffort", value: "low" }],
} satisfies ModelSelection;
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const encodePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const liveLayer = Layer.mergeAll(
  ServerSettings.layerTest(),
  McpProviderSessions.layer,
  IdAllocator.layer,
  CodexAdapterSupport.layerAppServerClientFactory.pipe(
    Layer.provide(PortScanner.layerTest),
    Layer.provide(
      Layer.succeed(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
    ),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

// Opt in with T3_CODEX_WORKSPACE_FOLDERS_LIVE=1. Only auth.json is copied from
// T3_CODEX_WORKSPACE_FOLDERS_AUTH_HOME (default ~/.codex); all writes and native
// session history stay in temporary directories, with no T3 userdata involved.
describe.runIf(environment.T3_CODEX_WORKSPACE_FOLDERS_LIVE === "1")(
  "Codex workspace folders live",
  () => {
    it.live(
      "reads and edits an extra folder after start, process restart/resume and native fork",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-folders-live-" });
          const primary = path.join(root, "primary folder");
          const extra = path.join(root, "extra folder");
          const home = path.join(root, "codex-home");
          const temp = path.join(root, "temp");
          for (const directory of [primary, extra, home, temp]) yield* fs.makeDirectory(directory);
          const authHome =
            environment.T3_CODEX_WORKSPACE_FOLDERS_AUTH_HOME ??
            path.join(yield* HostProcess.HomeDirectory, ".codex");
          yield* fs.copyFile(path.join(authHome, "auth.json"), path.join(home, "auth.json"));
          yield* fs.writeFileString(
            path.join(home, "config.toml"),
            '[windows]\nsandbox = "unelevated"\n',
          );

          const runtimePolicy = ProviderAdapterRuntimePolicy.make({
            runtimeMode: "auto-accept-edits",
            interactionMode: "default",
            cwd: primary,
            additionalDirectories: [extra],
            approvalPolicy: "never",
          });
          const serverConfig = yield* makeReplayServerConfig("workspace-folders-live");
          const adapter = yield* CodexAdapter.makeCodexAdapter({
            digest: yield* Digest.Digest,
            instanceId: modelSelection.instanceId,
            settings: decodeCodexSettings({
              homePath: home,
              binaryPath: environment.T3_CODEX_WORKSPACE_FOLDERS_BINARY ?? "",
            }),
            environment: {
              ...environment,
              // Codex grants the default temp root too; keep that sandbox work isolated.
              TEMP: temp,
              TMP: temp,
              TMPDIR: temp,
              T3CODE_CODEX_LAUNCH_ARGS: "",
            },
            fileSystem: fs,
            idAllocator: yield* IdAllocator.IdAllocatorV2,
            serverConfig,
            sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
              Effect.provide(CodexSampleUsage.layer),
              Effect.provideService(ServerConfig, serverConfig),
            ),
            clientFactory: yield* CodexAdapterSupport.CodexAppServerClientFactory,
          });
          const sourceThreadId = ThreadId.make("thread:codex-workspace-live:source");
          const open = (threadId: ThreadId, scope: Scope.Scope, suffix: string) =>
            adapter
              .openSession({
                threadId,
                providerSessionId: ProviderSessionId.make(
                  `provider-session:codex-workspace-live:${suffix}`,
                ),
                modelSelection,
                runtimePolicy,
              })
              .pipe(Effect.provideService(Scope.Scope, scope));

          const edit = Effect.fn("CodexWorkspaceFoldersLive.edit")(function* (
            runtime: ProviderAdapterSessionRuntime,
            thread: OrchestrationV2ProviderThread,
            threadId: ThreadId,
            ordinal: number,
            phase: string,
            additionalDirectories: ReadonlyArray<string> = runtimePolicy.additionalDirectories ??
              [],
            expectedWritable = true,
          ) {
            const file = path.join(extra, `${phase}.txt`);
            const marker = yield* (yield* SecureRandom.SecureRandom).uuidV4();
            yield* fs.writeFileString(file, `marker=${marker}\n`);
            const now = yield* DateTime.now;
            const messages: Array<string> = [];
            const terminal =
              yield* Deferred.make<Extract<ProviderAdapterEvent, { type: "turn.terminal" }>>();
            yield* runtime.events.pipe(
              Stream.tap((event) =>
                Effect.sync(() => {
                  if (
                    event.type === "turn_item.updated" &&
                    event.turnItem.type === "assistant_message"
                  )
                    messages.push(event.turnItem.text);
                }),
              ),
              Stream.filter(
                (event) => event.type === "turn.terminal" && event.providerThreadId === thread.id,
              ),
              Stream.take(1),
              Stream.runForEach((event) =>
                event.type === "turn.terminal" && event.providerThreadId === thread.id
                  ? Deferred.succeed(terminal, event)
                  : Effect.void,
              ),
              Effect.forkScoped,
            );
            const input: ProviderAdapterTurnInput = {
              appThread: {
                createdBy: "user",
                creationSource: "web",
                id: threadId,
                projectId: ProjectId.make("project:codex-workspace-live"),
                title: "Codex workspace folders live",
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                runtimeMode: runtimePolicy.runtimeMode,
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: thread.id,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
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
              runId: RunId.make(`run:codex-workspace-live:${phase}`),
              runOrdinal: ordinal,
              providerTurnOrdinal: ordinal,
              attemptId: RunAttemptId.make(`attempt:codex-workspace-live:${phase}`),
              rootNodeId: NodeId.make(`node:codex-workspace-live:${phase}`),
              providerThread: thread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make(`message:codex-workspace-live:${phase}`),
                attachments: [],
                text: `Read the existing file ${encodePath(file)} in the extra workspace folder. Extract its marker value, preserve the existing line, and append exactly one line with that marker followed by :${phase}. Use a local file tool to make the edit. Do not request more permissions or change any other file. Then reply done.`,
              },
              modelSelection,
              runtimePolicy: { ...runtimePolicy, additionalDirectories },
            };
            yield* runtime.startTurn(input);
            const result = yield* Deferred.await(terminal);
            assert.equal(result.status, "completed", encodeUnknownJson(result));
            assert.equal(
              (yield* fs.readFileString(file)).replaceAll("\r\n", "\n"),
              expectedWritable ? `marker=${marker}\n${marker}:${phase}\n` : `marker=${marker}\n`,
              messages.join("\n"),
            );
            assert.deepEqual(runtime.providerSession.additionalDirectories, additionalDirectories);
            yield* Console.log(
              `Codex workspace-folder ${phase}: ${expectedWritable ? "read/write passed" : "write correctly denied"}`,
            );
          });

          const initialScope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(initialScope, Exit.void));
          const initial = yield* open(sourceThreadId, initialScope, "start");
          const source = yield* initial.ensureThread({
            threadId: sourceThreadId,
            modelSelection,
            runtimePolicy,
          });
          yield* edit(initial, source, sourceThreadId, 1, "outside-scope", [], false);
          yield* edit(initial, source, sourceThreadId, 2, "start");
          yield* Scope.close(initialScope, Exit.void);

          const resumedScope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(resumedScope, Exit.void));
          const resumed = yield* open(sourceThreadId, resumedScope, "resume");
          const resumedThread = yield* resumed.resumeThread({
            providerThread: source,
            threadId: sourceThreadId,
            modelSelection,
            runtimePolicy,
          });
          yield* edit(resumed, resumedThread, sourceThreadId, 3, "resume");
          const forkThreadId = ThreadId.make("thread:codex-workspace-live:fork");
          const fork = yield* resumed.forkThread({
            sourceProviderThread: resumedThread,
            targetThreadId: forkThreadId,
            modelSelection,
            runtimePolicy,
          });
          yield* edit(resumed, fork, forkThreadId, 1, "fork");
          yield* Scope.close(resumedScope, Exit.void);
        }).pipe(Effect.scoped, Effect.provide(liveLayer)),
      360_000,
    );
  },
);
