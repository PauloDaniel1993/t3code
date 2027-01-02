import { EnvironmentId, type ProjectId, TodoId } from "@t3tools/contracts/baseSchemas";
import { type ComposerContextRecord, TodoContextRecord } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import {
  RelayedTodoRequest,
  TodoError,
  type TodoListInput,
  type TodoListResult,
  type TodoRelayInput,
  type TodoRelayResult,
  type TodoRequest,
} from "@t3tools/contracts/todo";
import {
  type DeliveredTodoRecord,
  goneTodo,
  sentTodoContexts,
  todoContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as TodoStore from "./TodoStore.ts";

/** How long the home's request stays open here for something to answer it with. */
export const HELD_OPEN = Duration.seconds(25);
/** The home asks again at once, so after this long without it asking, it is away. */
const AWAY_AFTER_MS = 5_000;

export interface AskOptions {
  /** How long to wait for a home that is there. */
  readonly within?: Duration.Input;
  /** Kept for a home that is away, which hears of it once it is back. */
  readonly keep?: boolean;
}

/**
 * The to-do lists, for everything on this machine that shows or changes one. They are all on one
 * machine: this one, or the one that is linked to it. That one connects here, never the other way
 * round, so what is asked here waits for it to ask what there is.
 */
export class ProjectTodos extends Context.Service<
  ProjectTodos,
  {
    readonly run: (
      request: TodoRequest,
      options?: AskOptions,
    ) => Effect.Effect<TodoListResult, TodoError>;
    readonly subscribeList: (input: TodoListInput) => Stream.Stream<TodoListResult, TodoError>;
    /** A list on this machine may have changed: which project's, or null for any. */
    readonly changes: PubSub.PubSub<ProjectId | null>;
    /**
     * For the machine with the lists: takes its answers and waits for what is asked next. Fails if
     * the lists are not on that one: this machine has links of its own, or another has them.
     */
    readonly exchange: (
      sessionId: string,
      input: TodoRelayInput,
    ) => Effect.Effect<TodoRelayResult, TodoError>;
    /** For a linked machine: does what it asked, in this machine's own project like its own. */
    readonly answer: (request: RelayedTodoRequest) => Effect.Effect<TodoListResult, TodoError>;
  }
>()("t3/todos/ProjectTodos") {}

const isTodoRecord = Schema.is(TodoContextRecord);
const Body = Schema.fromJsonString(Schema.toCodecJson(RelayedTodoRequest));
const encodeBody = Schema.encodeEffect(Body);
const decodeBody = Schema.decodeUnknownEffect(Body);

const notHome = new TodoError({ message: "This machine's project tasks are not kept there." });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const changes = yield* PubSub.unbounded<ProjectId | null>();
  const scope = yield* Effect.scope;
  const store = yield* TodoStore.make(environmentId, (id) => PubSub.publish(changes, id));

  /** What the home is yet to answer, in the order it was asked. */
  const waiting = new Map<
    string,
    {
      readonly body: RelayedTodoRequest;
      readonly answer: Deferred.Deferred<TodoListResult, TodoError>;
    }
  >();
  const asked = yield* PubSub.sliding<void>(1);
  let open = 0;
  let heardAt = Number.NEGATIVE_INFINITY;
  const isAway = Effect.map(
    Clock.currentTimeMillis,
    (now) => open === 0 && now - heardAt > AWAY_AFTER_MS,
  );
  const kept = yield* sql<{ request: string }>`SELECT request FROM todo_outbox ORDER BY rowid`.pipe(
    Effect.flatMap(Effect.forEach(({ request }) => decodeBody(request))),
  );
  for (const body of kept)
    waiting.set(body.id, { body, answer: yield* Deferred.make<TodoListResult, TodoError>() });

  // A link that was ended there leaves this machine its own lists again.
  const readHome = sql<{ id: EnvironmentId; label: string }>`
    SELECT environment_id AS id, label FROM todo_home WHERE NOT EXISTS (
      SELECT 1 FROM auth_sessions
      WHERE auth_sessions.session_id = todo_home.session_id AND revoked_at IS NOT NULL)
  `.pipe(Effect.map(([home]) => home));

  /** The repository a project is in, and the project's folder there, which every machine shares. */
  const placeOf = Effect.fnUntraced(function* (workspaceRoot: string) {
    const repository = yield* enrichment.readRepositoryIdentity(workspaceRoot);
    const root = normalizeProjectPathForComparison(repository?.rootPath ?? workspaceRoot);
    const folder = normalizeProjectPathForComparison(workspaceRoot).slice(root.length);
    return {
      repository,
      folder: folder.replaceAll("\\", "/").replace(/^\//, "").toLowerCase(),
    };
  });

  const ask = Effect.fnUntraced(function* (
    home: string,
    request: TodoRequest,
    { within = "10 seconds", keep = false }: AskOptions,
  ) {
    const projectId = "projectId" in request ? request.projectId : undefined;
    const project = projectId === undefined ? Option.none() : yield* projects.get(projectId);
    const place = Option.isSome(project)
      ? yield* placeOf(project.value.workspaceRoot)
      : { repository: null, folder: "" };
    if (Option.isSome(project) && place.repository === null) {
      return yield* new TodoError({
        message: `This project's tasks are on ${home}, which finds the project by its Git remote, and it has none.`,
        reason: "no-project",
      });
    }
    const id = yield* random.uuidV4();
    const body = { id, request, ...place };
    const answer = yield* Deferred.make<TodoListResult, TodoError>();
    if (keep) {
      yield* sql`INSERT INTO todo_outbox (id, request) VALUES (${id}, ${yield* encodeBody(body)})`;
    }
    waiting.set(id, { body, answer });
    yield* PubSub.publish(asked, undefined);
    const answered = (yield* isAway)
      ? Option.none()
      : yield* Deferred.await(answer).pipe(Effect.timeoutOption(within));
    if (Option.isSome(answered)) {
      const { todos, ...list } = answered.value;
      return {
        ...list,
        todos: projectId === undefined ? todos : todos.map((todo) => ({ ...todo, projectId })),
      };
    }
    if (!keep) waiting.delete(id);
    return yield* new TodoError(
      keep
        ? {
            message: `Saved here. ${home} has the tasks and does not answer now; it gets this by itself once it is back. Do not send it again.`,
            reason: "kept",
          }
        : { message: `${home} has the project tasks, and it does not answer.`, reason: "away" },
    );
  });

  const run: ProjectTodos["Service"]["run"] = Effect.fn("ProjectTodos.run")(
    function* (asking, options = {}) {
      const request =
        asking.type === "add" && asking.id === undefined
          ? { ...asking, id: TodoId.make(`todo:${yield* random.uuidV4()}`) }
          : asking;
      const home = yield* readHome;
      return yield* home === undefined ? store(request) : ask(home.label, request, options);
    },
    Effect.mapError((cause) =>
      cause._tag === "TodoError"
        ? cause
        : new TodoError({ message: "Could not reach the project tasks.", cause }),
    ),
  );

  const subscribeList: ProjectTodos["Service"]["subscribeList"] = (input) => {
    const list = run({ type: "list", ...input }).pipe(
      Effect.catchIf(
        ({ reason }) => reason === "away",
        () =>
          readHome.pipe(
            Effect.orElseSucceed(() => undefined),
            Effect.map((home) => ({
              todos: [],
              openCount: 0,
              completedCount: 0,
              awayOn: home?.label ?? "",
            })),
          ),
      ),
    );
    return Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(list),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((changed) => changed === null || changed === input.projectId),
            // A burst of changes is one newer list to a subscriber that is still on the last.
            Stream.buffer({ capacity: 1, strategy: "sliding" }),
            Stream.mapEffect(() => list),
          ),
        );
      }),
    );
  };

  const exchange: ProjectTodos["Service"]["exchange"] = Effect.fn("ProjectTodos.exchange")(
    function* (sessionId, { environmentId: from, label, changed, answers }) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const links = yield* sql`SELECT 1 FROM peer_environment_links WHERE expires_at > ${now}`;
      if (links.length > 0) yield* sql`DELETE FROM todo_home`;
      const home = yield* readHome;
      if (links.length > 0 || (home !== undefined && home.id !== from)) return yield* notHome;
      if (home === undefined) yield* sql`DELETE FROM todo_home`;
      yield* sql`
        INSERT INTO todo_home (environment_id, label, session_id)
        VALUES (${from}, ${label}, ${sessionId})
        ON CONFLICT (environment_id)
        DO UPDATE SET label = excluded.label, session_id = excluded.session_id`;
      for (const { id, result } of answers) {
        const entry = waiting.get(id);
        waiting.delete(id);
        yield* sql`DELETE FROM todo_outbox WHERE id = ${id}`;
        if (entry) yield* Deferred.complete(entry.answer, Effect.fromResult(result));
      }
      const back = yield* isAway;
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          open += 1;
        }),
        () =>
          Effect.gen(function* () {
            const next = yield* PubSub.subscribe(asked);
            if (changed || back) yield* PubSub.publish(changes, null);
            // Answers are not held here, so the home can always break off a request that is.
            if (waiting.size === 0 && answers.length === 0)
              yield* PubSub.take(next).pipe(Effect.timeoutOption(HELD_OPEN));
            return { requests: [...waiting.values()].slice(0, 50).map(({ body }) => body) };
          }).pipe(Effect.scoped),
        () =>
          Effect.gen(function* () {
            heardAt = yield* Clock.currentTimeMillis;
            open -= 1;
            // An open list says it when the home does not come back.
            yield* Effect.sleep(AWAY_AFTER_MS + 1).pipe(
              Effect.andThen(isAway),
              Effect.flatMap((away) =>
                away ? PubSub.publish(changes, null) : Effect.succeed(false),
              ),
              Effect.forkIn(scope),
            );
          }),
      );
    },
    Effect.mapError((cause) =>
      cause._tag === "TodoError" ? cause : new TodoError({ message: "Could not ask.", cause }),
    ),
  );

  const answer: ProjectTodos["Service"]["answer"] = Effect.fn("ProjectTodos.answer")(
    function* ({ request, repository, folder }) {
      if (!("projectId" in request) || repository === null) return yield* store(request);
      const own = yield* Effect.forEach(
        yield* projects.list(),
        Effect.fnUntraced(function* (project) {
          const place = yield* placeOf(project.workspaceRoot);
          return { ...project, repositoryIdentity: place.repository, folder: place.folder };
        }),
        { concurrency: 4 },
      );
      const project = projectsWithRepository(own, repository).find((one) => one.folder === folder);
      if (project === undefined) {
        return yield* new TodoError({
          message: "The machine with the project tasks does not have this project.",
          reason: "no-project",
        });
      }
      return yield* store({ ...request, projectId: project.projectId });
    },
    Effect.mapError((cause) =>
      cause._tag === "TodoError"
        ? cause
        : new TodoError({ message: "Could not read the projects.", cause }),
    ),
  );

  return ProjectTodos.of({ run, subscribeList, changes, exchange, answer });
});

