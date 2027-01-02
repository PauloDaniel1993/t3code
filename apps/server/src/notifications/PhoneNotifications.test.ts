// oxlint-disable effecttsgo/node-builtin-import -- a throwaway RSA key signs the token request.
import * as NodeCrypto from "node:crypto";

import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as FirebaseSender from "./FirebaseSender.ts";
import * as PhoneNotifications from "./PhoneNotifications.ts";

const PRIVATE_KEY = NodeCrypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;
const KEY_FILE = JSON.stringify({
  type: "service_account",
  project_id: "push-project",
  client_email: "sender@push-project.example",
  private_key: PRIVATE_KEY,
});
const SESSION = AuthSessionId.make("session-1");
const THREAD = ThreadId.make("thread/1");
const PHONE = { deviceId: "phone-1", label: "Phone", pushToken: "push-token-1" };

interface SentMessage {
  readonly token: string;
  readonly data: Record<string, string>;
  readonly android: { readonly priority: string; readonly ttl: string };
}

function setup(options: { readonly respond?: (token: string) => Response | "hang" } = {}) {
  const sent: SentMessage[] = [];
  const logs: string[] = [];
  const hanging = Deferred.makeUnsafe<void>();
  let tokenRequests = 0;
  const client = HttpClient.make((request) =>
    Effect.suspend(() => {
      if (request.url.startsWith("https://oauth2.googleapis.com/")) {
        tokenRequests += 1;
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ access_token: "access-token" })),
        );
      }
      assert.strictEqual(
        request.url,
        "https://fcm.googleapis.com/v1/projects/push-project/messages:send",
      );
      assert.strictEqual(request.headers.authorization, "Bearer access-token");
      assert.ok(request.body._tag === "Uint8Array");
      const { message } = JSON.parse(new TextDecoder().decode(request.body.body)) as {
        message: SentMessage;
      };
      sent.push(message);
      const response = options.respond?.(message.token) ?? Response.json({ name: "sent" });
      return response === "hang"
        ? Deferred.succeed(hanging, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.succeed(HttpClientResponse.fromWeb(request, response));
    }),
  );
  const layer = PhoneNotifications.layer.pipe(
    Layer.provide(FirebaseSender.layer),
    Layer.provideMerge(SessionStore.layer),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(
      Layer.mergeAll(
        EffectNodeCrypto.layer,
        SqlitePersistence.layerMemory,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-phone-notifications-test-" }),
        Layer.succeed(HttpClient.HttpClient, client),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
        }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
    Layer.merge(
      Logger.layer([
        Logger.make(({ message }) => {
          logs.push(JSON.stringify(message));
        }),
      ]),
    ),
  );
  return { layer, hanging, sent, logs, tokenRequests: () => tokenRequests };
}

const message = (text: string, threadId = THREAD) => ({
  threadId,
  threadTitle: "Fix the build",
  message: text,
});

const ready = Effect.gen(function* () {
  const phones = yield* PhoneNotifications.PhoneNotifications;
  yield* phones.configure({ serviceAccountKey: KEY_FILE });
  yield* phones.registerDevice(PHONE, SESSION);
  return phones;
});

