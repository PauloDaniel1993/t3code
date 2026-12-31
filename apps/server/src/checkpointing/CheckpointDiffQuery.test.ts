import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationGetTurnDiffResult } from "@t3tools/contracts/checkpointDiff";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointPart,
  OrchestrationV2CheckpointScope,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { VcsProcessExitError, VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { checkpointRefForScopeOrdinal } from "../orchestration-v2/CheckpointService.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionCheckpointContext } from "../orchestration-v2/ProjectionStore.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  checkpointCapturedEvent,
  checkpointScopeCreatedEvent,
  checkpointStoreTestLayer,
  makeCheckpoint,
  makeCheckpointScope,
} from "../../testkit/CheckpointFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointDiffQuery from "./CheckpointDiffQuery.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import { CHECKPOINT_DIFF_MAX_OUTPUT_BYTES } from "../vcs/VcsDriver.ts";
import { CheckpointRefUnavailableError, CheckpointTurnRangeUnavailableError } from "./Errors.ts";

const NOW = DateTime.makeUnsafe("2026-09-08T12:00:00.000Z");
const threadId = ThreadId.make("thread:checkpoint-diff-v2");
const firstRunId = RunId.make("run:checkpoint-diff-v2:1");
const secondRunId = RunId.make("run:checkpoint-diff-v2:2");
const firstScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:1");
const secondScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:2");
const secondRef = CheckpointRef.make("refs/t3/test/second");
function makeProjection(): ProjectionCheckpointContext {
  return {
    runs: [
      { id: firstRunId, ordinal: 1, status: "completed" },
      { id: secondRunId, ordinal: 2, status: "completed" },
    ],
    checkpointScopes: [
      { id: firstScopeId, runId: firstRunId, kind: "root_run", cwd: "/repo" },
      { id: secondScopeId, runId: secondRunId, kind: "root_run", cwd: "/repo" },
    ],
    checkpoints: [
      {
        scopeId: secondScopeId,
        runId: secondRunId,
        ordinalWithinScope: 1,
        appRunOrdinal: 2,
        status: "ready",
        ref: secondRef,
      },
    ],
  };
}

function layerFor(input: {
  readonly projection: Effect.Effect<ProjectionCheckpointContext, OrchestratorProjectionError>;
  readonly diffCheckpoints?: CheckpointStore.CheckpointStore["Service"]["diffCheckpoints"];
  readonly authoredPaths?: ReadonlySet<string>;
}) {
  return CheckpointDiffQuery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (service) => ({
            ...service,
            getCheckpointContext: () => input.projection,
          })),
        ).pipe(Layer.provide(layerProjectionRuntime())),
        checkpointStoreTestLayer({
          diffCheckpoints: input.diffCheckpoints ?? (() => Effect.succeed("diff")),
          listAuthoredPaths: () => Effect.succeed(input.authoredPaths ?? null),
        }),
      ),
    ),
    Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
}

const decodeTurnDiffResult = Schema.decodeEffect(OrchestrationGetTurnDiffResult);

interface SeedCheckpointThreadInput {
  readonly threadId?: ThreadId;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly scopes: ReadonlyArray<OrchestrationV2CheckpointScope>;
  readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
}

const seedCheckpointThread = (input: SeedCheckpointThreadInput) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const tid = input.threadId ?? threadId;
    yield* projections.apply(threadCreatedEvent(`seed:${tid}:thread`, makeThread(tid, NOW)));
    for (const [index, run] of input.runs.entries()) {
      yield* projections.apply(runEvent(`seed:${tid}:run:${index}`, "run.updated", run));
    }
    for (const [index, scope] of input.scopes.entries()) {
      yield* projections.apply(checkpointScopeCreatedEvent(`seed:${tid}:scope:${index}`, scope));
    }
    for (const [index, checkpoint] of input.checkpoints.entries()) {
      yield* projections.apply(
        checkpointCapturedEvent(`seed:${tid}:checkpoint:${index}`, checkpoint),
      );
    }
  });

function layerProjectionRuntime() {
  const databaseLayer = SqlitePersistence.layerMemory;
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-diff-query" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer, runEffectWorker: false },
  );
  return Layer.mergeAll(
    databaseLayer,
    runtimeLayer,
    IdAllocator.layer,
    ThreadManagement.layer.pipe(
      Layer.provide(
        Layer.mergeAll(runtimeLayer, CommandReceiptStore.layer, ServerSettings.layerTest({})),
      ),
      Layer.provide(databaseLayer),
    ),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)));
}

function queryLayer(input: {
  readonly diffCheckpoints?: CheckpointStore.CheckpointStore["Service"]["diffCheckpoints"];
  readonly hasCheckpointRef?: CheckpointStore.CheckpointStore["Service"]["hasCheckpointRef"];
  readonly authoredPaths?: ReadonlySet<string>;
}) {
  const baseLayer = layerProjectionRuntime();
  return Layer.merge(
    baseLayer,
    CheckpointDiffQuery.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          baseLayer,
          checkpointStoreTestLayer({
            diffCheckpoints: input.diffCheckpoints ?? (() => Effect.succeed("diff")),
            ...(input.hasCheckpointRef === undefined
              ? {}
              : { hasCheckpointRef: input.hasCheckpointRef }),
            listAuthoredPaths: () => Effect.succeed(input.authoredPaths ?? null),
          }),
        ),
      ),
    ),
  );
}

