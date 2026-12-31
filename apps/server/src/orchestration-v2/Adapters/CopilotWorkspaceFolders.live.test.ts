import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import { makeAcpRegistryAdapter } from "@t3tools/provider-acp-registry/testing";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

const environment = { ...process.env };
const binary = environment.T3_COPILOT_LIVE_BINARY;
const model = environment.T3_COPILOT_LIVE_MODEL ?? "auto";
const quote = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const decodeSettings = Schema.decodeUnknownEffect(AcpRegistrySettings);
const liveLayer = AcpRegistrySupport.layerFromHost.pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provideMerge(AdapterHarness.testLayer()),
);

// Opt in with T3_COPILOT_WORKSPACE_FOLDERS_LIVE=1 on a machine signed in to Copilot. Without
// T3_COPILOT_LIVE_BINARY (a file named `copilot`) it runs the ACP registry's build.
describe.runIf(environment.T3_COPILOT_WORKSPACE_FOLDERS_LIVE === "1")(
  "Copilot workspace folders live",
  () => {
    it.live(
      "reads and edits extra folders after start, a folder change, resume and a new session",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-copilot-folders-live-" });
          const primary = path.join(root, "primary");
          const second = path.join(root, "second folder");
          const third = path.join(root, "third");
          for (const folder of [primary, second, third]) yield* fs.makeDirectory(folder);
          const adapter = yield* makeAcpRegistryAdapter({
            instanceId: ProviderInstanceId.make("copilot-live"),
            settings: yield* decodeSettings(
              binary
                ? { source: "local", commandPath: binary, commandArgs: ["--acp"] }
                : { agentId: "github-copilot-cli" },
            ),
            environment,
            selfInvocation: yield* resolveSelfInvocation(),
          });
          const threadId = ThreadId.make("thread:copilot-folders-live");
          const open = (
            stage: string,
            folders: ReadonlyArray<string>,
            options: AdapterHarness.OpenHarnessOptions = {},
          ) =>
            AdapterHarness.open(adapter, {
              threadId,
              providerSessionId: ProviderSessionId.make(`session:copilot-folders-live:${stage}`),
              cwd: primary,
              model,
              runtimeMode: "auto-accept-edits",
              runtimePolicy: { additionalDirectories: folders },
              ...options,
            });
          const edit = Effect.fn("CopilotWorkspaceFoldersLive.edit")(function* (
            stage: string,
            harness: AdapterHarness.AdapterHarness,
            thread: AdapterHarness.ThreadHandle,
            folder: string,
            folders: ReadonlyArray<string>,
          ) {
            const file = path.join(folder, `${stage}.txt`);
            const initial = `COPILOT_EXTRA_${yield* randomUuidV4}`;
            yield* fs.writeFileString(file, initial);
            const turn = yield* thread.startTurn(
              `Read ${quote(file)} with your file viewing tool, then use your file editing tool to append _DONE to its exact existing contents. Do not add a newline. Do not use shell commands, tasks or other files.`,
              { runtimePolicy: { additionalDirectories: folders } },
            );
            const event = yield* harness.awaitMatchingEvent(
              (candidate) =>
                (candidate.type === "turn.terminal" && candidate.runOrdinal === turn.runOrdinal) ||
                (candidate.type === "runtime_request.updated" &&
                  candidate.runtimeRequest.status === "pending"),
              stage,
            );
            assert.equal(
              event.type,
              "turn.terminal",
              `${stage}: Copilot asked for approval.\n${harness.formatEventLog()}`,
            );
            if (event.type === "turn.terminal") {
              assert.equal(event.status, "completed", `${stage}\n${harness.formatEventLog()}`);
            }
            assert.equal(
              (yield* fs.readFileString(file)).trimEnd(),
              `${initial}_DONE`,
              `${stage}\n${harness.formatEventLog()}`,
            );
            yield* Effect.logInfo(`PASS ${stage}`);
          });

          const source = yield* Effect.scoped(
            Effect.gen(function* () {
              const harness = yield* open("start", [second]);
              const thread = yield* harness.ensureThread();
              yield* edit("start", harness, thread, second, [second]);
              yield* edit("folder-change", harness, thread, third, [second, third]);
              return thread.currentProviderThread();
            }),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const nativeId = source.nativeThreadRef?.nativeId;
              assert.isString(nativeId);
              const harness = yield* open("resume", [second, third], {
                initialNativeThreadId: nativeId!,
              });
              const thread = yield* harness.ensureThread({ existingProviderThread: source });
              assert.equal(
                thread.currentProviderThread().nativeThreadRef?.nativeId,
                nativeId,
                "Copilot opened a new session instead of resuming.",
              );
              yield* edit("resume", harness, thread, third, [second, third]);
            }),
          );
          // Copilot has no native fork: T3 forks it into a new session with the history handed over.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const harness = yield* open("fork", [second, third], {
                threadId: ThreadId.make("thread:copilot-folders-live:fork"),
              });
              yield* edit("fork", harness, yield* harness.ensureThread(), second, [second, third]);
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(liveLayer)),
      { timeout: 600_000 },
    );
  },
);
