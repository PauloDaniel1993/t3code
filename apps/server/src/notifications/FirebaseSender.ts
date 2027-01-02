// oxlint-disable effecttsgo/node-builtin-import -- Google's token exchange needs an RS256 signature.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const MESSAGING_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const REQUEST_TIMEOUT = "10 seconds";
// Google's access tokens last an hour.
const TOKEN_LIFETIME_MS = 50 * 60 * 1000;

export const FirebaseServiceAccount = Schema.Struct({
  type: Schema.Literal("service_account"),
  project_id: Schema.NonEmptyString,
  client_email: Schema.NonEmptyString,
  private_key: Schema.NonEmptyString,
});
export type FirebaseServiceAccount = typeof FirebaseServiceAccount.Type;

export class FirebaseSendError extends Schema.TaggedError<FirebaseSendError>()(
  "FirebaseSendError",
  {
    stage: Schema.Literals(["sign", "authorize", "send"]),
    /** Null when Google did not answer. */
    status: Schema.NullOr(Schema.Number),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Firebase ${this.stage} failed${this.status === null ? "" : ` (${this.status})`}.`;
  }
}

const decodeAccessToken = Schema.decodeUnknownEffect(
  Schema.Struct({ access_token: Schema.NonEmptyString }),
);
const decodeSendFailure = Schema.decodeUnknownOption(
  Schema.Struct({
    error: Schema.Struct({
      details: Schema.optional(
        Schema.Array(Schema.Struct({ errorCode: Schema.optional(Schema.String) })),
      ),
    }),
  }),
);

const encodePart = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export class FirebaseSender extends Context.Service<
  FirebaseSender,
  {
    readonly send: (input: {
      readonly account: FirebaseServiceAccount;
      readonly pushToken: string;
      readonly ttlSeconds: number;
      readonly data: Readonly<Record<string, string>>;
    }) => Effect.Effect<"accepted" | "unregistered", FirebaseSendError>;
  }
>()("t3/notifications/FirebaseSender") {}

const make = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const authorizeLock = yield* Semaphore.make(1);
  let cached: { readonly key: string; readonly token: string; readonly until: number } | null =
    null;

  const execute = (stage: "authorize" | "send", request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      // The requests carry credentials, so they are not traced.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((cause) => new FirebaseSendError({ stage, status: null, cause })),
    );

  const authorize = Effect.fn("FirebaseSender.authorize")(function* (
    account: FirebaseServiceAccount,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (cached !== null && cached.key === account.private_key && cached.until > now) {
      return cached.token;
    }
    const issuedAt = Math.floor(now / 1000);
    const unsigned = `${encodePart({ alg: "RS256", typ: "JWT" })}.${encodePart({
      iss: account.client_email,
      scope: MESSAGING_SCOPE,
      aud: TOKEN_URL,
      iat: issuedAt,
      exp: issuedAt + 3600,
    })}`;
    const signature = yield* Effect.try({
      try: () =>
        NodeCrypto.sign("RSA-SHA256", Buffer.from(unsigned), account.private_key).toString(
          "base64url",
        ),
      catch: (cause) => new FirebaseSendError({ stage: "sign", status: null, cause }),
    });
    const response = yield* execute(
      "authorize",
      HttpClientRequest.post(TOKEN_URL).pipe(
        HttpClientRequest.bodyUrlParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: `${unsigned}.${signature}`,
        }),
      ),
    );
    if (response.status !== 200) {
      return yield* new FirebaseSendError({ stage: "authorize", status: response.status });
    }
    const { access_token: token } = yield* response.json.pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.flatMap(decodeAccessToken),
      Effect.mapError(
        (cause) => new FirebaseSendError({ stage: "authorize", status: response.status, cause }),
      ),
    );
    cached = { key: account.private_key, token, until: now + TOKEN_LIFETIME_MS };
    return token;
  });

  const send: FirebaseSender["Service"]["send"] = Effect.fn("FirebaseSender.send")(function* ({
    account,
    pushToken,
    ttlSeconds,
    data,
  }) {
    const token = yield* authorizeLock.withPermit(authorize(account));
    const response = yield* execute(
      "send",
      HttpClientRequest.post(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`,
      ).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.bodyJsonUnsafe({
          message: {
            token: pushToken,
            data,
            android: { priority: "HIGH", ttl: `${ttlSeconds}s` },
          },
        }),
      ),
    );
    if (response.status >= 200 && response.status < 300) return "accepted";
    if (response.status === 401) cached = null;
    const failure = yield* response.json.pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.map(decodeSendFailure),
      Effect.orElseSucceed(() => Option.none()),
    );
    const unregistered =
      Option.isSome(failure) &&
      failure.value.error.details?.some((detail) => detail.errorCode === "UNREGISTERED") === true;
    if (unregistered) return "unregistered";
    return yield* new FirebaseSendError({ stage: "send", status: response.status });
  });

  return FirebaseSender.of({ send });
});

export const layer = Layer.effect(FirebaseSender, make);