function defaultSeed(): SeedCheckpointThreadInput {
  return {
    runs: [
      makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
      makeRun(threadId, secondRunId, NOW, { ordinal: 2, status: "completed" }),
    ],
    scopes: [
      makeCheckpointScope(threadId, firstScopeId, NOW, { runId: firstRunId }),
      makeCheckpointScope(threadId, secondScopeId, NOW, { runId: secondRunId }),
    ],
    checkpoints: [
      makeCheckpoint(threadId, secondScopeId, 1, NOW, {
        runId: secondRunId,
        appRunOrdinal: 2,
        ref: secondRef,
      }),
    ],
  };
}

it.effect("excludes ready checkpoints from rolled-back runs", () => {
  const seed = defaultSeed();
  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      runs: seed.runs.map((run) =>
        run.id === secondRunId ? { ...run, status: "rolled_back" as const } : run,
      ),
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        }),
        ...seed.checkpoints,
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 })
      .pipe(Effect.flip);

    assert.instanceOf(error, CheckpointTurnRangeUnavailableError);
    assert.deepEqual(
      {
        requestedTurnCount: error.requestedTurnCount,
        availableTurnCount: error.availableTurnCount,
      },
      { requestedTurnCount: 2, availableTurnCount: 1 },
    );
  }).pipe(Effect.provide(queryLayer({})));
});

function makeStoppedRunSeed(
  status: "interrupted" | "failed",
  stoppedRunCheckpoint: boolean,
): SeedCheckpointThreadInput {
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const checkpoint = (ordinalWithinScope: number, runId: RunId | null) =>
    makeCheckpoint(threadId, firstScopeId, ordinalWithinScope, NOW, {
      runId,
      appRunOrdinal: runId === null ? null : ordinalWithinScope,
      ref: CheckpointRef.make(`refs/t3/test/ordinal/${ordinalWithinScope}`),
    });
  return {
    runs: [
      makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
      makeRun(threadId, secondRunId, NOW, { ordinal: 2, status }),
      makeRun(threadId, thirdRunId, NOW, { ordinal: 3, status: "completed" }),
    ],
    scopes: [
      makeCheckpointScope(threadId, firstScopeId, NOW, { runId: thirdRunId }),
      makeCheckpointScope(threadId, secondScopeId, NOW, { runId: secondRunId, kind: "tool" }),
    ],
    checkpoints: [
      makeCheckpoint(threadId, secondScopeId, 2, NOW, {
        ref: CheckpointRef.make("refs/t3/test/tool/2"),
      }),
      checkpoint(0, null),
      checkpoint(1, firstRunId),
      checkpoint(2, stoppedRunCheckpoint ? secondRunId : null),
      checkpoint(3, thirdRunId),
    ],
  };
}

