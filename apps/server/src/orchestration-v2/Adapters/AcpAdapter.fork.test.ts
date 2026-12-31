import { assert, it } from "@effect/vitest";
import { CheckpointId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { AcpProviderCapabilities, makeAcpAdapter } from "@t3tools/provider-acp/server/adapter";
import { makeFakeAcpRuntime, type FakeAcpRuntimeOptions } from "@t3tools/provider-acp/testing";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

const open = Effect.fnUntraced(function* (
  onPrompt: NonNullable<FakeAcpRuntimeOptions["onPrompt"]>,
) {
  const fake = yield* makeFakeAcpRuntime({ onPrompt });
  const adapter = yield* makeAcpAdapter({
    instanceId: ProviderInstanceId.make("acp-tool-progress"),
    selfInvocation: yield* resolveSelfInvocation(),
    flavor: {
      driver: ProviderDriverKind.make("acp-tool-progress"),
      capabilities: AcpProviderCapabilities,
      makeRuntime: (input) => Effect.succeed(fake.attach(input)),
      extractSubagentUpdate: (tool) =>
        tool.toolCallId === "child"
          ? {
              nativeTaskId: "child",
              childSessionId: "child",
              prompt: "Run the tool",
              title: null,
              model: null,
              status: "running",
              result: null,
            }
          : undefined,
    },
  });
  return yield* AdapterHarness.open(adapter);
});

it.layer(AdapterHarness.testLayer())("ACP tool progress", (it) => {
  it.effect.each(["root", "child"] as const)(
    "coalesces %s tool floods before projection and retains secret-safe completion",
    (route) =>
      Effect.gen(function* () {
        const h = yield* open(
          Effect.fnUntraced(function* (_payload, _options, agent) {
            const target = route === "root" ? agent.sessionId : "child";
            if (route === "child") {
              yield* agent.emitSessionUpdate({
                sessionUpdate: "tool_call",
                toolCallId: "child",
                title: "Start a child",
                status: "inProgress",
              });
            }
            yield* agent.emitSessionUpdate(
              {
                sessionUpdate: "tool_call",
                toolCallId: "flood",
                title: "custom tool",
                kind: "other",
                status: "inProgress",
                rawInput: { apiKey: "private-input-key", command: "identity" },
              },
              target,
            );
            for (let update = 0; update < 5_000; update++) {
              yield* agent.emitSessionUpdate(
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "flood",
                  status: "inProgress",
                  rawOutput: { result: String(update), token: "private-output-token" },
                },
                target,
              );
            }
            yield* agent.emitSessionUpdate(
              {
                sessionUpdate: "tool_call_update",
                toolCallId: "flood",
                status: "completed",
                rawOutput: { result: "final result", token: "private-output-token" },
              },
              target,
            );
            return { stopReason: "end_turn" } as const;
          }),
        );
        const thread = yield* h.ensureThread();
        const turn = yield* thread.startTurn("Run the tool");
        yield* turn.awaitTerminal();
        const tools = h
          .eventsOf("turn_item.updated")
          .map(({ turnItem }) => turnItem)
          .filter((item) => item.type === "dynamic_tool")
          .filter((item) => item.title === "custom tool");
        assert.deepEqual(
          tools.map((item) => item.status),
          ["running", "running", "completed"],
        );
        assert.deepEqual(tools[0]?.input, { apiKey: "[REDACTED]", command: "identity" });
        assert.isTrue(tools[0]?.output == null);
        assert.deepEqual(tools[1]?.output, { result: "4999", token: "[REDACTED]" });
        assert.deepEqual(tools[2]?.input, tools[0]?.input);
        assert.deepEqual(tools[2]?.output, { result: "final result", token: "[REDACTED]" });
        const serialized = JSON.stringify(h.events());
        assert.notInclude(serialized, "private-input-key");
        assert.notInclude(serialized, "private-output-token");
      }),
  );

  it.effect.each(["timer", "settlement"] as const)(
    "keeps one assistant reply when held progress flushes on %s",
    (flush) =>
      Effect.gen(function* () {
        const firstChunk = yield* Deferred.make<void>();
        const continueText = yield* Deferred.make<void>();
        const h = yield* open(
          Effect.fnUntraced(function* (_payload, _options, agent) {
            yield* agent.emitSessionUpdate({
              sessionUpdate: "tool_call",
              toolCallId: "held",
              kind: "execute",
              status: "inProgress",
              title: "First progress",
              rawInput: { command: "long command" },
              rawOutput: "initial progress",
            });
            yield* agent.emitSessionUpdate({
              sessionUpdate: "tool_call_update",
              toolCallId: "held",
              status: "inProgress",
              title: "Held progress",
              rawOutput: "old output ".repeat(3_000) + "\nlatest progress",
            });
            yield* agent.emitText("Hello ");
            yield* Deferred.succeed(firstChunk, undefined);
            yield* Deferred.await(continueText);
            yield* agent.emitText("world.");
            if (flush === "timer") {
              yield* agent.emitSessionUpdate({
                sessionUpdate: "tool_call_update",
                toolCallId: "held",
                status: "completed",
                rawOutput: "done",
              });
            }
            return { stopReason: "end_turn" } as const;
          }),
        );
        const thread = yield* h.ensureThread();
        const turn = yield* thread.startTurn("Run the tool");
        yield* Deferred.await(firstChunk);
        if (flush === "timer") {
          yield* TestClock.adjust("100 millis");
          yield* h.awaitEventOf(
            "turn_item.updated",
            ({ turnItem }) => turnItem.title === "Held progress" && turnItem.status === "running",
          );
        }
        yield* Deferred.succeed(continueText, undefined);
        yield* turn.awaitTerminal();
        const items = h.eventsOf("turn_item.updated").map(({ turnItem }) => turnItem);
        const replies = items.filter((item) => item.type === "assistant_message");
        assert.equal(new Set(replies.map((item) => item.id)).size, 1);
        assert.equal(replies.at(-1)?.text, "Hello world.");
        assert.equal(replies.at(-1)?.status, "completed");
        const tools = items.filter((item) => item.type === "command_execution");
        assert.equal(tools[0]?.output, "initial progress");
        const held = tools.find(
          (item) => item.title === "Held progress" && item.status === "running",
        );
        assert.include(held?.output ?? "", "latest progress");
        assert.isAtMost(Buffer.byteLength(JSON.stringify(held?.output)), 16 * 1024);
        if (flush === "timer") assert.equal(tools.at(-1)?.output, "done");
      }),
  );
});