const reasonOf = <A, R>(effect: Effect.Effect<A, { readonly reason: string }, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

it.effect("sends the thread title, text and link to every registered phone", () => {
  const world = setup();
  return Effect.gen(function* () {
    const phones = yield* ready;
    yield* phones.registerDevice(
      { deviceId: "phone-2", label: "Tablet", pushToken: "push-token-2" },
      SESSION,
    );
    assert.deepStrictEqual(yield* phones.notify(message("Tests pass")), { acceptedFor: 2 });
    assert.sameMembers(
      world.sent.map(({ token }) => token),
      ["push-token-1", "push-token-2"],
    );
    const { data, android } = world.sent[0]!;
    const { id, ...content } = data;
    assert.isNotEmpty(id);
    assert.deepStrictEqual(content, {
      t3_kind: "t3_direct",
      environment_id: "env-1",
      title: "Fix the build",
      body: "Tests pass",
      path: "/threads/env-1/thread%2F1",
    });
    assert.strictEqual(android.priority, "HIGH");
    yield* phones.notify(message("Deployed"));
    assert.strictEqual(world.tokenRequests(), 1);
  }).pipe(Effect.provide(world.layer));
});

it.effect("says what is missing before anything is sent", () => {
  const world = setup();
  return Effect.gen(function* () {
    const phones = yield* PhoneNotifications.PhoneNotifications;
    assert.strictEqual(yield* reasonOf(phones.notify(message("a"))), "not_configured");
    assert.strictEqual(
      yield* reasonOf(phones.configure({ serviceAccountKey: '{"type":"authorized_user"}' })),
      "invalid_key",
    );
    yield* phones.configure({ serviceAccountKey: KEY_FILE });
    assert.strictEqual(yield* reasonOf(phones.notify(message("a"))), "no_devices");
    yield* phones.configure({ serviceAccountKey: null });
    assert.strictEqual(yield* reasonOf(phones.notify(message("a"))), "not_configured");
    assert.isEmpty(world.sent);
  }).pipe(Effect.provide(world.layer));
});

it.effect("sends the same text in a thread once per ten minutes", () => {
  const world = setup();
  return Effect.gen(function* () {
    const phones = yield* ready;
    yield* phones.notify(message("Done"));
    assert.strictEqual(yield* phones.notify(message("Done")), "already-sent");
    yield* phones.notify(message("Done", ThreadId.make("other")));
    assert.strictEqual(world.sent.length, 2);
    yield* TestClock.adjust("10 minutes");
    yield* phones.notify(message("Done"));
    assert.strictEqual(world.sent.length, 3);
  }).pipe(Effect.provide(world.layer));
});

it.effect("limits a thread to five per ten minutes and the machine to thirty per hour", () => {
  const world = setup();
  return Effect.gen(function* () {
    const phones = yield* ready;
    for (let index = 0; index < 5; index++) yield* phones.notify(message(`update ${index}`));
    assert.strictEqual(yield* reasonOf(phones.notify(message("one more"))), "rate_limited");
    for (let index = 0; index < 25; index++) {
      yield* phones.notify(message("hi", ThreadId.make(`thread-${index}`)));
    }
    const fresh = message("hi", ThreadId.make("fresh"));
    assert.strictEqual(yield* reasonOf(phones.notify(fresh)), "rate_limited");
    yield* TestClock.adjust("1 hour");
    yield* phones.notify(fresh);
  }).pipe(Effect.provide(world.layer));
});

it.effect("forgets phones Firebase no longer knows and phones whose access was revoked", () => {
  const world = setup({
    respond: (token) =>
      token === "push-token-1"
        ? Response.json({ error: { details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 })
        : Response.json({}),
  });
  return Effect.gen(function* () {
    const phones = yield* ready;
    const sessions = yield* SessionStore.SessionStore;
    const { sessionId } = yield* sessions.issue();
    yield* phones.registerDevice(
      { deviceId: "phone-2", label: "Lost", pushToken: "push-token-2" },
      sessionId,
    );
    yield* sessions.revoke(sessionId);
    assert.strictEqual(yield* reasonOf(phones.notify(message("a"))), "no_devices");
    assert.deepStrictEqual(
      world.sent.map(({ token }) => token),
      ["push-token-1"],
    );
    assert.isEmpty((yield* phones.status).devices);
  }).pipe(Effect.provide(world.layer));
});

it.effect("keeps one registration when a phone's token changes or it is reinstalled", () => {
  const world = setup();
  return Effect.gen(function* () {
    const phones = yield* ready;
    yield* phones.registerDevice({ ...PHONE, pushToken: "push-token-new" }, SESSION);
    const { devices } = yield* phones.registerDevice(
      { deviceId: "reinstalled", label: "Phone", pushToken: "push-token-new" },
      SESSION,
    );
    assert.deepStrictEqual(
      devices.map(({ deviceId }) => deviceId),
      ["reinstalled"],
    );
    assert.isEmpty((yield* phones.removeDevice("reinstalled")).devices);
  }).pipe(Effect.provide(world.layer));
});

it.effect("reports a refused key and an unanswered send without naming the key or token", () => {
  let respond: () => Response | "hang" = () => Response.json({}, { status: 403 });
  const world = setup({ respond: () => respond() });
  return Effect.gen(function* () {
    const phones = yield* ready;
    assert.strictEqual(yield* reasonOf(phones.notify(message("a"))), "refused");
    respond = () => "hang";
    const pending = yield* Effect.forkChild(reasonOf(phones.notify(message("b"))));
    yield* Deferred.await(world.hanging);
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual(yield* Fiber.join(pending), "unreachable");
    assert.isNotEmpty(world.logs);
    const visible = world.logs.join("\n") + JSON.stringify(yield* phones.status);
    for (const secret of ["PRIVATE KEY", "push-token-1", "access-token"]) {
      assert.notInclude(visible, secret);
    }
  }).pipe(Effect.provide(world.layer));
});

it.effect("alerts once per wait, unless waiting alerts are off", () => {
  const world = setup();
  const wait = { threadId: THREAD, threadTitle: "Fix the build", kind: "input" } as const;
  return Effect.gen(function* () {
    const phones = yield* PhoneNotifications.PhoneNotifications;
    yield* phones.notifyWaiting({ ...wait, requestId: "r0" });
    yield* ready;
    yield* phones.notifyWaiting({ ...wait, requestId: "r1" });
    yield* phones.notifyWaiting({ ...wait, requestId: "r1" });
    yield* phones.notifyWaiting({ ...wait, kind: "approval", requestId: "r2" });
    assert.deepStrictEqual(
      world.sent.map(({ data }) => data.body),
      ["Waiting for your answer", "Approval needed"],
    );
    yield* phones.configure({ waitingAlerts: false });
    yield* phones.notifyWaiting({ ...wait, requestId: "r3" });
    assert.strictEqual(world.sent.length, 2);
  }).pipe(Effect.provide(world.layer));
});