it.effect.each([
  { status: "interrupted", stoppedRunCheckpoint: false },
  { status: "interrupted", stoppedRunCheckpoint: true },
  { status: "failed", stoppedRunCheckpoint: true },
] as const)(
  "diffs a run with status $status and the turn after it from their checkpoints (captured: $stoppedRunCheckpoint)",
  ({ status, stoppedRunCheckpoint }) => {
    const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];
    const layer = queryLayer({
      diffCheckpoints: (input) =>
        Effect.sync(() => {
          calls.push(input);
          return "diff --git a/file b/file";
        }),
    });

    return Effect.gen(function* () {
      yield* seedCheckpointThread(makeStoppedRunSeed(status, stoppedRunCheckpoint));
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 2, toTurnCount: 3 });

      assert.strictEqual(result.diff, "diff --git a/file b/file");
      yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 });
      yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
      assert.deepEqual(
        calls.map((input) => ({
          from: input.fromCheckpointRef,
          to: input.toCheckpointRef,
        })),
        [
          { from: "refs/t3/test/ordinal/2", to: "refs/t3/test/ordinal/3" },
          { from: "refs/t3/test/ordinal/1", to: "refs/t3/test/ordinal/3" },
          {
            from: yield* checkpointRefForScopeOrdinal({
              scopeId: firstScopeId,
              ordinalWithinScope: 0,
            }),
            to: "refs/t3/test/ordinal/3",
          },
        ],
      );
      const stoppedTurn = query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
      if (stoppedRunCheckpoint) {
        // The stopped or failed run's own checkpoint makes it a turn with a diff.
        yield* stoppedTurn;
        const stoppedInput = calls.at(-1)!;
        assert.deepEqual(
          { from: stoppedInput.fromCheckpointRef, to: stoppedInput.toCheckpointRef },
          { from: "refs/t3/test/ordinal/1", to: "refs/t3/test/ordinal/2" },
        );
        return;
      }
      const stoppedTurnError = yield* stoppedTurn.pipe(Effect.flip);
      assert.instanceOf(stoppedTurnError, CheckpointRefUnavailableError);
      assert.deepEqual(
        { checkpoint: stoppedTurnError.checkpoint, turnCount: stoppedTurnError.turnCount },
        { checkpoint: "to", turnCount: 2 },
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("shares the turn and full-thread diff budget across real Git batches", () => {
  const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
  const layerStore = Layer.fresh(CheckpointStore.layer).pipe(
    Layer.provide(Layer.fresh(VcsDriverRegistry.layer).pipe(Layer.provide(layerVcsProcess))),
    Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
  const layerTest = Layer.mergeAll(layerProjectionRuntime(), layerStore, layerVcsProcess);

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const process = yield* VcsProcess.VcsProcess;
    const store = yield* CheckpointStore.CheckpointStore;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-diff-aggregate-" });
    const git = (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
      process.run({
        operation: "CheckpointDiffQuery.test.git",
        command: "git",
        cwd,
        args,
        ...(env === undefined ? {} : { env }),
      });
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* fs.writeFileString(path.join(cwd, "README.md"), "initial\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);

    const aggThreadId = ThreadId.make("thread:aggregate-runtime");
    const runId = RunId.make("run:aggregate-runtime");
    const scopeId = CheckpointScopeId.make("scope:aggregate-runtime");
    const fromCheckpointRef = yield* checkpointRefForScopeOrdinal({
      scopeId,
      ordinalWithinScope: 0,
    });
    const toCheckpointRef = CheckpointRef.make("refs/t3/test/aggregate-after");
    yield* store.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
    // The old commit models files imported by a pull after the baseline was captured.
    yield* fs.writeFileString(path.join(cwd, "upstream.ts"), "imported\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "imported"], {
      ...globalThis.process.env,
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    });
    const ownPaths = Array.from({ length: 1_600 }, (_, index) => `src/module-${index}/file.ts`);
    yield* Effect.forEach(
      ownPaths,
      (file) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true });
          yield* fs.writeFileString(path.join(cwd, file), `${"x".repeat(12_000)}\n`);
        }),
      { concurrency: 16, discard: true },
    );
    yield* store.captureCheckpoint({ cwd, checkpointRef: toCheckpointRef });

    yield* seedCheckpointThread({
      threadId: aggThreadId,
      runs: [makeRun(aggThreadId, runId, NOW, { ordinal: 1, status: "completed" })],
      scopes: [makeCheckpointScope(aggThreadId, scopeId, NOW, { runId, cwd })],
      checkpoints: [
        makeCheckpoint(aggThreadId, scopeId, 1, NOW, {
          runId,
          appRunOrdinal: 1,
          ref: toCheckpointRef,
        }),
      ],
    });

    const patchSizes: number[] = [];
    const query = yield* CheckpointDiffQuery.make.pipe(
      Effect.provideService(CheckpointStore.CheckpointStore, {
        ...store,
        diffCheckpoints: (input) =>
          store.diffCheckpoints(input).pipe(
            Effect.tap((patch) =>
              Effect.sync(() => {
                if (input.format !== "numstat") {
                  patchSizes.push(Buffer.byteLength(patch));
                }
              }),
            ),
          ),
      }),
    );
    const turn = yield* query.getTurnDiff({
      threadId: aggThreadId,
      fromTurnCount: 0,
      toTurnCount: 1,
    });
    const turnPatchSizes = patchSizes.splice(0);
    const fullThread = yield* query.getFullThreadDiff({ threadId: aggThreadId, toTurnCount: 1 });
    assert.isTrue(fullThread.diff === turn.diff);
    assert.isAtMost(Buffer.byteLength(turn.diff), 10_000_000);
    assert.isTrue(turn.diff.endsWith("\n\n[truncated]"));
    assert.include(turn.diff, "src/module-0/file.ts");
    assert.notInclude(turn.diff, "upstream.ts");
    assert.lengthOf(turnPatchSizes, 2);
    assert.deepEqual(patchSizes, turnPatchSizes);
    assert.isBelow(turnPatchSizes[0]!, 10_000_000);
    assert.strictEqual(
      turnPatchSizes.reduce((sum, size) => sum + size, 0),
      10_000_001,
    );
  }).pipe(Effect.provide(layerTest));
});

function part(
  key: string,
  ordinal: number,
  overrides: Partial<OrchestrationV2CheckpointPart> = {},
): OrchestrationV2CheckpointPart {
  return {
    key,
    cwd: `/checkpoints/${key}`,
    vcs: "git",
    ref: CheckpointRef.make(`refs/test/${key}/${ordinal}`),
    status: "ready",
    pathspecs: ["."],
    folders: [{ folderPath: `/source/${key}`, label: key, relativePath: "" }],
    ...overrides,
  };
}

function partsProjection(
  first: ReadonlyArray<OrchestrationV2CheckpointPart>,
  second: ReadonlyArray<OrchestrationV2CheckpointPart>,
): ProjectionCheckpointContext {
  return {
    ...makeProjection(),
    checkpointScopes: [
      { id: firstScopeId, runId: secondRunId, kind: "root_run", cwd: "/changed-primary" },
    ],
    checkpoints: [first, second].map((parts, index) => ({
      scopeId: firstScopeId,
      runId: index === 0 ? firstRunId : secondRunId,
      ordinalWithinScope: index + 1,
      appRunOrdinal: index + 1,
      status: "error",
      ref: CheckpointRef.make(`refs/unused-primary/${index + 1}`),
      parts,
    })),
  };
}

it.effect("diffs healthy parts of error barriers using each folder's ready endpoints", () => {
  const projection = partsProjection(
    [part("primary", 1), part("lib", 1, { status: "error" })],
    [part("primary", 2, { status: "error" }), part("lib", 2)],
  );
  const calls: CheckpointStore.DiffCheckpointsInput[] = [];
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.equal(result.diff, "refs/test/primary/1\nrefs/test/lib/2\n");
    assert.deepEqual(
      calls.map((call) => call.cwd),
      ["/checkpoints/primary", "/checkpoints/lib"],
    );
    assert.equal(
      calls[1]?.fromCheckpointRef,
      yield* checkpointRefForScopeOrdinal({
        scopeId: firstScopeId,
        ordinalWithinScope: 0,
        partKey: "lib",
      }),
    );
    calls.length = 0;
    const turn = yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
    assert.equal(turn.diff, "refs/test/lib/2\n");
  }).pipe(
    Effect.provide(
      layerFor({
        projection: Effect.succeed(projection),
        diffCheckpoints: (input) => {
          calls.push(input);
          return Effect.succeed(`${input.toCheckpointRef}\n`);
        },
      }),
    ),
  );
});

