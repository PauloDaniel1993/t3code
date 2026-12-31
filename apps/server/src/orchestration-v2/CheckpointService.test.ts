import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2CheckpointScope,
  OrchestrationV2ThreadWorkspaceFolder,
} from "@t3tools/contracts/orchestrationV2";
import {
  VcsCheckpointSizeLimitError,
  VcsProcessExitError,
  VcsProcessTimeoutError,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts/vcs";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Symlink fixtures require native lstat semantics.
import * as NodeFSP from "node:fs/promises";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  checkpointStoreTestLayer,
  makeCheckpoint,
  makeCheckpointScope,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";

const NOW = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");

const scopeFor = (
  name: string,
  cwd: string,
  overrides: Partial<OrchestrationV2CheckpointScope> = {},
): OrchestrationV2CheckpointScope =>
  makeCheckpointScope(
    ThreadId.make(`thread:${name}`),
    CheckpointScopeId.make(`checkpoint-scope:${name}`),
    NOW,
    {
      runId: RunId.make(`run:${name}:1`),
      nodeId: NodeId.make(`node:${name}:1`),
      providerThreadId: ProviderThreadId.make(`provider-thread:${name}`),
      cwd,
      ...overrides,
    },
  );

const layerNoTrackedFolders = Layer.merge(NodeServices.layer, workspaceFoldersTestLayer());

const threadId = ThreadId.make("thread:checkpoint-parts");
const runId = RunId.make("run:checkpoint-parts:1");
const nodeId = NodeId.make("node:checkpoint-parts:1");
const providerThreadId = ProviderThreadId.make("provider-thread:checkpoint-parts");
const createdAt = DateTime.makeUnsafe("2026-10-10T00:00:00.000Z");

const snapshotFolder = (
  path: string,
  label: string,
  checkoutRoot: string | null,
  checkoutPrefix = "",
): OrchestrationV2ThreadWorkspaceFolder => ({
  path,
  name: label,
  label,
  checkoutRoot,
  ...(checkoutRoot === null ? {} : { checkoutPrefix }),
});

const legacyScope = (cwd: string): OrchestrationV2CheckpointScope => ({
  id: CheckpointScopeId.make(`checkpoint-scope:lock:${cwd}`),
  threadId,
  runId,
  nodeId,
  parentScopeId: null,
  providerThreadId,
  kind: "root_run",
  ordinalWithinParent: 0,
  advancesAppRunCount: true,
  cwd,
  createdAt,
});

// Also provides the file system, for tests that need real directories.
const mockedService = (store: Partial<CheckpointStore.CheckpointStore["Service"]>) =>
  CheckpointService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        layerNoTrackedFolders,
        NodeCrypto.layer,
        checkpointStoreTestLayer({
          isGitRepository: () => Effect.succeed(true),
          hasCheckpointRef: () => Effect.succeed(false),
          captureCheckpoint: () => Effect.succeed(null),
          listAuthoredPaths: () => Effect.succeed(null),
          ...store,
        }),
      ),
    ),
  );

it.effect("reports the folder left rewound when a later restore and recovery both fail", () => {
  const appRef = CheckpointRef.make("refs/t3/checkpoints/app");
  const apiRef = CheckpointRef.make("refs/t3/checkpoints/api");
  let appContents = "before rewind";
  const recoveryRefs = new Set<CheckpointRef>();
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const app = yield* fs.makeTempDirectoryScoped({ prefix: "checkpoint-recovery-" });
    const api = path.join(app, "api");
    yield* fs.makeDirectory(api);
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const scope = yield* checkpoints.prepareRootRunScope({
      threadId,
      runId,
      rootNodeId: nodeId,
      providerThreadId,
      cwd: app,
      thread: {
        worktreePath: null,
        workspaceFolders: [snapshotFolder(app, "app", app), snapshotFolder(api, "api", api)],
      },
      createdAt,
    });
    const checkpoint = makeCheckpoint(threadId, scope.id, 1, createdAt, {
      ref: appRef,
      parts: scope.parts?.map((part) => ({
        ...part,
        ref: part.cwd === app ? appRef : apiRef,
        status: "ready",
      })),
    });
    const error = yield* checkpoints.restoreParts({ scope, checkpoint }).pipe(Effect.flip);
    assert.equal(appContents, "rewound");
    assert.lengthOf([...recoveryRefs], 1);
    assert(error._tag === "CheckpointRestoreError");
    assert.deepEqual(error.restoredFolders, ["app"]);
    assert.deepEqual(error.unrestoredFolders, ["api"]);
    assert.include(error.message, "app");
    assert.include(error.message, "api");
  }).pipe(
    Effect.provide(
      mockedService({
        hasCheckpointRef: () => Effect.succeed(true),
        saveIndex: () => Effect.succeed(Effect.void),
        captureCheckpoint: ({ checkpointRef }) =>
          Effect.sync(() => {
            recoveryRefs.add(checkpointRef);
            return null;
          }),
        restoreCheckpoint: ({ cwd, checkpointRef }) =>
          Effect.sync(() => {
            if (checkpointRef === appRef) {
              appContents = "rewound";
              return true;
            }
            return checkpointRef !== apiRef && cwd.endsWith("api");
          }),
        deleteCheckpointRefs: ({ checkpointRefs }) =>
          Effect.sync(() => {
            for (const ref of checkpointRefs) recoveryRefs.delete(ref);
          }),
      }),
    ),
  );
});

it.effect.each([false, true, "interrupt"] as const)(
  "materializes baseline, lookup fails=%s",
  (lookupFails) => {
    const scope: OrchestrationV2CheckpointScope = {
      id: CheckpointScopeId.make("checkpoint-scope:materialize-baseline"),
      threadId: ThreadId.make("thread:materialize-baseline"),
      runId: RunId.make("run:materialize-baseline:3"),
      nodeId: NodeId.make("node:materialize-baseline:3"),
      parentScopeId: null,
      providerThreadId: ProviderThreadId.make("provider-thread:materialize-baseline"),
      kind: "root_run",
      ordinalWithinParent: 0,
      advancesAppRunCount: true,
      cwd: "/repo",
      createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
    };
    const hasCheckpointRef = vi.fn((_input: CheckpointStore.RestoreCheckpointInput) =>
      lookupFails === "interrupt"
        ? Effect.interrupt
        : lookupFails
          ? Effect.fail(
              new VcsProcessTimeoutError({
                operation: "test.ref",
                command: "git",
                cwd: "/repo",
                timeoutMs: 30000,
              }),
            )
          : Effect.succeed(true),
    );
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef,
            captureCheckpoint: () =>
              lookupFails === "interrupt" ? Effect.interrupt : Effect.succeed(null),
            listAuthoredPaths: () => Effect.succeed(null),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    return Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      if (lookupFails === "interrupt") {
        const exit = yield* Effect.exit(
          checkpoints.materializeBaselineCheckpoint({
            scope,
            ordinalWithinScope: 2,
            nodeId: scope.nodeId,
            capturedAt: scope.createdAt,
          }),
        );
        assert.isTrue(Exit.hasInterrupts(exit));
        const captureExit = yield* Effect.exit(
          checkpoints.capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          }),
        );
        assert.isTrue(Exit.hasInterrupts(captureExit));
        return;
      }
      const baseline = yield* checkpoints.materializeBaselineCheckpoint({
        scope,
        ordinalWithinScope: 2,
        nodeId: scope.nodeId,
        capturedAt: scope.createdAt,
      });

      assert.equal(baseline.ordinalWithinScope, 2);
      assert.equal(
        baseline.ref,
        yield* CheckpointService.checkpointRefForScopeOrdinal({
          scopeId: scope.id,
          ordinalWithinScope: 2,
        }),
      );
      assert.equal(baseline.status, lookupFails ? "error" : "ready");
      assert.deepEqual(hasCheckpointRef.mock.calls[0]?.[0], {
        cwd: scope.cwd,
        checkpointRef: baseline.ref,
      });
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect("keeps a single-folder thread's scope and checkpoint as they were", () =>
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    for (const thread of [
      { worktreePath: null },
      {
        worktreePath: null,
        workspaceFolders: [snapshotFolder("/repo/app", "app", "/repo", "app")],
      },
    ]) {
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId,
        runId,
        rootNodeId: nodeId,
        providerThreadId,
        cwd: "/repo/app",
        thread,
        createdAt,
      });
      assert.equal(scope.cwd, "/repo/app");
      assert.isFalse("parts" in scope);

      const checkpoint = yield* checkpoints.capture({
        scope,
        runId,
        nodeId,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        capturedAt: createdAt,
      });
      assert.equal(checkpoint.status, "ready");
      assert.equal(
        checkpoint.ref,
        yield* CheckpointService.checkpointRefForScopeOrdinal({
          scopeId: scope.id,
          ordinalWithinScope: 1,
        }),
      );
      assert.isFalse("parts" in checkpoint);
    }
  }).pipe(Effect.provide(mockedService({}))),
);

