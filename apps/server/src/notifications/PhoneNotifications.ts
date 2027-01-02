import type { AuthSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PhoneNotificationDevice,
  PhoneNotificationError,
  type PhoneNotificationConfigureInput,
  type PhoneNotificationRegisterInput,
  type PhoneNotificationSendResult,
  type PhoneNotificationStatus,
} from "@t3tools/contracts/phoneNotifications";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as FirebaseSender from "./FirebaseSender.ts";

const SECRET_NAME = "phone-notifications";
const REPEAT_WINDOW_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_PER_THREAD = 5;
const MAX_PER_HOUR = 30;
const REQUESTED_TTL_SECONDS = 24 * 60 * 60;
// A question from hours ago was probably answered elsewhere.
const WAITING_TTL_SECONDS = 60 * 60;

const StoredDevice = Schema.Struct({
  ...PhoneNotificationDevice.fields,
  pushToken: Schema.String,
  sessionId: Schema.String,
});

// One secret: push tokens are as sensitive as the key, and a fork migration would clash with upstream's.
const StoredState = Schema.Struct({
  account: Schema.NullOr(FirebaseSender.FirebaseServiceAccount),
  waitingAlerts: Schema.Boolean,
  devices: Schema.Array(StoredDevice),
});
type StoredState = typeof StoredState.Type;
const StoredStateJson = Schema.fromJsonString(StoredState);
const decodeState = Schema.decodeUnknownEffect(StoredStateJson);
const encodeState = Schema.encodeEffect(StoredStateJson);
const decodeServiceAccount = Schema.decodeUnknownEffect(
  Schema.fromJsonString(FirebaseSender.FirebaseServiceAccount),
);

const EMPTY_STATE: StoredState = { account: null, waitingAlerts: true, devices: [] };

const toStatus = (state: StoredState): PhoneNotificationStatus => ({
  projectId: state.account?.project_id ?? null,
  waitingAlerts: state.waitingAlerts,
  devices: state.devices.map(({ deviceId, label, registeredAt }) => ({
    deviceId,
    label,
    registeredAt,
  })),
});

// Only the tag: a decode failure's text can quote the key it was reading.
const asStorageError = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  effect.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("phone notification settings failed", { error: error._tag }),
    ),
    Effect.mapError(() => new PhoneNotificationError({ reason: "storage" })),
  );

interface Notification {
  /** A second notification with this key in the same thread is a repeat. */
  readonly repeatKey: string;
  readonly title: string;
  readonly body: string;
  /** Null opens the app's home screen. */
  readonly threadId: ThreadId | null;
  readonly ttlSeconds: number;
}

export class PhoneNotifications extends Context.Service<
  PhoneNotifications,
  {
    readonly status: Effect.Effect<PhoneNotificationStatus, PhoneNotificationError>;
    readonly configure: (
      input: PhoneNotificationConfigureInput,
    ) => Effect.Effect<PhoneNotificationStatus, PhoneNotificationError>;
    readonly registerDevice: (
      input: PhoneNotificationRegisterInput,
      sessionId: AuthSessionId,
    ) => Effect.Effect<PhoneNotificationStatus, PhoneNotificationError>;
    readonly removeDevice: (
      deviceId: string,
    ) => Effect.Effect<PhoneNotificationStatus, PhoneNotificationError>;
    readonly sendTest: Effect.Effect<PhoneNotificationSendResult, PhoneNotificationError>;
    /** Sends what an agent was asked to. The same text within ten minutes is sent once. */
    readonly notify: (input: {
      readonly threadId: ThreadId;
      readonly threadTitle: string;
      readonly message: string;
    }) => Effect.Effect<PhoneNotificationSendResult | "already-sent", PhoneNotificationError>;
    /** Tells the user a thread waits for them. Does nothing when alerts are off or not set up. */
    readonly notifyWaiting: (input: {
      readonly threadId: ThreadId;
      readonly threadTitle: string;
      readonly kind: "input" | "approval";
      readonly requestId: string;
    }) => Effect.Effect<void, PhoneNotificationError>;
  }