it.effect(
  "uses checkpoint labels and a joining folder's own baseline inside an existing part",
  () => {
    const older = part("primary", 1, {
      folders: [{ folderPath: "/source/app", label: "old", relativePath: "app" }],
    });
    const newer = part("primary", 2, {
      folders: [
        { folderPath: "/source/app", label: "new", relativePath: "app" },
        { folderPath: "/source/lib", label: "lib", relativePath: "lib" },
      ],
    });
    const calls: CheckpointStore.DiffCheckpointsInput[] = [];
    return Effect.gen(function* () {
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 1 });
      assert.equal(calls[0]?.srcPrefix, "a/old/");
      calls.length = 0;
      yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
      assert.deepEqual(
        calls.map((call) => [call.srcPrefix, call.fromCheckpointRef]),
        [
          [
            "a/new/",
            yield* checkpointRefForScopeOrdinal({ scopeId: firstScopeId, ordinalWithinScope: 0 }),
          ],
          [
            "a/lib/",
            yield* checkpointRefForScopeOrdinal({ scopeId: firstScopeId, ordinalWithinScope: 1 }),
          ],
        ],
      );
    }).pipe(
      Effect.provide(
        layerFor({
          projection: Effect.succeed(partsProjection([older], [newer])),
          diffCheckpoints: (input) => {
            calls.push(input);
            return Effect.succeed("patch\n");
          },
        }),
      ),
    );
  },
);

it.effect("diffs git secondaries when the primary was never checkpointed", () => {
  const projection = partsProjection(
    [],
    [part("primary", 2, { vcs: null, status: "missing", ref: null }), part("lib", 2)],
  );
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.equal(result.diff, "secondary patch");
  }).pipe(
    Effect.provide(
      layerFor({
        projection: Effect.succeed(projection),
        diffCheckpoints: (input) => {
          assert.equal(input.cwd, "/checkpoints/lib");
          return Effect.succeed("secondary patch");
        },
      }),
    ),
  );
});

it.effect("retains healthy patches when a previously ready checkout disappears", () => {
  const lost = part("lost", 1, {
    folders: [
      { folderPath: "/source/lost/a", label: "a", relativePath: "a" },
      { folderPath: "/source/lost/b", label: "b", relativePath: "b" },
    ],
  });
  const calls: string[] = [];
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.equal(result.diff, "healthy patch");
    assert.deepEqual(calls, ["/checkpoints/lost", "/checkpoints/primary"]);
  }).pipe(
    Effect.provide(
      layerFor({
        projection: Effect.succeed(
          partsProjection([lost, part("primary", 1)], [part("primary", 2)]),
        ),
        diffCheckpoints: (input) => {
          calls.push(input.cwd);
          return input.cwd === lost.cwd
            ? Effect.fail(
                new VcsProcessSpawnError({
                  operation: "test.diff",
                  command: "git",
                  cwd: input.cwd,
                  cause: new Error("ENOENT"),
                }),
              )
            : Effect.succeed("healthy patch");
        },
      }),
    ),
  );
});

it.effect("includes early interrupted work in the full-thread baseline", () => {
  const projection = partsProjection([part("primary", 1)], [part("primary", 2)]);
  const calls: CheckpointStore.DiffCheckpointsInput[] = [];
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.equal(
      calls[0]?.fromCheckpointRef,
      yield* checkpointRefForScopeOrdinal({
        scopeId: firstScopeId,
        ordinalWithinScope: 0,
      }),
    );
  }).pipe(
    Effect.provide(
      layerFor({
        projection: Effect.succeed({
          ...projection,
          runs: projection.runs.map((run) =>
            run.id === firstRunId ? { ...run, status: "interrupted" } : run,
          ),
        }),
        diffCheckpoints: (input) => {
          calls.push(input);
          return Effect.succeed("early and completed work");
        },
      }),
    ),
  );
});

it.effect(
  "retains a joining folder's patch when another baseline in its checkout is missing",
  () => {
    const older = part("primary", 1, {
      folders: [{ folderPath: "/source/app", label: "app", relativePath: "app" }],
    });
    const newer = part("primary", 2, {
      folders: [...older.folders, { folderPath: "/source/lib", label: "lib", relativePath: "lib" }],
    });
    return Effect.gen(function* () {
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
      assert.equal(result.diff, "joining folder patch");
    }).pipe(
      Effect.provide(
        layerFor({
          projection: Effect.succeed(partsProjection([older], [newer])),
          diffCheckpoints: (input) =>
            input.srcPrefix === "a/app/"
              ? Effect.fail(
                  new VcsProcessExitError({
                    operation: "test.diff",
                    command: "git",
                    cwd: input.cwd,
                    exitCode: 128,
                    detail: "bad revision: missing baseline",
                  }),
                )
              : Effect.succeed("joining folder patch"),
        }),
      ),
    );
  },
);