it.effect("records each part's outcome and a barrier status without failing the run", () => {
  const captured: Array<CheckpointStore.CaptureCheckpointInput> = [];
  return Effect.gen(function* () {
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const scope = yield* checkpoints.prepareRootRunScope({
      threadId,
      runId,
      rootNodeId: nodeId,
      providerThreadId,
      cwd: "/api",
      thread: {
        worktreePath: null,
        workspaceFolders: [
          snapshotFolder("/api", "api", "/api"),
          snapshotFolder("/broken", "broken", "/broken"),
          snapshotFolder("/moved", "moved", "/moved"),
          snapshotFolder("/notes", "notes", null),
        ],
      },
      createdAt,
    });

    const checkpoint = yield* checkpoints.capture({
      scope,
      runId,
      nodeId,
      ordinalWithinScope: 2,
      appRunOrdinal: 2,
      capturedAt: createdAt,
    });

    const partRef = (partKey: string) =>
      CheckpointService.checkpointRefForScopeOrdinal({
        scopeId: scope.id,
        ordinalWithinScope: 2,
        partKey,
      });
    const keys = scope.parts?.map((part) => part.key) ?? [];
    assert.equal(scope.cwd, "/api");
    assert.equal(checkpoint.status, "error");
    assert.equal(
      checkpoint.ref,
      yield* CheckpointService.checkpointRefForScopeOrdinal({
        scopeId: scope.id,
        ordinalWithinScope: 2,
      }),
    );
    assert.deepStrictEqual(
      checkpoint.parts?.map((part) => [part.key, part.status, part.ref, part.folders[0]?.label]),
      [
        ["primary", "ready", checkpoint.ref, "api"],
        [keys[1], "error", yield* partRef(keys[1]!), "broken"],
        [keys[2], "missing", yield* partRef(keys[2]!), "moved"],
        [keys[3], "missing", null, "notes"],
      ],
    );
    assert.deepStrictEqual(captured.map((input) => [input.cwd, input.pathspecs]).sort(), [
      ["/api", ["."]],
      ["/broken", ["."]],
    ]);
  }).pipe(
    Effect.provide(
      mockedService({
        isGitRepository: (cwd) => Effect.succeed(cwd !== "/moved"),
        captureCheckpoint: (input) =>
          Effect.suspend(() => {
            captured.push(input);
            return input.cwd === "/broken"
              ? Effect.fail(
                  new VcsProcessExitError({
                    operation: "test.capture",
                    command: "git add",
                    cwd: input.cwd,
                    exitCode: 128,
                    detail: "fatal: index.lock exists",
                  }),
                )
              : Effect.succeed(null);
          }),
      }),
    ),
  );
});

it.effect("holds one lock per checkout, however its path is spelled", () => {
  const log: Array<string> = [];
  const entered = new Map<string, Deferred.Deferred<void>>();
  const holdFirst = Deferred.makeUnsafe<void>();
  const directories = { first: "", other: "" };
  const label = (cwd: string) =>
    cwd === directories.first ? "first" : cwd === directories.other ? "other" : "same";
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    directories.first = yield* fileSystem.makeTempDirectoryScoped({ prefix: "checkpoint-lock-" });
    directories.other = yield* fileSystem.makeTempDirectoryScoped({ prefix: "checkpoint-lock-" });
    const sameCheckout = `${directories.first}${path.sep}..${path.sep}${path.basename(directories.first)}`;
    for (const cwd of [directories.first, directories.other, sameCheckout]) {
      entered.set(cwd, Deferred.makeUnsafe<void>());
    }
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const capture = (cwd: string) =>
      checkpoints.capture({
        scope: legacyScope(cwd),
        runId,
        nodeId,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        capturedAt: createdAt,
      });

    const first = yield* Effect.forkChild(capture(directories.first));
    yield* Deferred.await(entered.get(directories.first)!);
    const same = yield* Effect.forkChild(capture(sameCheckout));
    const other = yield* Effect.forkChild(capture(directories.other));
    // Another checkout captures while the first still holds its lock.
    yield* Deferred.await(entered.get(directories.other)!);
    yield* Deferred.succeed(holdFirst, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(same);
    yield* Fiber.join(other);

    assert.isAbove(log.indexOf("start same"), log.indexOf("end first"));
    assert.isBelow(log.indexOf("start other"), log.indexOf("end first"));
  }).pipe(
    Effect.provide(
      mockedService({
        captureCheckpoint: (input) =>
          Effect.gen(function* () {
            log.push(`start ${label(input.cwd)}`);
            yield* Deferred.succeed(entered.get(input.cwd)!, undefined);
            if (input.cwd === directories.first) yield* Deferred.await(holdFirst);
            log.push(`end ${label(input.cwd)}`);
            return null;
          }),
      }),
    ),
  );
});

const multiFolderScope = Effect.gen(function* () {
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  return yield* checkpoints.prepareRootRunScope({
    threadId,
    runId,
    rootNodeId: nodeId,
    providerThreadId,
    cwd: "/api",
    thread: {
      worktreePath: null,
      workspaceFolders: [
        snapshotFolder("/api", "api", "/api"),
        snapshotFolder("/lib", "lib", "/lib"),
        snapshotFolder("/notes", "notes", null),
      ],
    },
    createdAt,
  });
});