>()("t3/notifications/PhoneNotifications") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const sessions = yield* SessionStore.SessionStore;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const sender = yield* FirebaseSender.FirebaseSender;
  const random = yield* SecureRandom.SecureRandom;
  const stateLock = yield* Semaphore.make(1);
  const sendLock = yield* Semaphore.make(1);
  let sent: ReadonlyArray<{
    readonly at: number;
    readonly threadId: ThreadId | null;
    readonly repeatKey: string;
  }> = [];

  const read = secrets.get(SECRET_NAME).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(EMPTY_STATE),
        onSome: (bytes) => decodeState(new TextDecoder().decode(bytes)),
      }),
    ),
    asStorageError,
  );

  const update = (change: (state: StoredState) => StoredState) =>
    stateLock.withPermit(
      Effect.gen(function* () {
        const before = yield* read;
        const after = change(before);
        if (after === before) return after;
        const json = yield* encodeState(after);
        yield* secrets.set(SECRET_NAME, new TextEncoder().encode(json));
        return after;
      }).pipe(asStorageError),
    );

  const withoutDevices = (deviceIds: ReadonlySet<string>) => (state: StoredState) =>
    state.devices.some((device) => deviceIds.has(device.deviceId))
      ? { ...state, devices: state.devices.filter((device) => !deviceIds.has(device.deviceId)) }
      : state;

  // An expired session is only a phone that hasn't connected lately; a revoked one was cut off.
  const isRevoked = (sessionId: string) =>
    sessions.verifyActive(sessionId as AuthSessionId).pipe(
      Effect.as(false),
      Effect.catchTags({ SessionTokenRevokedError: () => Effect.succeed(true) }),
      Effect.orElseSucceed(() => false),
    );

  const send = Effect.fn("PhoneNotifications.send")(function* (notification: Notification) {
    const state = yield* read;
    const { account } = state;
    if (account === null) return yield* new PhoneNotificationError({ reason: "not_configured" });

    const gone = new Set<string>();
    const devices = [];
    for (const device of state.devices) {
      if (yield* isRevoked(device.sessionId)) gone.add(device.deviceId);
      else devices.push(device);
    }
    const environmentId = yield* environment.getEnvironmentId;
    const data = {
      t3_kind: "t3_direct",
      environment_id: environmentId,
      id: yield* random.uuidV4().pipe(Effect.orDie),
      title: notification.title,
      body: notification.body,
      path:
        notification.threadId === null
          ? "/"
          : `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(notification.threadId)}`,
    };
    const results = yield* Effect.forEach(
      devices,
      (device) =>
        sender
          .send({
            account,
            pushToken: device.pushToken,
            ttlSeconds: notification.ttlSeconds,
            data,
          })
          .pipe(
            Effect.tapError((error) =>
              Effect.logWarning("phone notification failed", {
                stage: error.stage,
                status: error.status,
              }),
            ),
            Effect.map((outcome) => ({ device, outcome })),
            Effect.catch((error) =>
              Effect.succeed({
                device,
                outcome:
                  error.stage !== "sign" && error.status === null ? "unreachable" : "refused",
              } as const),
            ),
          ),
      { concurrency: 4 },
    );
    for (const { device, outcome } of results) {
      if (outcome === "unregistered") gone.add(device.deviceId);
    }
    if (gone.size > 0) yield* update(withoutDevices(gone));
    const acceptedFor = results.filter(({ outcome }) => outcome === "accepted").length;
    if (acceptedFor > 0) return { acceptedFor };
    if (results.some(({ outcome }) => outcome === "unreachable")) {
      return yield* new PhoneNotificationError({ reason: "unreachable" });
    }
    if (results.some(({ outcome }) => outcome === "refused")) {
      return yield* new PhoneNotificationError({ reason: "refused" });
    }
    return yield* new PhoneNotificationError({ reason: "no_devices" });
  });

  /** Counts an unanswered send too: Google may have accepted it, so a repeat could show twice. */
  const sendLimited = (notification: Notification) =>
    sendLock.withPermit(
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        sent = sent.filter((entry) => at - entry.at < HOUR_MS);
        const recent = sent.filter(
          (entry) => entry.threadId === notification.threadId && at - entry.at < REPEAT_WINDOW_MS,
        );
        if (recent.some((entry) => entry.repeatKey === notification.repeatKey)) {
          return "already-sent" as const;
        }
        if (recent.length >= MAX_PER_THREAD || sent.length >= MAX_PER_HOUR) {
          return yield* new PhoneNotificationError({ reason: "rate_limited" });
        }
        const record = Effect.sync(() => {
          sent = [
            ...sent,
            { at, threadId: notification.threadId, repeatKey: notification.repeatKey },
          ];
        });
        return yield* send(notification).pipe(
          Effect.tap(() => record),
          Effect.tapError((error) => (error.reason === "unreachable" ? record : Effect.void)),
        );
      }),
    );

  return PhoneNotifications.of({
    status: read.pipe(Effect.map(toStatus)),
    configure: Effect.fn("PhoneNotifications.configure")(function* (input) {
      const key = input.serviceAccountKey;
      const account =
        key === undefined || key === null
          ? key
          : yield* decodeServiceAccount(key).pipe(
              // The cause could quote the key.
              Effect.tapError(() => Effect.logInfo("rejected a phone notification key file")),
              Effect.mapError(() => new PhoneNotificationError({ reason: "invalid_key" })),
            );
      return toStatus(
        yield* update((state) => ({
          ...state,
          ...(account === undefined ? {} : { account }),
          ...(input.waitingAlerts === undefined ? {} : { waitingAlerts: input.waitingAlerts }),
        })),
      );
    }),
    registerDevice: Effect.fn("PhoneNotifications.registerDevice")(function* (input, sessionId) {
      const now = DateTime.formatIso(yield* DateTime.now);
      return toStatus(
        yield* update((state) => {
          const existing = state.devices.find((device) => device.deviceId === input.deviceId);
          // Phones register on every connection, so an unchanged one is not written again.
          if (
            existing !== undefined &&
            existing.pushToken === input.pushToken &&
            existing.label === input.label &&
            existing.sessionId === sessionId
          ) {
            return state;
          }
          const device = {
            deviceId: input.deviceId,
            label: input.label,
            pushToken: input.pushToken,
            sessionId,
            registeredAt: existing?.registeredAt ?? now,
          };
          return {
            ...state,
            // A reinstalled app can keep its push token under a new device id.
            devices: [
              ...state.devices.filter(
                (other) => other.deviceId !== input.deviceId && other.pushToken !== input.pushToken,
              ),
              device,
            ],
          };
        }),
      );
    }),
    removeDevice: Effect.fn("PhoneNotifications.removeDevice")(function* (deviceId) {
      return toStatus(yield* update(withoutDevices(new Set([deviceId]))));
    }),
    sendTest: send({
      repeatKey: "test",
      title: "T3 Code",
      body: "Phone notifications work on this machine.",
      threadId: null,
      ttlSeconds: WAITING_TTL_SECONDS,
    }),
    notify: Effect.fn("PhoneNotifications.notify")(function* (input) {
      return yield* sendLimited({
        repeatKey: `text:${input.message}`,
        title: input.threadTitle,
        body: input.message,
        threadId: input.threadId,
        ttlSeconds: REQUESTED_TTL_SECONDS,
      });
    }),
    notifyWaiting: Effect.fn("PhoneNotifications.notifyWaiting")(function* (input) {
      const state = yield* read;
      if (!state.waitingAlerts || state.account === null || state.devices.length === 0) return;
      yield* sendLimited({
        repeatKey: `request:${input.requestId}`,
        title: input.threadTitle,
        body: input.kind === "input" ? "Waiting for your answer" : "Approval needed",
        threadId: input.threadId,
        ttlSeconds: WAITING_TTL_SECONDS,
      });
    }),
  });
});

export const layer = Layer.effect(PhoneNotifications, make);
