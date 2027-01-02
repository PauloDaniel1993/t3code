import { PEER_LINK_TODOS_ROUTE, TodoRelayInput, TodoRelayResult } from "@t3tools/contracts/todo";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { admitLinkSession, withLinkExpiry } from "../peer/linkThreadHttp.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProjectTodos from "./ProjectTodos.ts";

const Input = Schema.toCodecJson(TodoRelayInput);
const Result = Schema.toCodecJson(TodoRelayResult);

/** Where a linked machine is asked what it wants of the lists on the machine that linked it. */
export const layerRoute = HttpRouter.add(
  "POST",
  PEER_LINK_TODOS_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLinkSession;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const { sessionId, linkExpiresAt } = admitted.session;
    const todos = yield* ProjectTodos.ProjectTodos;
    const result = yield* HttpServerRequest.schemaBodyJson(Input).pipe(
      Effect.flatMap((input) => todos.exchange(sessionId, input)),
      Effect.flatMap(Schema.encodeEffect(Result)),
      Effect.result,
    );
    return result._tag === "Failure"
      ? HttpServerResponse.jsonUnsafe({ error: result.failure.message }, { status: 409 })
      : withLinkExpiry(HttpServerResponse.jsonUnsafe(result.success), linkExpiresAt);
  }),
);

/** How soon a machine that was away, or was linked just now, is asked again. */
const RETRY_EVERY = Duration.minutes(1);

/** Serves this machine's lists to each machine it is linked to, for as long as that one answers. */
export const layerHome = Layer.effectDiscard(
  Effect.gen(function* () {
    const links = yield* PeerLinks.PeerLinks;
    const todos = yield* ProjectTodos.ProjectTodos;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);

    const serve = Effect.fnUntraced(function* (linked: EnvironmentId) {
      const { url, token, capabilities } = yield* links.resolve(linked);
      if (capabilities.projectTodos !== true) return;
      const { environmentId, label } = yield* environment.getDescriptor;
      const changes = yield* PubSub.subscribe(todos.changes);
      let changed = true;
      let answers: TodoRelayInput["answers"] = [];
      const exchange = Effect.suspend(() =>
        HttpClientRequest.post(`${url}${PEER_LINK_TODOS_ROUTE}`).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.schemaBodyJson(Input)({ environmentId, label, changed, answers }),
          Effect.flatMap(client.execute),
          Effect.tap(({ headers }) =>
            Option.match(
              DateTime.make(headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER] ?? ""),
              {
                onNone: () => Effect.void,
                onSome: (expiresAt) => links.recordExpiry(linked, DateTime.toUtc(expiresAt)),
              },
            ),
          ),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Result)),
          Effect.timeout(Duration.sum(ProjectTodos.HELD_OPEN, Duration.seconds(15))),
          Effect.asSome,
        ),
      );
      const nextChange = PubSub.take(changes).pipe(Effect.as(Option.none()));
      while (true) {
        // A change breaks off the request that waits there, which has nothing on it then.
        const asked = yield* answers.length > 0 ? exchange : Effect.raceFirst(exchange, nextChange);
        changed = Option.isNone(asked);
        answers = Option.isNone(asked)
          ? []
          : yield* Effect.forEach(asked.value.requests, (request) =>
              Effect.map(Effect.result(todos.answer(request)), (result) => ({
                id: request.id,
                result,
              })),
            );
      }
    }, Effect.scoped);

    const served = yield* FiberMap.make<EnvironmentId>();
    yield* forkParked(
      links.names.pipe(
        Effect.flatMap(
          Effect.forEach(({ environmentId }) =>
            FiberMap.run(served, environmentId, serve(environmentId).pipe(Effect.ignore), {
              onlyIfMissing: true,
            }),
          ),
        ),
        Effect.ignore,
        Effect.repeat(Schedule.spaced(RETRY_EVERY)),
      ),
    );
  }),
);
