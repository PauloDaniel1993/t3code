import * as Orchestrator from "../Orchestrator.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import { ServerConfig, layerTest as configLayer } from "../../config.ts";
import { ServerRuntimeStartup, layerWithOptions } from "../../serverRuntimeStartup.ts";

import { ServerLifecycleEvents } from "../../serverLifecycleEvents.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import * as DirectEndpoints from "../../environment/DirectEndpoints.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import { ServiceLauncherClient } from "../../cloud/serviceLauncherClient.ts";
import { Keybindings } from "../../keybindings.ts";
import { AgentAwarenessRelay } from "../../relay/AgentAwarenessRelay.ts";
import { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import { ExternalLauncher } from "../../process/externalLauncher.ts";
import { EnvironmentAuth } from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { AnalyticsService } from "../../telemetry/AnalyticsService.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { ThreadLaunchService } from "../ThreadLaunchService.ts";
import { ThreadManagementService } from "../ThreadManagementService.ts";
import { OrchestrationEffectWorkerV2 } from "../EffectWorker.ts";
import { ProviderSessionManagerV2 } from "../ProviderSessionManager.ts";
import { ProviderRuntimeRecoveryService } from "../ProviderRuntimeRecoveryService.ts";
import { ProjectionStoreV2 } from "../ProjectionStore.ts";
import { LegacyV1ThreadImporter } from "./LegacyV1ThreadImporter.ts";
import { TestLayer, seedThreads, seedUnpatchedImport, stamp } from "./ForkDataCarryOver.testkit.ts";

const summary = {
  terminalizedRuns: 0,
  stoppedSessions: 0,
  closedRequests: 0,
  retiredEffects: 0,
  requeuedEffects: 0,
};
const environment = Schema.decodeSync(ExecutionEnvironmentDescriptor)({
  environmentId: "test",
  label: "Test",
  platform: { os: "windows", arch: "x64" },
  serverVersion: "test",
  capabilities: {},
});

// Use the actual startup service, including command admission, project decoding
// and background hydration. Only unrelated host/provider side effects are mocked.
const hostLayer = Layer.mergeAll(
  Layer.mock(Orchestrator.OrchestratorV2)({ recoverDelegatedTasks: Effect.void }),
  Layer.mock(Keybindings)({ start: Effect.void }),
  ServerSettings.layerTest(),
  Layer.mock(DirectEndpoints.DirectEndpoints)({}),
  Layer.mock(ServerEnvironment)({ getDescriptor: Effect.succeed(environment) }),
  Layer.mock(ServiceLauncherClient)({
    managed: false,
    protocol: undefined,
    prepareTrial: () => Effect.undefined,
  }),
  Layer.mock(DeviceService.DeviceService)({ stopLocalHelpers: Effect.void }),
  Layer.mock(AgentAwarenessRelay)({ start: () => Effect.void }),
  Layer.mock(ProviderSessionManagerV2)({ shutdown: Effect.void }),
  Layer.mock(OrchestrationEffectWorkerV2)({ runOnce: () => Effect.never }),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(ExternalLauncher)({}),
  Layer.mock(EnvironmentAuth)({}),
  Layer.mock(AnalyticsService)({}),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({ shouldRunHostWork: Effect.succeed(true) }),
  Layer.mock(ProjectService)({ watchWorkspaceFiles: Effect.void }),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "unused",
    relocateScratchProject: Effect.void,
  }),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(HttpServer.HttpServer)({
    address: NetAddress.inetAddressUnsafe(NetAddress.ipv4Loopback, 0),
  }),
);

const databaseLayer = Layer.mergeAll(
  TestLayer,
  configLayer(process.cwd(), { prefix: "t3-fork-startup-" }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

/** The real startup service; `hydration` resolves when background import completes. */
const startupLayer = (
  config: ServerConfig["Service"],
  recover: ProviderRuntimeRecoveryService["Service"]["recover"],
  hydration: Deferred.Deferred<void>,
) =>
  layerWithOptions().pipe(
    Layer.provide(hostLayer),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerConfig, { ...config, mode: "desktop", noBrowser: true }),
        Layer.mock(ProviderRuntimeRecoveryService)({
          recover,
          prepareForShutdown: Effect.void,
          reconcile: () => Effect.succeed(summary),
        }),
        Layer.mock(ServerLifecycleEvents)({
          publish: (event) =>
            Effect.gen(function* () {
              if (event.type === "legacyThreadMigration" && event.payload.status === "complete")
                yield* Deferred.succeed(hydration, undefined);
              return { ...event, sequence: 1 };
            }),
        }),
      ),
    ),
  );

