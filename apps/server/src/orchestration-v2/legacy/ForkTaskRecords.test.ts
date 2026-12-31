import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { OrchestratorV2 } from "../Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../ProviderAdapterRegistry.ts";
import { ProjectionStoreV2 } from "../ProjectionStore.ts";
import { ProjectionMaintenanceV2 } from "../ProjectionMaintenance.ts";
import { layerWithRegistry } from "../../../testkit/ProviderReplayHarness.ts";
import { LegacyV1ThreadImporter } from "./LegacyV1ThreadImporter.ts";
import { repairForkTaskLinks } from "./ForkTaskLinkRepair.ts";
import { TestLayer, seedThreads, stamp } from "./ForkDataCarryOver.testkit.ts";

const end = "2026-01-01T00:08:00.000Z";
const encodeLegacyTask = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const delivered = "2026-01-01T00:09:00Z";
// The fork's per-task delivery; "failed" was delivered by a build that kept no time.
const deliveries = {
  finished: { state: "delivered", updatedAt: delivered },
  failed: { state: "delivered" },
  cancelled: { state: "skipped", updatedAt: delivered },
  queued: null,
  running: null,
} as const;
const statuses = ["finished", "failed", "cancelled", "queued", "running"] as const;
const runtime = layerWithRegistry(
  { name: "fork-task-records" },
  Layer.mock(ProviderAdapterRegistryV2)({}),
  { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
);

it.effect(
  "imports native task records, preserves rename/archive commands and task records through pruning",
  () =>
    Effect.gen(function* () {
      yield* seedThreads([["root", null], ...statuses.map((status) => [status, "root"] as const)]);
      const sql = yield* SqlClient.SqlClient;
      for (const status of statuses) {
        const task = {
          title: status,
          prompt: `Do ${status}`,
          createdBy: "agent",
          status,
          requestedAt: stamp,
          startedAt: stamp,
          finishedAt: status === "queued" || status === "running" ? null : end,
          result: status === "finished" ? { summary: "Result", completedAt: end } : null,
          delivery: deliveries[status],
        };
        yield* sql`UPDATE projection_threads SET task_json = ${yield* encodeLegacyTask(task)}, updated_at = ${end} WHERE thread_id = ${status}`;
      }
      const importer = yield* LegacyV1ThreadImporter;
      yield* importer.reconcileShells;
      yield* repairForkTaskLinks();
      yield* importer.importPendingTranscripts;
      const projections = yield* ProjectionStoreV2;
      const parent = yield* projections.getThreadProjection(ThreadId.make("root"));
      assert.lengthOf(parent.subagents, 5);
      for (const status of statuses) {
        const task = parent.subagents.find((entry) => entry.childThreadId === status)!;
        assert.equal(
          task.status,
          status === "finished" ? "completed" : status === "failed" ? "failed" : "cancelled",
        );
        assert.equal(task.origin, "app_owned");
        assert.equal(task.prompt, `Do ${status}`);
        assert.equal(DateTime.formatIso(task.completedAt!), end);
        assert.equal(
          task.completionDelivery?.state,
          deliveries[status]?.state === "delivered" ? "delivered" : "disposed",
        );
        // Same ISO form V2's delegation writes; no time is invented where the fork had none.
        assert.equal(
          task.completionDelivery?.deliveredAt,
          status === "finished" ? "2026-01-01T00:09:00.000Z" : undefined,
        );
        assert.isNull(task.runId);
        assert.isTrue(parent.nodes.some((node) => node.id === task.parentNodeId));
        assert.isTrue(
          parent.turnItems.some((item) => item.type === "subagent" && item.subagentId === task.id),
        );
      }
      const orchestrator = yield* OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename-import"),
        threadId: ThreadId.make("finished"),
        title: "Renamed in V2",
      });
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-import"),
        threadId: ThreadId.make("finished"),
      });
      yield* repairForkTaskLinks();
      const maintenance = yield* ProjectionMaintenanceV2;
      yield* maintenance.pruneEventStore();
      yield* TestClock.adjust("1 day");
      assert.isAbove((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
      assert.deepEqual(
        (yield* projections.getThreadProjection(ThreadId.make("root"))).subagents,
        parent.subagents,
      );
      const child = yield* projections.getThread(ThreadId.make("finished"));
      assert.equal(child.title, "Renamed in V2");
      assert.isNotNull(child.archivedAt);
      assert.equal(child.lineage.parentThreadId, "root");
      assert.deepEqual(yield* repairForkTaskLinks(), { repairedThreadCount: 0 });
    }).pipe(Effect.provide(Layer.mergeAll(TestLayer, runtime))),
);