it.effect(
  "multi-root summaries exclude imported files while preserving folder-relative authored paths",
  () =>
    Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId,
        runId,
        rootNodeId: nodeId,
        providerThreadId,
        cwd: "/repo/app",
        createdAt,
        thread: {
          worktreePath: null,
          workspaceFolders: [
            snapshotFolder("/repo/app", "app", "/repo", "app"),
            snapshotFolder("/lib", "lib", "/lib"),
          ],
        },
      });
      const checkpoint = yield* checkpoints.capture({
        scope,
        runId,
        nodeId,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        capturedAt: createdAt,
      });
      assert.deepEqual(
        checkpoint.files.map((file) => file.path),
        ["app/written.ts", "lib/written.ts"],
      );
      assert.equal(checkpoint.status, "ready");
    }).pipe(
      Effect.provide(
        mockedService({
          hasCheckpointRef: () => Effect.succeed(true),
          listAuthoredPaths: ({ cwd }) =>
            Effect.succeed(new Set([cwd === "/repo" ? "app/written.ts" : "written.ts"])),
          diffCheckpoints: () => Effect.succeed("1\t0\twritten.ts\x002\t0\timported.ts\0"),
        }),
      ),
    ),
);

it.effect("captures each missing part baseline, even when another part's fails", () => {
  const captured: Array<CheckpointStore.CaptureCheckpointInput> = [];
  return Effect.gen(function* () {
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const scope = yield* multiFolderScope;
    const lib = scope.parts?.[1];

    const failure = yield* checkpoints
      .captureBaseline({ scope, ordinalWithinScope: 1 })
      .pipe(Effect.flip);

    assert.equal(failure._tag, "CheckpointBaselineCaptureError");
    // The api lookup failed; lib, which joined after turn 1, still got its baseline.
    assert.deepStrictEqual(captured, [
      {
        cwd: "/lib",
        checkpointRef: yield* CheckpointService.checkpointRefForScopeOrdinal({
          scopeId: scope.id,
          ordinalWithinScope: 1,
          partKey: lib!.key,
        }),
        pathspecs: ["."],
      },
    ]);
  }).pipe(
    Effect.provide(
      mockedService({
        hasCheckpointRef: ({ cwd }) =>
          cwd === "/api"
            ? Effect.fail(
                new VcsProcessTimeoutError({
                  operation: "test.ref",
                  command: "git",
                  cwd,
                  timeoutMs: 30000,
                }),
              )
            : Effect.succeed(false),
        captureCheckpoint: (input) =>
          Effect.sync(() => {
            captured.push(input);
            return null;
          }),
      }),
    ),
  );
});

it.effect("deletes each part's stale refs in its own checkout, the primary's strictly", () => {
  const deleted: Array<CheckpointStore.DeleteCheckpointRefsInput> = [];
  const failAt = new Set<string>();
  return Effect.gen(function* () {
    const checkpoints = yield* CheckpointService.CheckpointServiceV2;
    const scope = yield* multiFolderScope;
    const [api, lib, notes] = scope.parts ?? [];
    const stale = [1, 2].map((ordinal) => ({
      id: CheckpointId.make(`checkpoint:stale-${ordinal}`),
      threadId,
      scopeId: scope.id,
      runId,
      nodeId,
      parentCheckpointId: null,
      ordinalWithinScope: ordinal,
      appRunOrdinal: ordinal,
      ref: CheckpointRef.make(`ref:api-${ordinal}`),
      status: "ready" as const,
      files: [],
      parts: [
        { ...api!, ref: CheckpointRef.make(`ref:api-${ordinal}`), status: "ready" as const },
        // Captured where lib's worktree used to be; its current checkout is the scope's.
        {
          ...lib!,
          cwd: "/old/lib",
          ref: CheckpointRef.make(`ref:lib-${ordinal}`),
          status: "ready" as const,
        },
        { ...notes!, ref: null, status: "missing" as const },
        // A folder this scope no longer has keeps the checkout it was captured in.
        {
          key: "gone",
          cwd: "/gone",
          vcs: "git" as const,
          pathspecs: ["."],
          folders: [],
          ref: CheckpointRef.make(`ref:gone-${ordinal}`),
          status: "ready" as const,
        },
      ],
      capturedAt: createdAt,
    }));

    failAt.add("/gone");
    yield* checkpoints.deleteStaleRefs({ scope, checkpoints: stale });
    assert.deepStrictEqual(
      deleted.map((input) => `${input.cwd} ${input.checkpointRefs.join(" ")}`).sort(),
      [
        "/api ref:api-1 ref:api-1-refused-start ref:api-2 ref:api-2-refused-start",
        "/gone ref:gone-1 ref:gone-1-refused-start ref:gone-2 ref:gone-2-refused-start",
        "/lib ref:lib-1 ref:lib-1-refused-start ref:lib-2 ref:lib-2-refused-start",
      ],
    );

    failAt.add("/api");
    const failure = yield* checkpoints
      .deleteStaleRefs({ scope, checkpoints: stale })
      .pipe(Effect.flip);
    assert.equal(failure._tag, "CheckpointDeleteStaleRefsError");
  }).pipe(
    Effect.provide(
      mockedService({
        deleteCheckpointRefs: (input) =>
          Effect.suspend(() => {
            deleted.push(input);
            return failAt.has(input.cwd)
              ? Effect.fail(
                  new VcsProcessExitError({
                    operation: "test.delete",
                    command: "git update-ref",
                    cwd: input.cwd,
                    exitCode: 128,
                    detail: "not a git repository",
                  }),
                )
              : Effect.void;
          }),
      }),
    ),
  );
});

const VcsProcessTestLayer = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
const GitServiceLayer = CheckpointService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      IdAllocator.layer,
      CheckpointStore.layer.pipe(
        Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcessTestLayer))),
      ),
    ),
  ),
  Layer.provideMerge(VcsProcessTestLayer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-checkpoint-parts-test-" }),
  ),
  Layer.provideMerge(layerNoTrackedFolders),
);