it.effect("reads old labels and refs through a later checkpoint's checkout location", () => {
  const calls: CheckpointStore.DiffCheckpointsInput[] = [];
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 1 });
    assert.equal(calls[0]?.cwd, "/recreated/primary");
    assert.equal(calls[0]?.srcPrefix, "a/old/");
    assert.equal(calls[0]?.toCheckpointRef, "refs/test/primary/1");
  }).pipe(
    Effect.provide(
      layerFor({
        projection: Effect.succeed(
          partsProjection(
            [
              part("primary", 1, {
                folders: [{ folderPath: "/source/primary", label: "old", relativePath: "" }],
              }),
            ],
            [part("primary", 2, { cwd: "/recreated/primary" })],
          ),
        ),
        diffCheckpoints: (input) => {
          calls.push(input);
          return Effect.succeed("old labelled patch");
        },
      }),
    ),
  );
});

it.effect("diffs a checkout prefix once across aliases and retains its earliest baseline", () => {
  const app = { folderPath: "/source/app", label: "app", relativePath: "app" };
  const alias = { folderPath: "/links/app", label: "alias", relativePath: "app" };
  const calls: CheckpointStore.DiffCheckpointsInput[] = [];
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const first = yield* query.getFullThreadDiff({ threadId, toTurnCount: 1 });
    assert.equal(first.diff, "a/app/patch\n");
    assert.equal(calls.length, 1);
    calls.length = 0;
    const second = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.equal(second.diff, "a/alias/patch\n");
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0]?.fromCheckpointRef,
      yield* checkpointRefForScopeOrdinal({
        scopeId: firstScopeId,
        ordinalWithinScope: 0,
      }),
    );
  }).pipe(
    Effect.provide(
      layerFor({
        projection: Effect.succeed(
          partsProjection(
            [part("primary", 1, { folders: [app, alias] })],
            [part("primary", 2, { folders: [alias] })],
          ),
        ),
        diffCheckpoints: (input) => {
          calls.push(input);
          return Effect.succeed(`${input.srcPrefix}patch\n`);
        },
      }),
    ),
  );
});

it.effect("shares a UTF-8 byte budget across folders and skips calls after exhaustion", () => {
  const calls: CheckpointStore.DiffCheckpointsInput[] = [];
  const projection = partsProjection([], [part("primary", 2), part("lib", 2), part("third", 2)]);
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.isAtMost(Buffer.byteLength(result.diff, "utf8"), CHECKPOINT_DIFF_MAX_OUTPUT_BYTES);
    assert.isTrue(result.diff.endsWith("\n\n[truncated]"));
    assert.deepEqual(
      calls.map((call) => call.maxOutputBytes),
      [CHECKPOINT_DIFF_MAX_OUTPUT_BYTES + 1, CHECKPOINT_DIFF_MAX_OUTPUT_BYTES - 2],
    );
  }).pipe(
    Effect.provide(
      layerFor({
        projection: Effect.succeed(projection),
        diffCheckpoints: (input) => {
          calls.push(input);
          return Effect.succeed(
            calls.length === 1 ? "€" : `${"x".repeat(input.maxOutputBytes! - 1)}€`,
          );
        },
      }),
    ),
  );
});

it.effect("filters Git imports before rendering labelled checkpoint parts", () => {
  const folder = { folderPath: "/source/app", label: "app", relativePath: "app" };
  const calls: CheckpointStore.DiffCheckpointsInput[] = [];
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.equal(result.diff, "labelled authored patch");
    assert.deepEqual(calls[0]?.relativePath, undefined);
    assert.deepEqual(calls[1]?.filePaths, ["app/old.ts", "app/new.ts"]);
    assert.equal(calls[1]?.relativePath, "app");
    assert.equal(calls[1]?.srcPrefix, "a/app/");
    assert.equal(calls[1]?.dstPrefix, "b/app/");
    assert.deepEqual(calls[1]?.pathspecs, [":(literal)app"]);
  }).pipe(
    Effect.provide(
      layerFor({
        projection: Effect.succeed(
          partsProjection(
            [part("primary", 1, { folders: [folder] })],
            [part("primary", 2, { folders: [folder] })],
          ),
        ),
        authoredPaths: new Set(["app/old.ts"]),
        diffCheckpoints: (input) => {
          calls.push(input);
          return Effect.succeed(
            input.format === "numstat"
              ? "1\t1\t\0app/old.ts\0app/new.ts\x001\t0\tapp/imported.ts\0"
              : "labelled authored patch",
          );
        },
      }),
    ),
  );
});

