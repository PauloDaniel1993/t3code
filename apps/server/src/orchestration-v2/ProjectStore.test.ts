import { assert, it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type {
  ApplicationProjectCreatedPayload,
  ApplicationProjectEvent,
  ApplicationProjectMetaUpdatedPayload,
} from "@t3tools/contracts/applicationEvent";

const now = "2026-03-24T00:00:00.000Z";
const eventBase = (projectId: ProjectId, eventId: string) => ({
  eventId: EventId.make(eventId),
  aggregateKind: "project" as const,
  aggregateId: projectId,
  occurredAt: now,
  commandId: null,
  causationEventId: null,
  correlationId: null,
  metadata: {},
});
const created = (
  projectId: ProjectId,
  payload: Partial<ApplicationProjectCreatedPayload> = {},
) => ({
  ...eventBase(projectId, `${projectId}:created`),
  type: "project.created" as const,
  payload: {
    projectId,
    title: "Project",
    workspaceRoot: `/tmp/${projectId}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: now,
    updatedAt: now,
    ...payload,
  },
});
const metaUpdated = (
  projectId: ProjectId,
  eventId: string,
  payload: Omit<ApplicationProjectMetaUpdatedPayload, "projectId" | "updatedAt">,
) => ({
  ...eventBase(projectId, eventId),
  type: "project.meta-updated" as const,
  payload: { projectId, updatedAt: now, ...payload },
});

it.layer(
  Layer.mergeAll(ProjectStore.layer, OrchestrationEventStore.layer).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
)("ProjectStoreV2", (it) => {
  it.effect("keeps pin and archive times and tracked folders across later updates", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      const projectId = ProjectId.make("project-organized");
      const at = "2026-03-24T00:00:00.000Z";
      const event = { aggregateKind: "project", aggregateId: projectId, occurredAt: at } as const;
      const meta = { commandId: null, causationEventId: null, correlationId: null, metadata: {} };
      const trackedFolders = [{ path: "/tmp/project-shared", name: "Shared" }];
      yield* projects.apply({
        ...event,
        ...meta,
        sequence: 1,
        eventId: EventId.make("event-organized-created"),
        type: "project.created",
        payload: {
          projectId,
          title: "Organized",
          workspaceRoot: "/tmp/project-organized",
          defaultModelSelection: null,
          scripts: [],
          createdAt: at,
          updatedAt: at,
        },
      });
      yield* projects.apply({
        ...event,
        ...meta,
        sequence: 2,
        eventId: EventId.make("event-organized-pinned"),
        type: "project.meta-updated",
        payload: { projectId, pinnedAt: at, archivedAt: at, trackedFolders, updatedAt: at },
      });
      yield* projects.apply({
        ...event,
        ...meta,
        sequence: 3,
        eventId: EventId.make("event-organized-renamed"),
        type: "project.meta-updated",
        payload: { projectId, title: "Renamed", updatedAt: at },
      });
      const project = Option.getOrNull(yield* projects.get(projectId));
      assert.strictEqual(project?.pinnedAt, at);
      assert.strictEqual(project?.archivedAt, at);
      assert.deepStrictEqual(project?.trackedFolders, trackedFolders);
    }),
  );

  it.effect("finds plain projects by root, and linked ones by workspace file", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      const linked = ProjectId.make("project-lookup-linked");
      const plain = ProjectId.make("project-lookup-plain");
      const root = "C:\\Lookup\\app";
      yield* projects.apply({
        sequence: 1,
        ...created(linked, {
          workspaceRoot: root,
          workspaceFile: "C:\\Lookup\\Team.code-workspace",
          folders: [{ path: root, name: "app" }],
        }),
      });

      // A linked project never owns its root, unless a caller asks for it by cwd.
      assert.isTrue(Option.isNone(yield* projects.findActiveByWorkspaceRoot(root)));
      const byCwd = () => projects.findActiveByWorkspaceRoot(root, { includeLinked: true });
      assert.equal(Option.getOrThrow(yield* byCwd()).projectId, linked);
      yield* projects.apply({ sequence: 2, ...created(plain, { workspaceRoot: root }) });
      assert.equal(Option.getOrThrow(yield* byCwd()).projectId, plain);

      // One Windows file in any case is one workspace file.
      const byFile = (file: string) => projects.findActiveByWorkspaceFile(file);
      assert.equal(
        Option.getOrThrow(yield* byFile("c:\\lookup\\team.code-workspace")).projectId,
        linked,
      );
      assert.isTrue(Option.isNone(yield* byFile("C:\\Lookup\\Other.code-workspace")));

      const byId = ProjectId.make("project-lookup-explicit");
      yield* projects.apply({ sequence: 3, ...created(byId) });
      yield* projects.apply({ sequence: 4, ...created(ProjectId.make("project-lookup-ignored")) });
      const tracking = ProjectId.make("project-lookup-tracking");
      yield* projects.apply({
        sequence: 5,
        ...created(tracking, { trackedFolders: [{ path: root, name: "app" }] }),
      });
      const affected = yield* projects.listShells({
        affectedBy: { workspaceRoots: [root], projectIds: [byId] },
      });
      assert.sameMembers(
        affected.map((project) => project.id),
        [plain, linked, byId, tracking],
      );
      const memberOnly = yield* projects.listShells({
        affectedBy: { workspaceRoots: [], projectIds: [] },
      });
      assert.deepEqual(
        memberOnly.map((project) => project.id),
        [linked],
      );
    }),
  );

  it.effect("keeps workspace-file fields off plain project shells", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      const projectId = ProjectId.make("project-plain");
      yield* projects.apply({ sequence: 1, ...created(projectId) });

      const row = Option.getOrThrow(yield* projects.get(projectId));
      assert.isNull(row.workspaceFile);
      assert.isNull(row.folders);
      const shell = Option.getOrThrow(yield* projects.getShell(projectId));
      for (const field of ["workspaceFile", "folders", "workspaceFileStatus"]) {
        assert.isFalse(Object.hasOwn(shell, field), field);
      }
    }),
  );

  it.effect("serves a linked project's folders with labels, and unlinking survives replay", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project-linked");
      const folders = [
        { path: "C:\\work\\app", name: "app" },
        { uri: "vscode-remote://ssh-remote+devbox/srv/app", name: "app" },
        { path: "C:\\work\\docs", name: "Docs" },
      ];
      const commit = (event: OrchestrationEventStore.UnsequencedProjectEvent) =>
        events.appendProjectEvent(event).pipe(Effect.tap(projects.apply));

      const first = yield* commit(
        created(projectId, {
          workspaceRoot: "C:\\work\\app",
          workspaceFile: "C:\\work\\app.code-workspace",
          folders,
        }),
      );
      assert.deepEqual(Option.getOrThrow(yield* projects.getShell(projectId)).folders, [
        { path: "C:\\work\\app", name: "app", label: "app" },
        { uri: "vscode-remote://ssh-remote+devbox/srv/app", name: "app", label: "app-2" },
        { path: "C:\\work\\docs", name: "Docs", label: "Docs" },
      ]);
      assert.equal(
        Option.getOrThrow(yield* projects.getShell(projectId)).workspaceFile,
        "C:\\work\\app.code-workspace",
      );

      // A metadata-only update leaves the link alone.
      yield* commit(metaUpdated(projectId, "project-linked:renamed", { title: "Renamed" }));
      const renamed = Option.getOrThrow(yield* projects.get(projectId));
      assert.equal(renamed.workspaceFile, "C:\\work\\app.code-workspace");
      assert.deepEqual(renamed.folders, folders);

      const last = yield* commit(
        metaUpdated(projectId, "project-linked:unlinked", { workspaceFile: null, folders: null }),
      );
      const unlinked = Option.getOrThrow(yield* projects.get(projectId));
      assert.isNull(unlinked.workspaceFile);
      assert.isNull(unlinked.folders);
      assert.equal(unlinked.workspaceRoot, "C:\\work\\app");
      const plainShell = Option.getOrThrow(yield* projects.getShell(projectId));
      assert.isFalse(Object.hasOwn(plainShell, "folders"));

      // Rebuild the row from the stored events: the unlink's nulls must not
      // decode as "unchanged", which would bring the folders back.
      const replayed = Array.from(
        yield* events
          .readApplicationEvents({
            afterSequence: first.sequence - 1,
            throughSequence: last.sequence,
          })
          .pipe(Stream.runCollect),
      ).filter(
        (event): event is ApplicationProjectEvent =>
          "aggregateKind" in event && event.aggregateId === projectId,
      );
      assert.deepInclude(replayed.at(-1)?.payload, { workspaceFile: null, folders: null });
      yield* sql`DELETE FROM projection_projects WHERE project_id = ${projectId}`;
      yield* Effect.forEach(replayed, projects.apply);
      assert.deepEqual(Option.getOrThrow(yield* projects.get(projectId)), unlinked);
    }),
  );

  it.effect("keeps pin and archive times across later updates", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      const projectId = ProjectId.make("project-organized");
      const at = "2026-03-24T00:00:00.000Z";
      const event = { aggregateKind: "project", aggregateId: projectId, occurredAt: at } as const;
      const meta = { commandId: null, causationEventId: null, correlationId: null, metadata: {} };
      yield* projects.apply({
        ...event,
        ...meta,
        sequence: 1,
        eventId: EventId.make("event-organized-created"),
        type: "project.created",
        payload: {
          projectId,
          title: "Organized",
          workspaceRoot: "/tmp/project-organized",
          defaultModelSelection: null,
          scripts: [],
          createdAt: at,
          updatedAt: at,
        },
      });
      yield* projects.apply({
        ...event,
        ...meta,
        sequence: 2,
        eventId: EventId.make("event-organized-pinned"),
        type: "project.meta-updated",
        payload: { projectId, pinnedAt: at, archivedAt: at, updatedAt: at },
      });
      yield* projects.apply({
        ...event,
        ...meta,
        sequence: 3,
        eventId: EventId.make("event-organized-renamed"),
        type: "project.meta-updated",
        payload: { projectId, title: "Renamed", updatedAt: at },
      });
      const project = Option.getOrNull(yield* projects.get(projectId));
      assert.strictEqual(project?.pinnedAt, at);
      assert.strictEqual(project?.archivedAt, at);
    }),
  );
});

it.layer(ProjectStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)))(
  "ProjectStoreV2 Windows roots",
  (it) => {
    it.effect(
      "finds a Windows workspace root in any letter case, preferring the exact spelling",
      () =>
        Effect.gen(function* () {
          const projects = yield* ProjectStore.ProjectStoreV2;
          const at = "2026-03-24T00:00:00.000Z";
          const create = (id: string, workspaceRoot: string, sequence: number) =>
            projects.apply({
              sequence,
              eventId: EventId.make(`event-case-${id}`),
              aggregateKind: "project",
              aggregateId: ProjectId.make(id),
              occurredAt: at,
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              type: "project.created",
              payload: {
                projectId: ProjectId.make(id),
                title: id,
                workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: at,
                updatedAt: at,
              },
            });
          const owner = (workspaceRoot: string) =>
            projects
              .findActiveByWorkspaceRoot(workspaceRoot)
              .pipe(Effect.map((row) => Option.getOrNull(row)?.projectId ?? null));

          assert.strictEqual(yield* owner("C:\\Work\\Repo"), null);
          yield* create("case-drive", "C:\\Work\\Repo", 1);
          yield* create("case-unc", "\\\\server\\Share\\Repo", 2);
          yield* create("case-posix", "/tmp/Case-Repo", 3);
          assert.strictEqual(yield* owner("C:\\Work\\Repo"), "case-drive");
          assert.strictEqual(yield* owner("c:\\work\\repo"), "case-drive");
          assert.strictEqual(yield* owner("\\\\SERVER\\share\\repo"), "case-unc");
          assert.strictEqual(yield* owner("C:\\Work\\Other"), null);
          assert.strictEqual(yield* owner("/tmp/case-repo"), null);
          // Rows already stored in two spellings each keep their own exact match.
          yield* create("case-drive-lower", "c:\\work\\repo", 4);
          assert.strictEqual(yield* owner("c:\\work\\repo"), "case-drive-lower");
          assert.strictEqual(yield* owner("C:\\Work\\Repo"), "case-drive");
        }),
    );
  },
);