it.layer(GitServiceLayer)("CheckpointService parts with git", (it) => {
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const process = yield* VcsProcess.VcsProcess;
      const result = yield* process.run({
        operation: "CheckpointService.test.git",
        command: "git",
        cwd,
        args,
      });
      return result.stdout.trim();
    });

  it.effect(
    "captures each checkout's member folders, leaving nested checkouts to their parts",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "checkpoint-parts-" });
        const mono = path.join(root, "mono");
        const inner = path.join(mono, "a", "inner");
        const notes = path.join(root, "notes");
        const alias = path.join(root, "deep-alias");
        const write = (file: string, contents: string) =>
          Effect.andThen(
            fileSystem.makeDirectory(path.dirname(file), { recursive: true }),
            fileSystem.writeFileString(file, contents),
          );
        const commitAll = (cwd: string) =>
          Effect.forEach(
            [
              ["init"],
              ["config", "user.email", "test@test.com"],
              ["config", "user.name", "Test"],
              ["add", "."],
              ["commit", "-m", "initial"],
            ],
            (args) => git(cwd, args),
            { discard: true },
          );
        for (const folder of ["a", "b", "c"]) {
          yield* write(path.join(mono, folder, "keep.txt"), `${folder}0`);
        }
        yield* write(path.join(mono, "a", "deep", "own.txt"), "deep0");
        yield* commitAll(mono);
        yield* write(path.join(inner, "x.txt"), "x0");
        yield* commitAll(inner);
        const originalInnerBranch = yield* git(inner, ["branch", "--show-current"]);
        yield* git(inner, ["switch", "-c", "inner-alternate"]);
        yield* write(path.join(inner, "x.txt"), "x on alternate");
        yield* git(inner, ["commit", "-am", "Alternate checkout"]);
        yield* git(inner, ["switch", originalInnerBranch]);
        yield* write(path.join(notes, "n.txt"), "n0");
        const realMono = yield* fileSystem.realPath(mono);
        const realInner = yield* fileSystem.realPath(inner);
        // Junctions let this directory-alias case run without Windows symlink privileges.
        yield* Effect.promise(() =>
          NodeFSP.symlink(path.join(mono, "a", "deep"), alias, "junction"),
        );

        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const thread = {
          worktreePath: null,
          workspaceFolders: [
            snapshotFolder(path.join(mono, "a"), "a", realMono, "a"),
            snapshotFolder(path.join(mono, "b"), "b", realMono, "b"),
            snapshotFolder(path.join(mono, "a", "deep"), "deep", realMono, "a/deep"),
            snapshotFolder(alias, "alias", realMono, "a/deep"),
            snapshotFolder(inner, "inner", realInner),
            snapshotFolder(notes, "notes", null),
          ],
        };
        const scope = yield* checkpoints.prepareRootRunScope({
          threadId,
          runId,
          rootNodeId: nodeId,
          providerThreadId,
          cwd: path.join(mono, "a"),
          thread,
          createdAt,
        });
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 });
        yield* write(path.join(mono, "a", "keep.txt"), "a1");
        yield* write(path.join(mono, "b", "new.txt"), "b1");
        yield* write(path.join(mono, "a", "deep", "own.txt"), "deep1");
        yield* write(path.join(mono, "c", "keep.txt"), "c1");
        yield* git(inner, ["switch", "inner-alternate"]);
        yield* write(path.join(inner, "x.txt"), "x1");
        yield* write(path.join(notes, "n.txt"), "n1");

        const checkpoint = yield* checkpoints.capture({
          scope,
          runId,
          nodeId,
          ordinalWithinScope: 1,
          appRunOrdinal: 1,
          capturedAt: createdAt,
        });

        assert.equal(scope.cwd, realMono);
        assert.equal(checkpoint.status, "ready");
        assert.deepStrictEqual(
          checkpoint.parts?.map((part) => [part.cwd, part.vcs, part.status]),
          [
            [realMono, "git", "ready"],
            [realInner, "git", "ready"],
            [notes, null, "missing"],
          ],
        );
        // Member folders come from the worktree, everything else from HEAD.
        assert.equal(yield* git(realMono, ["show", `${checkpoint.ref}:a/keep.txt`]), "a1");
        assert.equal(yield* git(realMono, ["show", `${checkpoint.ref}:b/new.txt`]), "b1");
        assert.equal(yield* git(realMono, ["show", `${checkpoint.ref}:c/keep.txt`]), "c0");
        assert.equal(
          yield* git(realMono, ["ls-tree", "-r", "--name-only", checkpoint.ref, "--", "a/inner"]),
          "",
        );
        const innerPart = checkpoint.parts?.[1];
        assert.isTrue(innerPart?.ref?.endsWith(`/part-${innerPart.key}/ordinal/1`));
        assert.equal(yield* git(realInner, ["show", `${innerPart?.ref}:x.txt`]), "x1");
        assert.deepStrictEqual(
          checkpoint.files.map((file) => file.path),
          ["a/keep.txt", "b/new.txt", "deep/own.txt", "inner/x.txt"],
        );
        const query = yield* CheckpointDiffQuery.make.pipe(
          Effect.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getCheckpointContext: () =>
                Effect.succeed({
                  runs: [{ id: runId, ordinal: 1, status: "completed" }],
                  checkpointScopes: [scope],
                  checkpoints: [checkpoint],
                }),
            }),
          ),
        );
        const diff = yield* query.getFullThreadDiff({ threadId, toTurnCount: 1 });
        assert.include(diff.diff, "-x on alternate");
        const headers = diff.diff.split("\n").filter((line) => line.startsWith("diff --git"));
        assert.deepStrictEqual(headers, [
          "diff --git a/a/keep.txt b/a/keep.txt",
          "diff --git a/b/new.txt b/b/new.txt",
          "diff --git a/deep/own.txt b/deep/own.txt",
          "diff --git a/inner/x.txt b/inner/x.txt",
        ]);

        // The nested member and checkout disappear after their first ready
        // checkpoints. Neither deletion belongs to the surviving parent.
        yield* fileSystem.remove(path.join(mono, "a", "deep"), { recursive: true });
        yield* fileSystem.remove(inner, { recursive: true });
        yield* write(path.join(mono, "a", "keep.txt"), "a2");
        const secondRunId = RunId.make("run:checkpoint-parts:2");
        const secondScope = yield* checkpoints.prepareRootRunScope({
          threadId,
          runId: secondRunId,
          rootNodeId: nodeId,
          providerThreadId,
          cwd: path.join(mono, "a"),
          thread,
          unavailableFolderPaths: [path.join(mono, "a", "deep"), alias, inner],
          createdAt,
        });
        const second = yield* checkpoints.capture({
          scope: secondScope,
          runId: secondRunId,
          nodeId,
          ordinalWithinScope: 2,
          appRunOrdinal: 2,
          capturedAt: createdAt,
        });
        assert.deepStrictEqual(
          second.files.map((file) => file.path),
          ["a/keep.txt"],
        );
        const secondQuery = yield* CheckpointDiffQuery.make.pipe(
          Effect.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getCheckpointContext: () =>
                Effect.succeed({
                  runs: [
                    { id: runId, ordinal: 1, status: "completed" },
                    { id: secondRunId, ordinal: 2, status: "completed" },
                  ],
                  checkpointScopes: [secondScope],
                  checkpoints: [checkpoint, second],
                }),
            }),
          ),
        );
        const turn = yield* secondQuery.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
        assert.deepStrictEqual(
          turn.diff.split("\n").filter((line) => line.startsWith("diff --git")),
          ["diff --git a/a/keep.txt b/a/keep.txt"],
        );
        const full = yield* secondQuery.getFullThreadDiff({ threadId, toTurnCount: 2 });
        assert.deepStrictEqual(
          full.diff.split("\n").filter((line) => line.startsWith("diff --git")),
          [
            "diff --git a/a/keep.txt b/a/keep.txt",
            "diff --git a/b/new.txt b/b/new.txt",
            "diff --git a/deep/own.txt b/deep/own.txt",
          ],
        );
      }),
  );
  it.effect("preflights every part before restoring files, leaving HEAD", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "checkpoint-restore-" });
      const write = (file: string, contents: string) =>
        Effect.andThen(
          fileSystem.makeDirectory(path.dirname(file), { recursive: true }),
          fileSystem.writeFileString(file, contents),
        );
      const repositories = ["app", "lib"].map((name) => path.join(root, name));
      for (const repository of repositories) {
        yield* write(path.join(repository, "file.txt"), "0");
        for (const args of [
          ["init"],
          ["config", "user.email", "test@test.com"],
          ["config", "user.name", "Test"],
          ["config", "core.autocrlf", "false"],
          ["add", "."],
          ["commit", "-m", "initial"],
        ]) {
          yield* git(repository, args);
        }
      }
      const [app, lib] = yield* Effect.forEach(repositories, (repository) =>
        fileSystem.realPath(repository),
      );
      const heads = yield* Effect.forEach([app!, lib!], (cwd) => git(cwd, ["rev-parse", "HEAD"]));
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId,
        runId,
        rootNodeId: nodeId,
        providerThreadId,
        cwd: app!,
        thread: {
          worktreePath: null,
          workspaceFolders: [snapshotFolder(app!, "app", app!), snapshotFolder(lib!, "lib", lib!)],
        },
        createdAt,
      });
      const checkpoint = yield* checkpoints.capture({
        scope,
        runId,
        nodeId,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        capturedAt: createdAt,
      });
      const [appPart, libPart] = checkpoint.parts ?? [];
      const withLib = (part: Partial<NonNullable<typeof libPart>>) => ({
        ...checkpoint,
        parts: [appPart!, { ...libPart!, ...part }],
      });
      const edit = Effect.forEach(
        [app!, lib!],
        (cwd) =>
          Effect.andThen(
            write(path.join(cwd, "file.txt"), "1"),
            write(path.join(cwd, "new.txt"), "1"),
          ),
        { discard: true },
      );
      const assertRestored = (cwd: string, restored: boolean) =>
        Effect.gen(function* () {
          assert.equal(
            yield* fileSystem.readFileString(path.join(cwd, "file.txt")),
            restored ? "0" : "1",
          );
          assert.equal(yield* fileSystem.exists(path.join(cwd, "new.txt")), !restored);
        });

      assert.isUndefined(yield* checkpoints.preflightRestore({ scope, checkpoint }));
      assert.deepStrictEqual(
        yield* checkpoints.preflightRestore({
          scope,
          checkpoint: { ...withLib({ status: "error" }), status: "error" },
        }),
        { reason: "not-ready", folders: ["lib"] },
      );
      assert.deepStrictEqual(
        yield* checkpoints.preflightRestore({
          scope,
          checkpoint: withLib({ cwd: path.join(root, "moved") }),
        }),
        { reason: "missing-checkout", folders: ["lib"] },
      );
      const missingRef = withLib({ ref: CheckpointRef.make("refs/t3/checkpoints/missing") });
      assert.deepStrictEqual(
        yield* checkpoints.preflightRestore({ scope, checkpoint: missingRef }),
        {
          reason: "missing-ref",
          folders: ["lib"],
        },
      );

      yield* edit;
      const failure = yield* checkpoints
        .restoreParts({ scope, checkpoint: missingRef })
        .pipe(Effect.flip);
      assert.equal(failure._tag, "CheckpointRestoreError");
      if (failure._tag === "CheckpointRestoreError") {
        assert.deepStrictEqual(failure.restoredFolders, []);
        assert.deepStrictEqual(failure.unrestoredFolders, ["app", "lib"]);
      }
      yield* assertRestored(app!, false);
      yield* assertRestored(lib!, false);

      yield* git(app!, ["add", "file.txt"]);
      const appIndex = yield* git(app!, ["ls-files", "--stage"]);
      const lock = path.resolve(
        lib!,
        (yield* git(lib!, ["rev-parse", "--git-path", "index.lock"])).trim(),
      );
      yield* fileSystem.writeFileString(lock, "");
      assert.equal(
        (yield* checkpoints.restoreParts({ scope, checkpoint }).pipe(Effect.flip))._tag,
        "CheckpointRestoreError",
      );
      yield* assertRestored(app!, false);
      yield* assertRestored(lib!, false);
      assert.equal(yield* git(app!, ["ls-files", "--stage"]), appIndex);
      yield* fileSystem.remove(lock);

      yield* checkpoints.restoreParts({ scope, checkpoint });
      yield* assertRestored(app!, true);
      yield* assertRestored(lib!, true);
      assert.deepStrictEqual(
        yield* Effect.forEach([app!, lib!], (cwd) => git(cwd, ["rev-parse", "HEAD"])),
        heads,
      );
    }),
  );

  it.effect("drops member folders git ignores or that vanished, instead of failing the part", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "checkpoint-ignored-" });
      const mono = path.join(root, "mono");
      const write = (file: string, contents: string) =>
        Effect.andThen(
          fileSystem.makeDirectory(path.dirname(file), { recursive: true }),
          fileSystem.writeFileString(file, contents),
        );
      const commitAll = (cwd: string) =>
        Effect.forEach(
          [
            ["init"],
            ["config", "user.email", "test@test.com"],
            ["config", "user.name", "Test"],
            ["add", "."],
            ["commit", "-m", "initial"],
          ],
          (args) => git(cwd, args),
          { discard: true },
        );
      yield* write(path.join(mono, ".gitignore"), "libs/child/\n.scratch/\n");
      yield* write(path.join(mono, "a", "keep.txt"), "a0");
      yield* write(path.join(mono, "libs", "readme.txt"), "l0");
      yield* commitAll(mono);
      // A nested repo the parent ignores, an ignored folder, and an untracked one.
      yield* write(path.join(mono, "libs", "child", "x.txt"), "x0");
      yield* commitAll(path.join(mono, "libs", "child"));
      yield* write(path.join(mono, ".scratch", "s.txt"), "s0");
      yield* write(path.join(mono, "gone", "g.txt"), "g0");
      const realMono = yield* fileSystem.realPath(mono);
      const realChild = yield* fileSystem.realPath(path.join(mono, "libs", "child"));
      const folder = (name: string, prefix: string) =>
        snapshotFolder(path.join(mono, ...prefix.split("/")), name, realMono, prefix);

      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId,
        runId,
        rootNodeId: nodeId,
        providerThreadId,
        cwd: path.join(mono, "a"),
        thread: {
          worktreePath: null,
          workspaceFolders: [
            folder("a", "a"),
            folder("libs", "libs"),
            folder("scratch", ".scratch"),
            folder("gone", "gone"),
            snapshotFolder(path.join(mono, "libs", "child"), "child", realChild),
          ],
        },
        createdAt,
      });
      assert.deepStrictEqual(scope.parts?.[0]?.pathspecs, [
        ":(literal)a",
        ":(literal)libs",
        ":(literal).scratch",
        ":(literal)gone",
        ":(exclude,literal)libs/child",
      ]);
      yield* write(path.join(mono, "a", "keep.txt"), "a1");
      yield* write(path.join(mono, "libs", "readme.txt"), "l1");
      yield* fileSystem.remove(path.join(mono, "gone"), { recursive: true });

      const checkpoint = yield* checkpoints.capture({
        scope,
        runId,
        nodeId,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        capturedAt: createdAt,
      });

      assert.equal(checkpoint.status, "ready");
      assert.equal(yield* git(realMono, ["show", `${checkpoint.ref}:a/keep.txt`]), "a1");
      assert.equal(yield* git(realMono, ["show", `${checkpoint.ref}:libs/readme.txt`]), "l1");
      assert.equal(
        yield* git(realMono, [
          "ls-tree",
          "-r",
          "--name-only",
          checkpoint.ref,
          "--",
          ".scratch",
          "gone",
          "libs/child",
        ]),
        "",
      );
    }),
  );
});

