import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type RelayedTodoRequest, todoRevision } from "@t3tools/contracts/todo";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectTodos from "./ProjectTodos.ts";
import * as TodoRelay from "./TodoRelay.ts";

const central = descriptorOf("environment-central", "Central");
const box = descriptorOf("environment-box", "Box", { projectTodos: true });

/** A machine with the same repositories checked out as any other, in a folder of its own. */
const makeMachine = Effect.fnUntraced(function* (descriptor: typeof box) {
  const root = `/${descriptor.label}`;
  const environment = yield* layerLinkingEnvironment(descriptor).pipe(Layer.build);
  const sql = Context.get(environment, SqlClient.SqlClient);
  const project = Effect.fnUntraced(function* (folder: string) {
    const id = ProjectId.make(`${descriptor.label}:${folder}`);
    yield* sql`
      INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${id}, ${folder}, ${`${root}/${folder}`}, '[]', '2026-12-31', '2026-12-31')`;
    return id;
  });
  const layerTodos = ProjectTodos.layer.pipe(
    Layer.provide(ProjectStore.layer),
    Layer.provide(
      Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
        readRepositoryIdentity: (workspaceRoot: string) =>
          Effect.sync(() => {
            const [name] = workspaceRoot.slice(root.length + 1).split("/");
            if (name === undefined || name === "notes") return null;
            return {
              canonicalKey: `gitea.test/paulo/${name}`,
              locator: { source: "git-remote", remoteName: "origin", remoteUrl: name },
              rootPath: `${root}/${name}`,
            };
          }),
      } as never),
    ),
    Layer.provide(Layer.succeedContext(environment)),
    Layer.fresh,
  );
  const todos = Context.get(yield* Layer.build(layerTodos), ProjectTodos.ProjectTodos);
  const texts = (projectId: ProjectId) =>
    Effect.map(todos.run({ type: "list", projectId }), (list) =>
      list.todos.map((todo) => `${todo.text}:${todo.status}`),
    );
  /** Waits for a list on screen there to come to say this. */
  const comesToShow = (projectId: ProjectId, ...wanted: ReadonlyArray<string>) =>
    todos.subscribeList({ projectId }).pipe(
      Stream.map(
        (list) =>
          list.awayOn ??
          list.todos
            .map(({ text }) => text)
            .sort()
            .join(),
      ),
      Stream.takeUntil((seen) => seen === wanted.join()),
      Stream.runDrain,
    );
  return { environment, sql, project, layerTodos, todos, texts, comesToShow };
});