it.effect.each([
  "none",
  "orphan",
  "cycle",
  "bad-message",
  "shell-unpatched",
  "partial-unpatched",
  "complete-unpatched",
] as const)("real startup %s: repair precedes recovery and command admission", (failure) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStoreV2;
    const hydration = yield* Deferred.make<void>();
    let recovered = false;
    if (failure === "shell-unpatched") yield* seedUnpatchedImport("shell");
    else if (failure === "partial-unpatched") yield* seedUnpatchedImport("partial");
    else if (failure === "complete-unpatched") yield* seedUnpatchedImport("complete");
    else {
      yield* seedThreads([
        ["root", null],
        ["valid", "root"],
        ...(failure === "orphan"
          ? [["broken", "missing"] as const]
          : failure === "cycle"
            ? [["broken", "other"] as const, ["other", "broken"] as const]
            : []),
      ]);
      yield* sql`INSERT INTO projection_thread_messages (message_id, thread_id, role, text, source, is_streaming, created_at, updated_at)
        VALUES ('reasoning', 'valid', 'reasoning', 'thinking', 'provider', 0, ${stamp}, ${stamp})`;
      if (failure === "bad-message")
        yield* sql`INSERT INTO projection_thread_messages (message_id, thread_id, role, text, source, attachments_json, is_streaming, created_at, updated_at)
          VALUES ('bad-message', 'valid', 'user', 'still readable', 'future-source', '{broken', 0, ${stamp}, ${stamp})`;
    }
    const recover = Effect.gen(function* () {
      assert.equal(
        (yield* projections.getThread(ThreadId.make("valid"))).lineage.parentThreadId,
        "root",
      );
      const parent = yield* projections.getThreadProjection(ThreadId.make("root"));
      assert.equal(parent.subagents[0]?.childThreadId, "valid");
      recovered = true;
      return summary;
    }).pipe(Effect.orDie);
    const config = yield* ServerConfig;
    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup;
      yield* startup.markHttpListening;
      if (failure.endsWith("unpatched")) {
        const failed = yield* Effect.flip(startup.awaitCommandReady);
        assert.include(String(failed.cause), "statev2.sqlite");
        assert.isFalse(recovered);
        return;
      }
      yield* startup.awaitCommandReady;
      yield* Deferred.await(hydration);
      assert.isTrue(recovered);
      const projection = yield* projections.getThreadProjection(ThreadId.make("valid"));
      assert.equal(
        projection.turnItems.find((item) => item.type === "reasoning")?.legacyMessageSource,
        "provider",
      );
      assert.deepEqual(
        yield* sql`SELECT thread_id FROM orchestration_v2_legacy_imports WHERE transcript_imported_at IS NULL`,
        [],
      );
      if (failure === "bad-message") {
        assert.equal(projection.messages[0]?.text, "still readable");
        assert.equal(projection.messages[0]?.createdBy, "user");
        assert.deepEqual(projection.messages[0]?.attachments, []);
        assert.deepEqual(
          yield* sql`SELECT field, original_value FROM fork_v1_import_warnings WHERE entity_id = 'bad-message' ORDER BY field`,
          [
            { field: "attachments_json", original_value: "{broken" },
            { field: "source", original_value: "future-source" },
          ],
        );
      }
      if (failure === "orphan" || failure === "cycle") {
        assert.equal(
          (yield* projections.getThread(ThreadId.make("broken"))).lineage.parentThreadId,
          null,
        );
        assert.lengthOf(
          yield* sql`SELECT * FROM fork_v1_import_warnings WHERE entity_id = 'broken' AND field = 'parent_thread_id'`,
          1,
        );
      }
    }).pipe(Effect.provide(startupLayer(config, recover, hydration)));
  }).pipe(Effect.provide(databaseLayer), Effect.scoped),
);

it.effect("a background import records the pass, so the second start skips the check", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const config = yield* ServerConfig;
    yield* seedThreads([["root", null]]);
    yield* sql`INSERT INTO projection_thread_messages (message_id, thread_id, role, text, source, is_streaming, created_at, updated_at)
      VALUES ('reasoning', 'root', 'reasoning', 'thinking', 'provider', 0, ${stamp}, ${stamp})`;
    const start = (awaitHydration: boolean) =>
      Effect.gen(function* () {
        const hydration = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const startup = yield* ServerRuntimeStartup;
          yield* startup.markHttpListening;
          yield* startup.awaitCommandReady;
          if (awaitHydration) yield* Deferred.await(hydration);
        }).pipe(Effect.provide(startupLayer(config, Effect.succeed(summary), hydration)));
      });
    // First start: nothing is imported when the check runs; hydration finishes in the background.
    yield* start(true);
    assert.lengthOf(yield* sql`SELECT 1 FROM fork_v1_import_state`, 1);
    // A scan would now warn about this event; the second start reads the marker instead.
    yield* sql`DELETE FROM orchestration_events WHERE event_id = 'migration:v1:turn-item:reasoning'`;
    yield* start(false);
    assert.lengthOf(yield* sql`SELECT 1 FROM fork_v1_import_warnings`, 0);
  }).pipe(Effect.provide(databaseLayer), Effect.scoped),
);