it.effect(
  "skips unsupported baseline and turn checkpoints without swallowing capture failures",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("capture-failure", "/repo/ignored");
      for (const captureError of [
        new VcsProcessTimeoutError({
          operation: "test.capture",
          command: "git",
          cwd: scope.cwd,
          timeoutMs: 30000,
        }),
        new VcsUnsupportedOperationError({
          operation: "test.capture",
          kind: "git",
          detail: "The workspace directory is ignored by its Git repository.",
        }),
      ]) {
        const layerTest = CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              layerNoTrackedFolders,
              checkpointStoreTestLayer({
                isGitRepository: () => Effect.succeed(true),
                hasCheckpointRef: () => Effect.succeed(false),
                captureCheckpoint: () => Effect.fail(captureError),
              }),
            ),
          ),
          Layer.provideMerge(NodeCrypto.layer),
        );
        yield* Effect.gen(function* () {
          const checkpoints = yield* CheckpointService.CheckpointServiceV2;
          const baseline = yield* Effect.result(
            checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 }),
          );
          const checkpoint = yield* checkpoints.capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          });

          assert.deepEqual(
            { baseline: baseline._tag, turn: checkpoint.status, files: checkpoint.files },
            captureError._tag === "VcsUnsupportedOperationError"
              ? { baseline: "Success", turn: "missing", files: [] }
              : { baseline: "Failure", turn: "error", files: [] },
          );
          if (baseline._tag === "Failure") {
            assert.strictEqual(baseline.failure.cause, captureError);
          } else {
            const materialized = yield* checkpoints.materializeBaselineCheckpoint({
              scope,
              ordinalWithinScope: 0,
              nodeId: scope.nodeId,
              capturedAt: scope.createdAt,
            });
            assert.strictEqual(materialized.status, "missing");
          }
        }).pipe(Effect.provide(layerTest));
      }
    }),
);