it.effect("keeps every machine's list on the one that linked them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const home = yield* makeMachine(central);
      const away = yield* makeMachine(box);
      const [homeApp, awayApp] = [yield* home.project("app"), yield* away.project("app")];
      // A project in a folder of that repository has a list of its own.
      const homeWeb = yield* home.project("app/web");
      const awayWeb = yield* away.project("app/web");
      const unknown = yield* away.project("other");
      const notes = yield* away.project("notes");
      const peer = yield* servePeer(box, Layer.empty, TodoRelay.layerRoute).pipe(
        Effect.provideService(ProjectTodos.ProjectTodos, away.todos),
      );
      const links = Context.get(home.environment, PeerLinks.PeerLinks);
      /** Turns the machine with the lists on, until its scope closes. */
      const turnOn = Effect.gen(function* () {
        const scope = yield* Scope.make();
        yield* TodoRelay.layerHome.pipe(
          Layer.provide(Layer.succeed(ProjectTodos.ProjectTodos, home.todos)),
          Layer.provide(Layer.succeedContext(home.environment)),
          Layer.provide(FetchHttpClient.layer),
          Layer.buildWithScope(scope),
        );
        return Scope.close(scope, Exit.void);
      });

      // Nobody linked it yet: it has its own.
      const own = { type: "add", projectId: awayApp, text: "its own" } as const;
      yield* away.todos.run(own);
      assert.deepStrictEqual(yield* away.texts(awayApp), ["its own:todo"]);

      const turnOff = yield* turnOn;
      yield* home.todos.run({ type: "add", projectId: homeApp, text: "a" });
      yield* home.todos.run({ type: "add", projectId: homeWeb, text: "web" });
      yield* linkTo(links, peer);
      yield* TestClock.adjust("1 minute");
      yield* away.comesToShow(awayApp, "a");
      yield* away.comesToShow(awayWeb, "web");
      // A change there shows here, and one made here is made there.
      yield* home.todos.run({ type: "add", projectId: homeApp, text: "b" });
      yield* away.comesToShow(awayApp, "a", "b");
      const added = yield* away.todos.run({ type: "add", projectId: awayApp, text: "c" });
      assert.deepStrictEqual(
        added.todos.map(({ projectId, text }) => [projectId, text]),
        [[awayApp, "c"]],
      );
      const thread = {
        environmentId: box.environmentId,
        threadId: ThreadId.make("thread:box"),
        title: "On the box",
      };
      const take = {
        type: "update",
        id: added.todos[0]!.id,
        projectId: awayApp,
        revision: todoRevision("c"),
        status: "doing",
        thread,
      } as const;
      yield* away.todos.run(take);
      const taken = yield* home.todos.run({
        type: "list",
        projectId: homeApp,
        todoIds: [take.id],
      });
      assert.deepStrictEqual(taken.todos[0]?.threads, [thread]);
      // A refusal comes back as it is.
      const refused = yield* away.todos.run({ ...take, revision: "older" }).pipe(Effect.flip);
      assert.include(refused.message, todoRevision("c"));
      for (const projectId of [unknown, notes]) {
        const add = { type: "add", projectId, text: "x" } as const;
        assert.strictEqual((yield* away.todos.run(add).pipe(Effect.flip)).reason, "no-project");
      }

      // It is turned off. The list says where it is, and what an agent did is kept for it.
      yield* turnOff;
      yield* TestClock.adjust("10 seconds");
      yield* away.comesToShow(awayApp, "Central");
      const add = { type: "add", projectId: awayApp, text: "not now" } as const;
      assert.strictEqual((yield* away.todos.run(add).pipe(Effect.flip)).reason, "away");
      const done = { ...take, status: "done" } as const;
      const kept = yield* away.todos.run(done, { keep: true }).pipe(Effect.flip);
      assert.strictEqual(kept.reason, "kept");
      // Also by a server that was started again meanwhile.
      const restarted = Context.get(yield* Layer.build(away.layerTodos), ProjectTodos.ProjectTodos);
      const from = { environmentId: central.environmentId, label: "Central", changed: false };
      const { requests } = yield* restarted.exchange("session", { ...from, answers: [] });
      assert.deepStrictEqual(
        requests.map(({ request }) => request),
        [done],
      );
      // A list that is open already says it too, with nothing else to make it look again.
      const shown = yield* Deferred.make<void>();
      const openList = yield* restarted.subscribeList({ projectId: awayApp }).pipe(
        Stream.tap(() => Deferred.succeed(shown, undefined)),
        Stream.filter(({ awayOn }) => awayOn === "Central"),
        Stream.runHead,
        Effect.forkScoped,
      );
      const isList = ({ request }: RelayedTodoRequest) => request.type === "list";
      const asked = yield* restarted
        .exchange("session", { ...from, answers: [] })
        .pipe(Effect.repeat({ until: (next) => next.requests.some(isList) }));
      const result = Result.succeed({ todos: [], openCount: 0, completedCount: 0 });
      const answers = asked.requests.filter(isList).map(({ id }) => ({ id, result }));
      yield* restarted.exchange("session", { ...from, answers });
      yield* Deferred.await(shown);
      yield* TestClock.adjust("10 seconds");
      assert.isTrue(Option.isSome(yield* Fiber.join(openList)));

      const turnOffAgain = yield* turnOn;
      yield* Effect.addFinalizer(() => turnOffAgain);
      yield* away.comesToShow(awayApp, "a", "b", "c");
      assert.sameMembers(yield* home.texts(homeApp), ["a:todo", "b:todo", "c:done"]);
      assert.deepStrictEqual(yield* away.sql`SELECT id FROM todo_outbox`, []);

      // Its lists are on one machine only, and on no other once it links machines itself.
      const other = { ...from, environmentId: box.environmentId, answers: [] };
      assert.include(
        (yield* away.todos.exchange("session", other).pipe(Effect.flip)).message,
        "not kept there",
      );
      yield* away.sql`INSERT INTO peer_environment_links ${away.sql.insert(
        (yield* home.sql<Record<string, string>>`SELECT * FROM peer_environment_links`)[0]!,
      )}`;
      yield* away.todos.exchange("session", { ...from, answers: [] }).pipe(Effect.flip);
      assert.deepStrictEqual(yield* away.texts(awayApp), ["its own:todo"]);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);