it.layer(AdapterHarness.testLayer())("ACP workspace session lifecycle", (it) => {
  it.effect("replaces roots on turn activation, resume, fork and rollback", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const fixture = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const runtimeInputs: ReadonlyArray<string>[] = [];
      const requests: AcpSessionRuntime.AcpSessionRequestLogEvent[] = [];
      const folderA = path.join(cwd, "a");
      const folderB = path.join(cwd, "b");
      const workspace = (extraRoots: ReadonlyArray<string>) => ({
        extraRoots,
        folders: extraRoots.map((root) => ({
          path: root,
          name: path.basename(root),
          isGitRepository: false,
        })),
      });
      const adapter = yield* makeAcpAdapter({
        instanceId: ProviderInstanceId.make("acp-workspace"),
        selfInvocation: yield* resolveSelfInvocation(),
        nativeLogging: () => ({
          requestLogger: (event) =>
            Effect.sync(() => {
              requests.push(event);
            }),
        }),
        flavor: {
          driver: ProviderDriverKind.make("acp-workspace"),
          capabilities: AcpProviderCapabilities,
          makeRuntime: (input) => {
            runtimeInputs.push(input.extraRoots ?? []);
            return AcpSessionRuntime.make({
              ...input,
              spawn: {
                command: process.execPath,
                args: [fixture],
                env: { T3_ACP_SESSION_LIFECYCLE: "1" },
              },
            });
          },
        },
      });
      const h = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "default",
        runtimePolicy: { workspace: workspace([folderA, folderB]) },
      });
      const thread = yield* h.ensureThread();
      const first = yield* thread.startTurn("Use the workspace folders");
      yield* first.awaitTerminal();
      const next = yield* thread.startTurn("Use the primary folder", {
        runtimePolicy: { workspace: workspace([]) },
      });
      yield* next.awaitTerminal();
      assert.deepEqual(h.session.providerSession.additionalDirectories, []);
      yield* thread.resume({
        runtimePolicy: { workspace: workspace([folderB]) },
      });
      const childId = ThreadId.make("acp-workspace-child");
      const forked = yield* thread.fork({
        targetThreadId: childId,
        runtimePolicy: { workspace: workspace([folderA]) },
      });
      const rolledBack = yield* h.session.rollbackThread({
        providerThread: forked,
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("acp-workspace-checkpoint"),
          appRunOrdinal: 0,
        },
      });
      assert.isNull(rolledBack.providerThread.nativeThreadRef);
      yield* h.ensureThread({
        threadId: childId,
        existingProviderThread: rolledBack.providerThread,
        runtimePolicy: { workspace: workspace([folderA]) },
      });
      assert.deepEqual(runtimeInputs, [[folderA, folderB], [folderA]]);
      const activations = requests.filter(
        (event) =>
          event.status === "started" &&
          ["session/new", "session/load", "session/fork"].includes(event.method),
      );
      assert.deepEqual(
        activations.map((event) => event.method),
        ["session/new", "session/load", "session/load", "session/fork", "session/new"],
      );
      assert.deepEqual(
        activations.map(
          (event) =>
            (event.payload as { additionalDirectories: ReadonlyArray<string> })
              .additionalDirectories,
        ),
        [[folderA, folderB], [], [folderB], [folderA], [folderA]],
      );
      const prompts = requests.filter(
        (event) => event.status === "started" && event.method === "session/prompt",
      );
      assert.include(JSON.stringify(prompts[0]?.payload), "<workspace_folders>");
      assert.notInclude(JSON.stringify(prompts[1]?.payload), "<workspace_folders>");
    }),
  );

  it.effect("replaces the process when folders fixed at launch change", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const fixture = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const launches: ReadonlyArray<string>[] = [];
      const loads: string[] = [];
      const adapter = yield* makeAcpAdapter({
        instanceId: ProviderInstanceId.make("acp-launch-folders"),
        selfInvocation: yield* resolveSelfInvocation(),
        nativeLogging: () => ({
          requestLogger: (event) =>
            Effect.sync(() => {
              if (event.status === "started" && event.method === "session/load") {
                loads.push(event.method);
              }
            }),
        }),
        flavor: {
          driver: ProviderDriverKind.make("acp-launch-folders"),
          capabilities: AcpProviderCapabilities,
          workspaceDirectoriesAtLaunch: true,
          makeRuntime: (input) => {
            launches.push(input.extraRoots ?? []);
            return AcpSessionRuntime.make({
              ...input,
              spawn: {
                command: process.execPath,
                args: [fixture],
                env: { T3_ACP_SESSION_LIFECYCLE: "1" },
              },
            });
          },
        },
      });
      const folders = (...names: ReadonlyArray<string>) => ({
        additionalDirectories: names.map((name) => path.join(cwd, name)),
      });
      const h = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "default",
        runtimePolicy: folders("a"),
      });
      const thread = yield* h.ensureThread();
      yield* thread.turn("Use the first folder");
      yield* thread.turn("Same folders");
      assert.lengthOf(launches, 1);
      yield* thread.turn("Use both folders", { runtimePolicy: folders("a", "b") });
      yield* thread.resume({ runtimePolicy: folders("b") });
      assert.deepEqual(
        launches,
        [folders("a"), folders("a", "b"), folders("b")].map((f) => f.additionalDirectories),
      );
      // Each new process continues the conversation instead of starting over.
      assert.lengthOf(loads, 2);
    }),
  );
});