it.effect("adds a patch for each tracked repository that changed in the range", () => {
  const seed = defaultSeed();
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const repository = (
    name: string,
    cwd: string,
    entries: ReadonlyArray<readonly [ordinal: number, runId: RunId | null]>,
  ) => {
    const id = CheckpointScopeId.make(`scope:checkpoint-diff-v2:${name}`);
    return {
      scope: makeCheckpointScope(threadId, id, NOW, {
        runId: firstRunId,
        kind: "manual",
        advancesAppRunCount: false,
        cwd,
        label: name,
        repositoryPath: cwd,
      }),
      checkpoints: entries.map(([ordinalWithinScope, runId]) =>
        makeCheckpoint(threadId, id, ordinalWithinScope, NOW, {
          runId,
          ref: CheckpointRef.make(`refs/t3/test/${name}/${ordinalWithinScope}`),
        }),
      ),
    };
  };
  const sibling = repository("shared", "/work/shared", [
    [1, null],
    [2, secondRunId],
  ]);
  // Changed in turns 1 and 3; ordinal 2 is turn 3's baseline and must not extend earlier ranges.
  const earlier = repository("earlier", "/work/earlier", [
    [0, null],
    [1, firstRunId],
    [2, null],
    [3, thirdRunId],
  ]);
  const spaced = repository("spaced", "/work/repo ", [
    [0, null],
    [1, firstRunId],
  ]);
  // Nothing before the range's end, so there is no patch to make.
  const nested = repository("ui", "/work/app/packages/ui", [[2, secondRunId]]);
  // Became a repository after the range, so the thread's own patch still covers its folder.
  const later = repository("later", "/work/app/packages/later", [
    [2, null],
    [3, thirdRunId],
  ]);
  const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];
  const layer = queryLayer({
    diffCheckpoints: (input) =>
      Effect.sync(() => {
        calls.push(input);
        return input.format === "numstat"
          ? "1\t0\tfile.ts\0"
          : `patch of ${input.cwd} (${input.fromCheckpointRef}..${input.toCheckpointRef})`;
      }),
  });

  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      runs: [...seed.runs, makeRun(threadId, thirdRunId, NOW, { ordinal: 3, status: "completed" })],
      scopes: [
        ...seed.scopes.map((scope) => ({ ...scope, cwd: "/work/app" })),
        sibling.scope,
        earlier.scope,
        spaced.scope,
        nested.scope,
        later.scope,
      ],
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        }),
        ...seed.checkpoints,
        ...sibling.checkpoints,
        ...earlier.checkpoints,
        ...spaced.checkpoints,
        ...nested.checkpoints,
        ...later.checkpoints,
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* decodeTurnDiffResult(
      yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 }),
    );
    assert.deepEqual(result.repositories, [
      {
        name: "earlier",
        repositoryPath: "/work/earlier",
        relativePath: "../earlier",
        diff: "patch of /work/earlier (refs/t3/test/earlier/0..refs/t3/test/earlier/1)",
      },
      {
        name: "shared",
        repositoryPath: "/work/shared",
        relativePath: "../shared",
        diff: "patch of /work/shared (refs/t3/test/shared/1..refs/t3/test/shared/2)",
      },
      {
        name: "spaced",
        repositoryPath: "/work/repo ",
        relativePath: "../repo ",
        diff: "patch of /work/repo  (refs/t3/test/spaced/0..refs/t3/test/spaced/1)",
      },
    ]);
    // The thread's own patch leaves the folder of the repository inside it alone.
    const threadBaseline = yield* checkpointRefForScopeOrdinal({
      scopeId: firstScopeId,
      ordinalWithinScope: 0,
    });
    assert.strictEqual(result.diff, `patch of /work/app (${threadBaseline}..${secondRef})`);
    assert.deepEqual(calls.find((input) => input.cwd === "/work/app")?.excludePaths, [
      "packages/ui",
    ]);
    const turnTwo = yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
    assert.deepEqual(
      turnTwo.repositories?.map((entry) => entry.name),
      ["shared"],
    );
  }).pipe(Effect.provide(layer));
});

const OWN_PATCH = "diff --git a/own.ts b/own.ts\n";
const MARKER = "\n\n[truncated]";

it.effect.each([
  {
    name: "the thread patch was cut",
    threadBytes: 10_000_005,
    repositories: { first: "own" },
    threadDiffBytes: 10_000_000,
    threadDiffMarked: true,
    expected: [],
    repositoryCalls: [],
  },
  {
    name: "the thread patch fits exactly",
    threadBytes: 10_000_000,
    repositories: { first: "own", second: "own" },
    threadDiffBytes: 10_000_000 + MARKER.length,
    threadDiffMarked: true,
    expected: [],
    repositoryCalls: ["first numstat", "second numstat", "first numstat"],
  },
  {
    name: "the only repository left holds nothing but a pull",
    threadBytes: 10_000_000,
    repositories: { first: "imported" },
    threadDiffBytes: 10_000_000,
    threadDiffMarked: false,
    expected: [],
    repositoryCalls: ["first numstat", "first numstat"],
  },
  {
    name: "an earlier repository used the rest",
    threadBytes: 10_000_000 - OWN_PATCH.length,
    repositories: { first: "own", second: "own" },
    threadDiffBytes: 10_000_000 - OWN_PATCH.length,
    threadDiffMarked: false,
    expected: [{ name: "first", diff: `${OWN_PATCH}${MARKER}` }],
    repositoryCalls: [
      "first numstat",
      "second numstat",
      "first numstat",
      "first patch",
      "second numstat",
    ],
  },
] as const)("reads no repository patch once the diff budget is spent: $name", (testCase) => {
  const seed = defaultSeed();
  const header = "diff --git a/file.ts b/file.ts\n";
  const threadPatch = header + "x".repeat(testCase.threadBytes - header.length);
  const tracked = Object.entries(testCase.repositories).map(([name, kind]) => {
    const id = CheckpointScopeId.make(`scope:checkpoint-diff-v2:${name}`);
    const cwd = `/work/${name}`;
    return {
      name,
      kind,
      cwd,
      scope: makeCheckpointScope(threadId, id, NOW, {
        runId: firstRunId,
        kind: "manual",
        advancesAppRunCount: false,
        cwd,
        label: name,
        repositoryPath: cwd,
      }),
      checkpoints: [null, firstRunId].map((runId, ordinalWithinScope) =>
        makeCheckpoint(threadId, id, ordinalWithinScope, NOW, {
          runId,
          ref: CheckpointRef.make(`refs/t3/test/${name}/${ordinalWithinScope}`),
        }),
      ),
    };
  });
  const repositoryCalls: string[] = [];
  const layer = queryLayer({
    authoredPaths: new Set(["file.ts", "own.ts"]),
    diffCheckpoints: (input) =>
      Effect.sync(() => {
        const repository = tracked.find((entry) => entry.cwd === input.cwd);
        const format = input.format === "numstat" ? "numstat" : "patch";
        if (repository !== undefined) repositoryCalls.push(`${repository.name} ${format}`);
        if (format === "numstat") {
          const file = repository === undefined ? "file.ts" : `${repository.kind}.ts`;
          return `1\t0\t${file === "imported.ts" ? "upstream.ts" : file}\0`;
        }
        const patch = repository === undefined ? threadPatch : OWN_PATCH;
        return patch.slice(0, input.maxOutputBytes);
      }),
  });

  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      scopes: [
        ...seed.scopes.map((scope) => ({ ...scope, cwd: "/work/app" })),
        ...tracked.map((entry) => entry.scope),
      ],
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        }),
        ...seed.checkpoints,
        ...tracked.flatMap((entry) => entry.checkpoints),
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 });

    assert.strictEqual(result.diff.length, testCase.threadDiffBytes);
    assert.strictEqual(result.diff.endsWith(MARKER), testCase.threadDiffMarked);
    assert.deepEqual(
      result.repositories?.map(({ name, diff }) => ({ name, diff })),
      [...testCase.expected],
    );
    assert.deepEqual(repositoryCalls, [...testCase.repositoryCalls]);
  }).pipe(Effect.provide(layer));
});

