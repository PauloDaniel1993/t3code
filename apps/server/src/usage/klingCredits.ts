// Kling reports credits only through its MCP server, so T3 asks that server with the sign-in it
// already holds for agents. The tool is read-only and costs no credits.
import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { mcpServerReportsCredits } from "@t3tools/shared/agentTools";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import type * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";

const SESSION_HEADER = "mcp-session-id";
const PROTOCOL_VERSION = "2025-06-18";
const MAX_RESPONSE_BYTES = 1024 * 1024;
const SIGN_IN_AGAIN = "Sign in to Kling again in Settings → Tools.";

const KlingCredits = Schema.Struct({
  userId: Schema.Union([Schema.Number, Schema.String]),
  membershipTypeDescription: Schema.optional(Schema.String),
  availableRemainCredits: Schema.Finite,
});
const decodeCredits = Schema.decodeUnknownEffect(Schema.fromJsonString(KlingCredits));

const RpcReply = Schema.Struct({
  id: Schema.Number,
  result: Schema.Struct({
    protocolVersion: Schema.optional(Schema.String),
    isError: Schema.optional(Schema.Boolean),
    content: Schema.optional(Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) }))),
  }),
});
const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(RpcReply));

class KlingCreditsError extends Schema.TaggedError<KlingCreditsError>()("KlingCreditsError", {
  reason: Schema.Literals(["signIn", "failed"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const failed = (detail: string) => new KlingCreditsError({ reason: "failed", detail });

/** The enabled HTTP servers on Kling's own domain, whatever the user named them. */
export function klingServers(settings: ServerSettings): ReadonlyArray<ResolvedMcpServer> {
  return resolveAgentTools(settings, null).servers.filter(
    ({ transport }) => transport.type === "http" && mcpServerReportsCredits(transport.url),
  );
}

export const klingSourceId = (server: ResolvedMcpServer) =>
  UsageLimitSourceId.make(`mcp:${server.name}`);

/** Ends at the awaited reply, because a server may keep an event stream open after it. */
const readReply = Effect.fn("klingCredits.readReply")(function* (
  response: HttpClientResponse.HttpClientResponse,
  id: number,
) {
  let bytes = 0;
  const text = response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > MAX_RESPONSE_BYTES
        ? Effect.fail(failed("Kling's response exceeds 1 MiB."))
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
  );
  const messages = response.headers["content-type"]?.startsWith("text/event-stream")
    ? text.pipe(
        Stream.splitLines,
        Stream.filter((line) => line.startsWith("data:")),
        Stream.map((line) => line.slice("data:".length)),
      )
    : Stream.fromEffect(
        text.pipe(
          Stream.runFold(
            () => "",
            (all, chunk) => all + chunk,
          ),
        ),
      );
  const reply = yield* messages.pipe(
    Stream.map((message) => decodeReply(message)),
    Stream.filter((message) => Option.isSome(message) && message.value.id === id),
    Stream.runHead,
  );
  return yield* Option.match(Option.flatten(reply), {
    onNone: () => Effect.fail(failed("Kling did not answer the request.")),
    onSome: ({ result }) => Effect.succeed(result),
  });
});

/** @public */
export const makeKlingCredits = Effect.fn("klingCredits.make")(function* (
  oauth: Pick<McpClientOAuth.McpClientOAuth["Service"], "holdsToken" | "accessToken">,
) {
  const http = yield* HttpClient.HttpClient;

  const readWithToken = Effect.fn("klingCredits.readWithToken")(function* (
    url: string,
    token: string,
  ) {
    const session: Record<string, string> = {};
    const post = Effect.fn("klingCredits.post")(function* (message: Record<string, unknown>) {
      const response = yield* http
        .execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeaders({
              accept: "application/json, text/event-stream",
              ...session,
            }),
            HttpClientRequest.bearerToken(token),
            HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", ...message }),
          ),
        )
        .pipe(
          // A redirect would carry the token to an address nobody configured.
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        );
      if (response.status === 401) {
        return yield* new KlingCreditsError({ reason: "signIn", detail: SIGN_IN_AGAIN });
      }
      if (response.status >= 300) {
        return yield* failed(`Kling answered with HTTP ${response.status}.`);
      }
      return response;
    });

    const opened = yield* post({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "t3-code", version: "1.0.0" },
      },
    });
    const sessionId = opened.headers[SESSION_HEADER];
    if (sessionId !== undefined) session[SESSION_HEADER] = sessionId;
    const { protocolVersion } = yield* readReply(opened, 1);
    session["mcp-protocol-version"] = protocolVersion ?? PROTOCOL_VERSION;
    yield* post({ method: "notifications/initialized" });
    const called = yield* post({
      id: 2,
      method: "tools/call",
      params: { name: "query_membership_and_credits", arguments: {} },
    });
    const result = yield* readReply(called, 2);
    const text = result.content?.find((part) => part.text !== undefined)?.text;
    if (result.isError === true || text === undefined) {
      return yield* failed("Kling could not report credits.");
    }
    return yield* decodeCredits(text);
  }, Effect.scoped);

  /** Undefined when T3 holds no sign-in for the server, which is not worth a notice. */
  const read = Effect.fn("klingCredits.read")(function* (
    server: ResolvedMcpServer,
  ): Effect.fn.Return<UsageLimitSourceSnapshot | undefined> {
    if (server.transport.type !== "http" || !(yield* oauth.holdsToken(server))) return undefined;
    const { url } = server.transport;
    const signIn = new KlingCreditsError({ reason: "signIn", detail: SIGN_IN_AGAIN });
    const withToken = (refused?: string) =>
      oauth.accessToken(server, refused).pipe(
        Effect.filterOrFail(
          (token): token is string => token !== undefined && token !== refused,
          () => signIn,
        ),
      );
    const credits = yield* Effect.gen(function* () {
      const token = yield* withToken();
      return yield* readWithToken(url, token).pipe(
        Effect.catchIf(
          (error) => error._tag === "KlingCreditsError" && error.reason === "signIn",
          () => withToken(token).pipe(Effect.flatMap((next) => readWithToken(url, next))),
        ),
      );
    }).pipe(Effect.timeout("15 seconds"), Effect.result);
    const base = {
      id: klingSourceId(server),
      kind: "mcp",
      label: "Kling",
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      accounts: [],
    } as const;
    if (credits._tag === "Failure") {
      const error = credits.failure;
      yield* Effect.logDebug("kling credits read failed", { server: server.name, tag: error._tag });
      return {
        ...base,
        error:
          error._tag === "KlingCreditsError" && error.reason === "signIn"
            ? SIGN_IN_AGAIN
            : "Could not read Kling credits.",
      };
    }
    const plan = credits.success.membershipTypeDescription?.trim();
    return {
      ...base,
      creditBalance: {
        accountId: String(credits.success.userId),
        server: server.name,
        remaining: Math.max(0, credits.success.availableRemainCredits),
        ...(plan ? { plan } : {}),
      },
    };
  });

  return { read };
});