export const layer = Layer.effect(ProjectTodos, make);

/**
 * A message with its tasks as they are when it reaches an agent: in their words of now, and marked
 * if one is not to be done any more. A task that can't be read goes as it was sent.
 */
export const withCurrentTodos = Effect.fn("ProjectTodos.withCurrentTodos")(function* <
  Message extends Pick<OrchestrationV2ConversationMessage, "context" | "text">,
>(
  todos: Option.Option<ProjectTodos["Service"]>,
  session: Pick<ProviderAdapterSessionRuntime, "providerSession">,
  message: Message,
) {
  const { context } = message;
  // Only a record the text links reaches the agent: an edit may have made the message a command.
  const sent = sentTodoContexts(message.text, context?.records ?? []);
  const [first] = sent;
  if (Option.isNone(todos) || context === undefined || first === undefined) return message;
  const list = yield* todos.value
    .run(
      { type: "list", projectId: first.projectId, todoIds: sent.map(({ todoId }) => todoId) },
      { within: "3 seconds" },
    )
    .pipe(Effect.option);
  const toolless = session.providerSession.capabilities.tools.supportsMcpTools
    ? {}
    : { toolless: true as const };
  const current = (record: TodoContextRecord): DeliveredTodoRecord => {
    if (Option.isNone(list)) return { ...record, ...toolless };
    const todo = list.value.todos.find(({ id }) => id === record.todoId) ?? null;
    const { label, text } = todo === null ? record : todoContextRecord(todo);
    const gone = goneTodo(record, todo);
    return { ...record, label, text, ...(gone === null ? {} : { gone }), ...toolless };
  };
  const records = context.records.map((record): ComposerContextRecord | DeliveredTodoRecord =>
    isTodoRecord(record) && sent.includes(record) ? current(record) : record,
  );
  return { ...message, context: { ...context, records } };
});
