import { expect, it } from "@effect/vitest";
import type { McpServerConfig } from "@t3tools/contracts/agentTools";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { klingServers, makeKlingCredits } from "./klingCredits.ts";

const http = (url: string, enabled = true): McpServerConfig => ({
  enabled,
  transport: { type: "http", url, headers: [] },
});
const server = { name: "kling", transport: http("https://kling.ai/mcp").transport };

/** A sign-in holding these tokens in turn: refusing one yields the next. */
const signedIn = (tokens: ReadonlyArray<string>): Parameters<typeof makeKlingCredits>[0] => ({
  holdsToken: () => Effect.succeed(tokens.length > 0),
  accessToken: (_server, refused) =>
    Effect.succeed(refused === undefined ? tokens[0] : tokens[tokens.indexOf(refused) + 1]),
});

const credits = JSON.stringify({
  userId: 42,
  membershipTypeDescription: "Standard",
  availableRemainCredits: 620,
});

/** Kling's side of the exchange: one valid token, one session, and event-stream tool answers. */
const klingHttp = (validToken: string, toolText: string, calls: Array<string>) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const reply = (body: string | null, init: ResponseInit) =>
        HttpClientResponse.fromWeb(request, new Response(body, init));
      if (request.headers.authorization !== `Bearer ${validToken}`) {
        calls.push("refused");
        return reply(null, { status: 401 });
      }
      if (request.body._tag !== "Uint8Array") throw new Error("expected a JSON body");
      const message = JSON.parse(new TextDecoder().decode(request.body.body));
      calls.push(message.method === "tools/call" ? message.params.name : message.method);
      if (message.method === "initialize") {
        return reply(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } }),
          { headers: { "content-type": "application/json", "mcp-session-id": "session" } },
        );
      }
      expect(request.headers["mcp-session-id"]).toBe("session");
      expect(request.headers["mcp-protocol-version"]).toBe("2025-03-26");
      if (message.method === "notifications/initialized") return reply(null, { status: 202 });
      const answer = { jsonrpc: "2.0", id: 2, result: { content: [{ text: toolText }] } };
      return reply(`: ping\n\nevent: message\ndata: ${JSON.stringify(answer)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }),
  );

const read = (tokens: ReadonlyArray<string>, client: HttpClient.HttpClient) =>
  makeKlingCredits(signedIn(tokens)).pipe(
    Effect.flatMap((kling) => kling.read(server)),
    Effect.provideService(HttpClient.HttpClient, client),
  );

it("finds enabled Kling servers by address, never by name", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: {
      video: http("https://kling.ai/mcp"),
      off: http("https://kling.ai/mcp", false),
      plain: http("http://kling.ai/mcp"),
      kling: http("https://notkling.ai/mcp"),
      suffix: http("https://kling.ai.evil.test/mcp"),
    },
  };
  expect(klingServers(settings).map(({ name }) => name)).toEqual(["video"]);
});

it.effect("reads the balance with only the credits tool", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const snapshot = yield* read(["good"], klingHttp("good", credits, calls));
    expect(snapshot).toMatchObject({
      id: "mcp:kling",
      kind: "mcp",
      label: "Kling",
      creditBalance: { accountId: "42", server: "kling", remaining: 620, plan: "Standard" },
    });
    expect(calls).toEqual([
      "initialize",
      "notifications/initialized",
      "query_membership_and_credits",
    ]);
  }),
);

it.effect("refreshes a refused token once, then asks for a new sign-in", () =>
  Effect.gen(function* () {
    const refreshed = yield* read(["old", "good"], klingHttp("good", credits, []));
    expect(refreshed?.creditBalance?.remaining).toBe(620);

    const calls: Array<string> = [];
    const refused = yield* read(["old", "older"], klingHttp("good", credits, calls));
    expect(refused?.error).toBe("Sign in to Kling again in Settings → Tools.");
    expect(refused?.creditBalance).toBeUndefined();
    expect(calls).toEqual(["refused", "refused"]);
  }),
);

it.effect("reports an unreadable answer and stays silent without a sign-in", () =>
  Effect.gen(function* () {
    const unreadable = yield* read(["good"], klingHttp("good", "Service busy", []));
    expect(unreadable?.error).toBe("Could not read Kling credits.");
    const noRequests = HttpClient.make(() => Effect.die("Unexpected network request"));
    expect(yield* read([], noRequests)).toBeUndefined();
  }),
);