it.effect("answers a turn in a folder that is not a repository with an empty patch", () => {
  const seed = defaultSeed();
  return Effect.gen(function* () {
    yield* seedCheckpointThread({
      ...seed,
      checkpoints: seed.checkpoints.map((checkpoint) => ({
        ...checkpoint,
        status: "missing" as const,
      })),
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.strictEqual(result.diff, "");
    assert.isUndefined(result.repositories);
  }).pipe(Effect.provide(queryLayer({})));
});

it.effect("resolves the thread baseline after a second root run replaces scope ownership", () => {
  const ownerThreadId = ThreadId.make("thread:audit-root-scope");
  const run1 = RunId.make("run:audit-root-scope:1");
  const run2 = RunId.make("run:audit-root-scope:2");
  const node1 = NodeId.make("node:audit-root-scope:1");
  const node2 = NodeId.make("node:audit-root-scope:2");
  const providerThreadId = ProviderThreadId.make("provider-thread:audit-root-scope");
  const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];

  return Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const scopeId = yield* ids.allocate.checkpointScope({ threadId: ownerThreadId, name: "root" });
    const refs = [
      yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
      yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
      yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 2 }),
    ];
    const cp0 = CheckpointId.make("checkpoint:audit-root-scope:0");
    const cp1 = CheckpointId.make("checkpoint:audit-root-scope:1");
    const cp2 = CheckpointId.make("checkpoint:audit-root-scope:2");

    yield* seedCheckpointThread({
      threadId: ownerThreadId,
      runs: [
        makeRun(ownerThreadId, run1, NOW, {
          ordinal: 1,
          providerThreadId,
          rootNodeId: node1,
          checkpointId: cp1,
        }),
        makeRun(ownerThreadId, run2, NOW, {
          ordinal: 2,
          providerThreadId,
          rootNodeId: node2,
          checkpointId: cp2,
        }),
      ],
      scopes: [
        makeCheckpointScope(ownerThreadId, scopeId, NOW, {
          runId: run1,
          nodeId: node1,
          providerThreadId,
          cwd: "/repo",
        }),
        makeCheckpointScope(ownerThreadId, scopeId, NOW, {
          runId: run2,
          nodeId: node2,
          providerThreadId,
          cwd: "/prepared-repo",
        }),
      ],
      checkpoints: [
        makeCheckpoint(ownerThreadId, scopeId, 0, NOW, { id: cp0, nodeId: node1, ref: refs[0]! }),
        makeCheckpoint(ownerThreadId, scopeId, 1, NOW, {
          id: cp1,
          runId: run1,
          nodeId: node1,
          parentCheckpointId: cp0,
          appRunOrdinal: 1,
          ref: refs[1]!,
        }),
        makeCheckpoint(ownerThreadId, scopeId, 2, NOW, {
          id: cp2,
          runId: run2,
          nodeId: node2,
          parentCheckpointId: cp1,
          appRunOrdinal: 2,
          ref: refs[2]!,
        }),
      ],
    });

    const context = yield* projections.getCheckpointContext(ownerThreadId);
    assert.deepEqual(
      context.checkpoints.map((checkpoint) => checkpoint.appRunOrdinal),
      [null, 1, 2],
    );
    assert.equal(context.checkpointScopes.length, 1);
    assert.equal(context.checkpointScopes[0]?.runId, run2);

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId: ownerThreadId, toTurnCount: 2 });
    assert.equal(result.diff, "two-run diff");
    assert.deepEqual(
      calls.map((input) => ({
        cwd: input.cwd,
        from: input.fromCheckpointRef,
        to: input.toCheckpointRef,
      })),
      [{ cwd: "/prepared-repo", from: refs[0], to: refs[2] }],
    );
  }).pipe(
    Effect.provide(
      queryLayer({
        diffCheckpoints: (input) =>
          Effect.sync(() => {
            calls.push(input);
            return "two-run diff";
          }),
      }),
    ),
  );
});