it.effect(
  "after a turn over the size limit, turns start without a snapshot and files still rewind",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("oversized", "/repo/oversized");
      const repository = scopeFor("oversized-repository", "/repo/oversized/tracked", {
        kind: "manual",
        ordinalWithinParent: 1,
        advancesAppRunCount: false,
      });
      const oversized = yield* Ref.make(true);
      const cleanHead = yield* Ref.make<string | null>(null);
      const captures = yield* Ref.make<ReadonlyArray<string>>([]);
      const headRefs = new Set<string>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            workspaceFoldersTestLayer({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    { name: "fresh", path: "/repo/oversized/fresh", isGitRepository: true },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            checkpointStoreTestLayer({
              isGitRepository: () => Effect.succeed(true),
              hasCheckpointRef: ({ checkpointRef }) =>
                Effect.succeed(checkpointRef.endsWith("/0") || headRefs.has(checkpointRef)),
              resolveCleanHead: () => Ref.get(cleanHead),
              copyCheckpointRefIfUnchanged: () => Effect.succeed(false),
              captureHeadCheckpoint: ({ checkpointRef }) =>
                Effect.sync(() => {
                  headRefs.add(checkpointRef);
                }),
              markCheckpointScope: ({ markRef }) =>
                Effect.sync(() => {
                  headRefs.add(markRef);
                }),
              saveIndex: () => Effect.succeed(Effect.void),
              restoreCheckpoint: () => Effect.succeed(true),
              deleteCheckpointRefs: () => Effect.void,
              captureCheckpoint: ({ cwd, checkpointRef, anySize }) =>
                Effect.gen(function* () {
                  const name = checkpointRef.slice(checkpointRef.lastIndexOf("/") + 1);
                  yield* Ref.update(captures, (seen) => [...seen, name]);
                  if ((yield* Ref.get(oversized)) && !anySize) {
                    return yield* new VcsCheckpointSizeLimitError({
                      operation: "test.capture",
                      cwd,
                      limit: 1,
                      observed: 2,
                    });
                  }
                  return null;
                }),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );
      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const endTurn = (ordinal: number) =>
          checkpoints.capture({
            scope,
            ordinalWithinScope: ordinal,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: ordinal,
            capturedAt: scope.createdAt,
          });

        assert.strictEqual((yield* endTurn(1)).status, "error");
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 1 });
        assert.deepEqual(yield* Ref.get(captures), ["1"]);

        const start = yield* checkpoints.materializeBaselineCheckpoint({
          scope,
          ordinalWithinScope: 0,
          nodeId: scope.nodeId,
          capturedAt: scope.createdAt,
        });
        yield* checkpoints.restore({ targets: [{ scope, checkpoint: start }], scopes: [scope] });
        assert.deepEqual(yield* Ref.get(captures), ["1", "pre-rewind"]);

        // A tracked repository's next turn is recorded even when it ends clean, or a rewind past it
        // would take a later turn's start for the state before it.
        let hitSizeLimit = false;
        const endRepositoryTurn = (
          ordinalWithinScope: number,
          scope = repository,
          baselineRecorded = true,
        ) =>
          checkpoints
            .captureRepository({
              scope,
              runId: repository.runId!,
              nodeId: repository.nodeId!,
              ordinalWithinScope,
              capturedAt: repository.createdAt,
              baselineCapturedAt: repository.createdAt,
              baselineRecorded,
            })
            .pipe(
              Effect.tap((recorded) =>
                Effect.gen(function* () {
                  hitSizeLimit = Option.isSome(recorded)
                    ? yield* checkpoints.hitSizeLimit(recorded.value.checkpoint)
                    : false;
                }),
              ),
              Effect.map(Option.map(({ checkpoint }) => checkpoint.status)),
            );
        assert.deepEqual(yield* endRepositoryTurn(2), Option.some("error"));
        yield* Ref.set(cleanHead, "committed");
        assert.deepEqual(yield* endRepositoryTurn(3), Option.some("ready"));

        // So is one whose first refusal in this process came at turn start, as after a restart.
        const thread = { projectId: ProjectId.make("project:oversized"), worktreePath: null };
        const [fresh] = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
        yield* Ref.set(cleanHead, null);
        // The thread's own folder is refused as well, which fails the call.
        yield* Effect.flip(checkpoints.captureBaseline({ scope, ordinalWithinScope: 3, thread }));
        yield* Ref.set(cleanHead, "committed");
        assert.deepEqual(yield* endRepositoryTurn(4, fresh, false), Option.some("ready"));
        // The capture runs again when its events did not commit, and must record the turn again.
        assert.deepEqual(yield* endRepositoryTurn(4, fresh, false), Option.some("ready"));
        assert.isTrue(hitSizeLimit);
        // A turn whose start fit has no such mark.
        assert.deepEqual(yield* endRepositoryTurn(6, fresh, false), Option.none());

        // Turn 8 became a steer and left no record, so turn 9 has only its own mark: its start was
        // not tried again after turn 7 was refused.
        yield* Ref.set(cleanHead, null);
        assert.deepEqual(yield* endRepositoryTurn(7, fresh, false), Option.some("error"));
        yield* Ref.set(captures, []);
        yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 8, thread })
          .pipe(Effect.ignore);
        // Only the thread's own folder tries.
        assert.deepEqual(yield* Ref.get(captures), ["8"]);
        yield* Ref.set(cleanHead, "committed");
        for (const _attempt of ["first", "again"]) {
          assert.deepEqual(yield* endRepositoryTurn(9, fresh, false), Option.some("ready"));
        }

        // After a restart a large file can also run out the baseline's time before its size is
        // known, which leaves only the refused turn's record to go by.
        const restarted = {
          ...repository,
          id: CheckpointScopeId.make("checkpoint-scope:restarted"),
        };
        assert.deepEqual(yield* endRepositoryTurn(3, restarted), Option.some("ready"));
        yield* Ref.set(captures, []);

        // Snapshots at turn start return once a turn fits again.
        yield* Ref.set(oversized, false);
        assert.strictEqual((yield* endTurn(2)).status, "ready");
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 3 });
        assert.deepEqual(yield* Ref.get(captures), ["2", "3"]);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect("a failed background preparation can retry only after a checkpoint succeeds", () =>
  Effect.gen(function* () {
    const cwd = "/repo/slow";
    const timeout = new VcsProcessTimeoutError({
      operation: "test.capture",
      command: "git",
      cwd,
      timeoutMs: 30_000,
    });
    const attempts = yield* Ref.make(0);
    const tooLarge = new VcsCheckpointSizeLimitError({
      operation: "test.capture",
      cwd,
      limit: 1,
      observed: 2,
    });
    const prepare = Ref.updateAndGet(attempts, (n) => n + 1).pipe(
      Effect.flatMap((attempt) => Effect.fail(attempt === 2 ? tooLarge : timeout)),
    );
    let canStage = false;
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            captureCheckpoint: ({ onStagingTimeout }) => {
              if (canStage) return Effect.succeed(null);
              onStagingTimeout?.(prepare);
              return Effect.fail(timeout);
            },
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const rootNodeId = NodeId.make("node:slow");
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("thread:slow"),
        runId: RunId.make("run:slow"),
        rootNodeId,
        providerThreadId: ProviderThreadId.make("provider-thread:slow"),
        cwd,
        createdAt: yield* DateTime.now,
      });
      const capture = (ordinal: number, from = scope) =>
        checkpoints.capture({
          scope: from,
          runId: scope.runId,
          nodeId: rootNodeId,
          ordinalWithinScope: ordinal,
          appRunOrdinal: ordinal,
          capturedAt: scope.createdAt,
        });

      assert.strictEqual((yield* capture(1)).status, "error");
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(yield* Ref.get(attempts), 1);
      const timedOut = yield* capture(2);
      assert.strictEqual(timedOut.status, "error");
      assert.isFalse(yield* checkpoints.hitSizeLimit(timedOut));
      yield* TestClock.adjust(0);
      assert.strictEqual(yield* Ref.get(attempts), 1);

      canStage = true;
      assert.strictEqual((yield* capture(3)).status, "ready");
      canStage = false;
      assert.strictEqual((yield* capture(4)).status, "error");
      yield* TestClock.adjust(0);
      assert.strictEqual(yield* Ref.get(attempts), 2);

      // Only the preparation got to measure the folder, so its refusal explains the next timeout.
      const explained = yield* capture(5);
      assert.strictEqual(explained.status, "error");
      assert.isTrue(yield* checkpoints.hitSizeLimit(explained));
      assert.strictEqual(yield* Ref.get(attempts), 2);
      // Another thread in the folder may save its first checkpoint at any size, so it tries itself.
      const other = scopeFor("slow-other", cwd);
      const first = yield* capture(1, other);
      assert.strictEqual(first.status, "error");
      yield* TestClock.adjust(0);
      assert.isFalse(yield* checkpoints.hitSizeLimit(first));
      assert.strictEqual(yield* Ref.get(attempts), 3);
      canStage = true;
      const saved = yield* capture(6);
      assert.strictEqual(saved.status, "ready");
      assert.isFalse(yield* checkpoints.hitSizeLimit(saved));
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect.each(["legacy", "multipart"] as const)(
  "bounds a slow baseline snapshot but waits for an in-flight capture of the same ref (%s)",
  (layout) =>
    Effect.gen(function* () {
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("checkpoint-scope:slow-baseline"),
        threadId: ThreadId.make("thread:slow-baseline"),
        runId: RunId.make("run:slow-baseline:1"),
        nodeId: NodeId.make("node:slow-baseline:1"),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make("provider-thread:slow-baseline"),
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/repo/slow",
        createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
        ...(layout === "multipart"
          ? {
              parts: [
                {
                  key: "primary",
                  cwd: "/repo/slow",
                  vcs: "git" as const,
                  pathspecs: ["."],
                  folders: [],
                },
                {
                  key: "fast",
                  cwd: "/repo/fast",
                  vcs: "git" as const,
                  pathspecs: ["."],
                  folders: [],
                },
              ],
            }
          : {}),
      };
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const snapshots = yield* Ref.make(0);
      const firstSnapshotStarted = yield* Deferred.make<void>();
      const baselineSnapshots = yield* Queue.unbounded<void>();
      const releaseBaselineSnapshot = yield* Deferred.make<void>();
      const releaseSnapshot = yield* Deferred.make<void>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerNoTrackedFolders,
            checkpointStoreTestLayer({
              isGitRepository: () => Effect.succeed(true),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
              captureCheckpoint: ({ cwd, checkpointRef }) =>
                cwd === "/repo/fast"
                  ? Ref.update(refs, (current) => new Set([...current, checkpointRef])).pipe(
                      Effect.as(null),
                    )
                  : Effect.gen(function* () {
                      const count = yield* Ref.updateAndGet(snapshots, (count) => count + 1);
                      if (count === 1) {
                        yield* Deferred.succeed(firstSnapshotStarted, undefined);
                        yield* Deferred.await(releaseSnapshot);
                      } else {
                        yield* Queue.offer(baselineSnapshots, undefined);
                        yield* Deferred.await(releaseBaselineSnapshot);
                      }
                      yield* Ref.update(refs, (current) => new Set([...current, checkpointRef]));
                      return null;
                    }),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        // A stopped run's post-turn capture writes the next run's baseline ref while holding the lock.
        const postTurn = yield* checkpoints
          .capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(firstSnapshotStarted);
        const waitingBaseline = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 1 })
          .pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.succeed(releaseSnapshot, undefined);
        assert.strictEqual((yield* Fiber.join(postTurn)).status, "ready");
        assert.strictEqual((yield* Fiber.join(waitingBaseline))._tag, "Success");

        for (const ordinalWithinScope of [2, 3]) {
          const slowBaseline = yield* checkpoints
            .captureBaseline({ scope, ordinalWithinScope })
            .pipe(Effect.result, Effect.forkChild);
          yield* Queue.take(baselineSnapshots);
          yield* TestClock.adjust("5 seconds");
          const result = yield* Fiber.join(slowBaseline);
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure") {
            assert.isTrue(Cause.isTimeoutError(result.failure.cause));
          }
        }
        const backedOffBaseline = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 4 })
          .pipe(Effect.result, Effect.forkChild);
        if (layout === "multipart") {
          yield* Queue.take(baselineSnapshots);
          yield* TestClock.adjust("5 seconds");
        }
        assert.strictEqual(
          (yield* Fiber.join(backedOffBaseline))._tag,
          layout === "multipart" ? "Failure" : "Success",
        );
        assert.strictEqual(yield* Ref.get(snapshots), layout === "multipart" ? 4 : 3);
        assert.strictEqual((yield* Ref.get(refs)).size, layout === "multipart" ? 5 : 1);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect.each([
  { label: "a reused checkpoint", source: 2, copy: true, calls: ["copy"] },
  { label: "a declined copy", source: 2, copy: false, calls: ["copy", "snapshot"] },
])("baselines a turn after steered queued messages with $label", (row) =>
  Effect.gen(function* () {
    const scope = scopeFor("queue-gap", "/repo/queue-gap");
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(false),
            copyCheckpointRef: () => record("copy").pipe(Effect.as(row.copy)),
            captureCheckpoint: () => record("snapshot").pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const baseline = yield* checkpoints
        .captureBaseline({ scope, ordinalWithinScope: 4, sourceOrdinalWithinScope: row.source })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(baseline);
      assert.deepEqual(yield* Ref.get(calls), row.calls);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "asks Git about a tracked repository once a turn and snapshots it only when changed",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("repositories", "/wrapper");
      const thread = { projectId: ProjectId.make("project:repositories"), worktreePath: null };
      const repositories = Array.from({ length: 30 }, (_, index) => `/wrapper/repo-${index}`);
      const [slowRepository, changedRepository] = [repositories[7]!, repositories[3]!];
      const unreadableRepository = repositories[5]!;
      const startHead = "a".repeat(40);
      const heads = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
      const slow = yield* Ref.make(true);
      const slowStarted = yield* Deferred.make<void>();
      const othersSeen = yield* Deferred.make<void>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            workspaceFoldersTestLayer({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    ...repositories.map((path) => ({
                      name: path,
                      path,
                      isGitRepository: true,
                      // The first is a task folder's worktree of a tracked checkout elsewhere.
                      ...(path === repositories[0] ? { repositoryPath: "/tracked/repo-0" } : {}),
                    })),
                    { name: "notes", path: "/wrapper/notes", isGitRepository: false },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            checkpointStoreTestLayer({
              isGitRepository: (cwd) => record(`probe ${cwd}`).pipe(Effect.as(cwd !== "/wrapper")),
              resolveCleanHead: (cwd) =>
                Effect.gen(function* () {
                  // One repository is too slow for the turn to wait on.
                  if (cwd === slowRepository && (yield* Ref.get(slow))) {
                    yield* Deferred.succeed(slowStarted, undefined);
                    yield* Effect.sleep("1 minute");
                  }
                  yield* record(`status ${cwd}`);
                  if ((yield* Ref.get(calls)).length === repositories.length - 1) {
                    yield* Deferred.succeed(othersSeen, undefined);
                  }
                  return (yield* Ref.get(heads)).get(cwd) ?? startHead;
                }),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
              captureHeadCheckpoint: ({ cwd, head, checkpointRef }) =>
                record(`snapshot ${cwd} at ${head[0]}`).pipe(
                  Effect.andThen(
                    Ref.update(refs, (current) => new Set([...current, checkpointRef])),
                  ),
                ),
              diffCheckpoints: ({ cwd }) =>
                cwd === unreadableRepository
                  ? Effect.fail(
                      new VcsProcessExitError({
                        operation: "test.diff",
                        command: "git",
                        cwd,
                        exitCode: 128,
                        detail: "fatal: unable to read tree",
                      }),
                    )
                  : Effect.succeed("1\t0\tfile.ts\0"),
              listAuthoredPaths: () => Effect.succeed(null),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const scopes = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
        // The plain folder gets no scope.
        assert.deepEqual(
          scopes.map((repository) => repository.cwd),
          repositories,
        );
        // A scope works in the thread's checkout and is known by the tracked folder it stands for.
        assert.deepEqual(
          scopes.slice(0, 2).map((repository) => repository.repositoryPath),
          ["/tracked/repo-0", repositories[1]],
        );
        const captureAll = (ordinalWithinScope: number) =>
          Effect.forEach(scopes, (repository) =>
            checkpoints.captureRepository({
              scope: repository,
              runId: scope.runId!,
              nodeId: scope.nodeId,
              ordinalWithinScope,
              capturedAt: scope.createdAt,
              baselineCapturedAt: scope.createdAt,
              baselineRecorded: false,
            }),
          );

        // Every baseline shares the turn's budget; the slow repository is left without one.
        const firstTurn = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 0, thread })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(slowStarted);
        yield* Deferred.await(othersSeen);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(firstTurn);
        yield* Ref.set(slow, false);

        // A turn that changes nothing writes nothing and records nothing.
        assert.isTrue((yield* captureAll(1)).every(Option.isNone));
        assert.isFalse((yield* Ref.get(calls)).some((call) => call.startsWith("snapshot")));

        // The next turn starts from what each repository's last run ended with, so only the
        // thread's own folder is read.
        yield* Ref.set(calls, []);
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 1, thread });
        assert.deepEqual(yield* Ref.get(calls), ["probe /wrapper"]);

        // The turn commits in two repositories: each baseline is snapshotted from where it started.
        // One of them cannot list what changed, which is not the same as nothing having changed.
        yield* Ref.set(
          heads,
          new Map([
            [changedRepository, "b".repeat(40)],
            [unreadableRepository, "b".repeat(40)],
          ]),
        );
        yield* Ref.set(calls, []);
        const recorded = (yield* captureAll(2)).flatMap(Option.toArray);
        assert.deepEqual(
          recorded.map(({ baseline, checkpoint }) => ({
            cwd: scopes.find((repository) => repository.id === checkpoint.scopeId)?.cwd,
            baseline: baseline?.ordinalWithinScope,
            ordinal: checkpoint.ordinalWithinScope,
            files: checkpoint.files.map((file) => file.path),
          })),
          [
            { cwd: changedRepository, baseline: 1, ordinal: 2, files: ["file.ts"] },
            { cwd: unreadableRepository, baseline: 1, ordinal: 2, files: [] },
          ],
        );
        assert.deepEqual(
          (yield* Ref.get(calls)).filter((call) => call.startsWith("snapshot")),
          [changedRepository, unreadableRepository].flatMap((cwd) => [
            `snapshot ${cwd} at a`,
            `snapshot ${cwd} at b`,
          ]),
        );
        assert.lengthOf(
          (yield* Ref.get(calls)).filter((call) => call.startsWith("status")),
          repositories.length,
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

// A project can hold dozens of repositories with work in progress that a turn never touches.
it.effect("copies the baseline of a repository whose uncommitted work a turn left alone", () =>
  Effect.gen(function* () {
    const repository = scopeFor("untouched", "/wrapper/untouched", {
      kind: "manual",
      ordinalWithinParent: 1,
      advancesAppRunCount: false,
    });
    const untouched = yield* Ref.make(true);
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const ordinal = (checkpointRef: string) => checkpointRef.slice(checkpointRef.lastIndexOf("/"));
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            resolveCleanHead: () => Effect.succeed(null),
            hasCheckpointRef: () => Effect.succeed(true),
            copyCheckpointRefIfUnchanged: ({ fromCheckpointRef, toCheckpointRef, excludePaths }) =>
              record(
                `copy ${ordinal(fromCheckpointRef)} to ${ordinal(toCheckpointRef)} without ${excludePaths?.join()}`,
              ).pipe(Effect.andThen(Ref.get(untouched))),
            captureCheckpoint: () => record("snapshot").pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const captureTurn = (ordinalWithinScope: number) =>
        checkpoints.captureRepository({
          scope: repository,
          runId: repository.runId!,
          nodeId: repository.nodeId!,
          ordinalWithinScope,
          capturedAt: repository.createdAt,
          baselineCapturedAt: repository.createdAt,
          baselineRecorded: true,
          excludePaths: ["nested"],
        });

      assert.isTrue(Option.isNone(yield* captureTurn(1)));
      assert.deepEqual(yield* Ref.get(calls), ["copy /0 to /1 without nested"]);

      // Once a turn changes it, the repository is snapshotted as before.
      yield* Ref.set(untouched, false);
      yield* captureTurn(2);
      assert.deepEqual((yield* Ref.get(calls)).slice(1), [
        "copy /1 to /2 without nested",
        "snapshot",
      ]);
    }).pipe(Effect.provide(layerTest));
  }),
);