/**
 * `root` and `second` need the shell repair; `bad`'s pending preview is either
 * malformed JSON or stale with its rewrite rejected by the database. With a
 * damage, an unpatched build imports the shells first, as in
 * ForkShellPreviewRepair.test.ts; without one, this is the fresh import.
 */
const seedDamagedPreview = (damage: "malformed" | "write" | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedThreads([
      ["root", null],
      ["bad", null],
      ["second", null],
    ]);
    for (const [id, thread, role, source] of [
      ["1-u", "root", "user", null],
      ["2-r", "root", "reasoning", null],
      ["3-a", "root", "assistant", "provider"],
      ["4-u", "root", "user", null],
      ["5-r", "root", "reasoning", null],
      ["6-a", "root", "assistant", null],
      ["b1-u", "bad", "user", null],
      ["b2-r", "bad", "reasoning", null],
      ["b3-a", "bad", "assistant", null],
      ["s1-u", "second", "user", null],
      ["s2-r", "second", "reasoning", null],
      ["s3-a", "second", "assistant", null],
    ] as const) {
      yield* sql`INSERT INTO projection_thread_messages
        (message_id, thread_id, role, source, text, is_streaming, created_at, updated_at)
        VALUES (${id}, ${thread}, ${damage !== null && role === "reasoning" ? "system" : role},
          ${source}, ${id}, 0, ${stamp}, ${stamp})`;
    }
    if (damage === null) return;
    yield* (yield* LegacyV1ThreadImporter).reconcileShells;
    yield* sql`UPDATE projection_thread_messages SET role = 'reasoning' WHERE role = 'system'`;
    yield* sql`DELETE FROM fork_v1_import_state`;
    if (damage === "malformed") {
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = '{' WHERE message_id = 'b3-a'`;
    } else {
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.text', 'stale') WHERE message_id = 'b3-a'`;
      yield* sql`CREATE TRIGGER reject_bad_repair BEFORE INSERT ON orchestration_events
        WHEN NEW.event_id LIKE 'migration:v1:%:b3-a:fork-shell-repair'
        BEGIN SELECT RAISE(ABORT, 'rejected repair write'); END`;
    }
  });

const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

/** Every healthy thread's projected items, messages and positions, by identity. */
const healthyThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const payloads = (rows: ReadonlyArray<{ id: string; payload_json: string }>) =>
    rows.map((row) => [row.id, parseJson(row.payload_json)]);
  return {
    items: payloads(
      yield* sql<{ id: string; payload_json: string }>`SELECT turn_item_id AS id, payload_json
        FROM orchestration_v2_projection_turn_items WHERE thread_id <> 'bad' ORDER BY id`,
    ),
    messages: payloads(
      yield* sql<{ id: string; payload_json: string }>`SELECT message_id AS id, payload_json
        FROM orchestration_v2_projection_messages WHERE thread_id <> 'bad' ORDER BY id`,
    ),
    positions:
      yield* sql`SELECT thread_id, turn_item_id, ordinal FROM orchestration_v2_turn_item_positions
      WHERE thread_id <> 'bad' ORDER BY thread_id, ordinal`,
    imported: yield* sql`SELECT thread_id FROM orchestration_v2_legacy_imports
      WHERE thread_id <> 'bad' AND (transcript_imported_at IS NULL OR last_error IS NOT NULL)`,
  };
});

const startWithDamagedPreview = (damage: "malformed" | "write" | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const config = yield* ServerConfig;
    const hydration = yield* Deferred.make<void>();
    yield* seedDamagedPreview(damage);
    yield* Effect.gen(function* () {
      const startup = yield* ServerRuntimeStartup;
      yield* startup.markHttpListening;
      yield* startup.awaitCommandReady;
      yield* Deferred.await(hydration);
    }).pipe(Effect.provide(startupLayer(config, Effect.succeed(summary), hydration)));
    return {
      healthy: yield* healthyThreads,
      failures: yield* sql<{ entity_id: string; original_value: string }>`
        SELECT entity_id, original_value FROM fork_v1_import_warnings
        WHERE field = 'shell_preview_repair_failed'`,
    };
  }).pipe(Effect.provide(databaseLayer), Effect.scoped);

it.effect.each(["malformed", "write"] as const)(
  "real startup isolates a %s preview repair to its own thread",
  (damage) =>
    Effect.gen(function* () {
      const expected = yield* startWithDamagedPreview(null);
      const actual = yield* startWithDamagedPreview(damage);
      assert.deepStrictEqual(actual.healthy.imported, []);
      assert.deepStrictEqual(actual.healthy, expected.healthy);
      assert.deepStrictEqual(
        actual.failures.map((failure) => failure.entity_id),
        ["bad"],
      );
      assert.include(
        actual.failures[0]!.original_value,
        damage === "malformed" ? "item b3-a is not valid JSON" : "EventSinkWriteError",
      );
    }),
);