it.effect(
  "opens a turn diff from its materialized predecessor when the previous turn row is not ready",
  () => {
    const firstRef = CheckpointRef.make("refs/t3/test/ordinal/1");
    const nextRef = CheckpointRef.make("refs/t3/test/ordinal/2");
    const calls: Array<CheckpointStore.DiffCheckpointsInput> = [];
    const availableRefs = new Set<CheckpointRef>([firstRef]);

    return Effect.gen(function* () {
      yield* seedCheckpointThread({
        runs: [
          makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
          makeRun(threadId, secondRunId, NOW, { ordinal: 2, status: "completed" }),
        ],
        scopes: [makeCheckpointScope(threadId, firstScopeId, NOW, { runId: secondRunId })],
        checkpoints: [
          makeCheckpoint(threadId, firstScopeId, 1, NOW, {
            runId: firstRunId,
            appRunOrdinal: 1,
            status: "missing",
            ref: firstRef,
          }),
          makeCheckpoint(threadId, firstScopeId, 2, NOW, {
            runId: secondRunId,
            appRunOrdinal: 2,
            status: "ready",
            ref: nextRef,
          }),
        ],
      });

      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const fromParent = yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
      assert.strictEqual(fromParent.diff, "recovered diff");
      assert.deepEqual(
        calls.map((input) => ({ from: input.fromCheckpointRef, to: input.toCheckpointRef })),
        [{ from: firstRef, to: nextRef }],
      );

      availableRefs.delete(firstRef);
      const error = yield* query
        .getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 })
        .pipe(Effect.flip);
      assert.instanceOf(error, CheckpointRefUnavailableError);
      assert.deepEqual(
        { checkpoint: error.checkpoint, turnCount: error.turnCount },
        { checkpoint: "from", turnCount: 1 },
      );
    }).pipe(
      Effect.provide(
        queryLayer({
          hasCheckpointRef: ({ checkpointRef }) => Effect.succeed(availableRefs.has(checkpointRef)),
          diffCheckpoints: (input) =>
            Effect.sync(() => {
              calls.push(input);
              return "recovered diff";
            }),
        }),
      ),
    );
  },
);

it.effect("resolves full-thread and multi-turn diffs after initializing Git mid-thread", () => {
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const firstRef = CheckpointRef.make("refs/t3/test/ordinal/1");
  const secondRef = CheckpointRef.make("refs/t3/test/ordinal/2");
  const thirdRef = CheckpointRef.make("refs/t3/test/ordinal/3");
  const calls: Array<{ readonly from: CheckpointRef; readonly to: CheckpointRef }> = [];
  const availableRefs = new Set<CheckpointRef>([firstRef, secondRef, thirdRef]);

  return Effect.gen(function* () {
    const baselineRef = yield* checkpointRefForScopeOrdinal({
      scopeId: firstScopeId,
      ordinalWithinScope: 0,
    });
    yield* seedCheckpointThread({
      runs: [
        makeRun(threadId, firstRunId, NOW, { ordinal: 1, status: "completed" }),
        makeRun(threadId, secondRunId, NOW, { ordinal: 2, status: "completed" }),
        makeRun(threadId, thirdRunId, NOW, { ordinal: 3, status: "completed" }),
      ],
      scopes: [makeCheckpointScope(threadId, firstScopeId, NOW, { runId: thirdRunId })],
      checkpoints: [
        makeCheckpoint(threadId, firstScopeId, 0, NOW, { status: "missing", ref: baselineRef }),
        makeCheckpoint(threadId, firstScopeId, 1, NOW, {
          runId: firstRunId,
          appRunOrdinal: 1,
          status: "missing",
          ref: firstRef,
        }),
        makeCheckpoint(threadId, firstScopeId, 2, NOW, {
          runId: secondRunId,
          appRunOrdinal: 2,
          ref: secondRef,
        }),
        makeCheckpoint(threadId, firstScopeId, 3, NOW, {
          runId: thirdRunId,
          appRunOrdinal: 3,
          ref: thirdRef,
        }),
      ],
    });

    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
    yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 });
    assert.deepEqual(calls, [
      { from: firstRef, to: thirdRef },
      { from: firstRef, to: thirdRef },
    ]);

    availableRefs.delete(firstRef);
    const multiTurnError = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 })
      .pipe(Effect.flip);
    assert.instanceOf(multiTurnError, CheckpointRefUnavailableError);
    assert.deepEqual(
      { checkpoint: multiTurnError.checkpoint, turnCount: multiTurnError.turnCount },
      { checkpoint: "from", turnCount: 1 },
    );
    const fullToTwoError = yield* query
      .getFullThreadDiff({ threadId, toTurnCount: 2 })
      .pipe(Effect.flip);
    assert.instanceOf(fullToTwoError, CheckpointRefUnavailableError);
    assert.deepEqual(
      { checkpoint: fullToTwoError.checkpoint, turnCount: fullToTwoError.turnCount },
      { checkpoint: "from", turnCount: 0 },
    );
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
    assert.deepEqual(calls.at(-1), { from: secondRef, to: thirdRef });

    availableRefs.add(baselineRef);
    yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
    assert.deepEqual(calls.at(-1), { from: baselineRef, to: thirdRef });
  }).pipe(
    Effect.provide(
      queryLayer({
        hasCheckpointRef: ({ checkpointRef }) => Effect.succeed(availableRefs.has(checkpointRef)),
        diffCheckpoints: (input) =>
          Effect.sync(() => {
            calls.push({ from: input.fromCheckpointRef, to: input.toCheckpointRef });
            return "recovered diff";
          }),
      }),
    ),
  );
});
