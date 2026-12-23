import * as Layer from "effect/Layer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

it.effect("keeps a healthy runtime alive while text and lifecycle events remain unread", () =>
  Effect.gen(function* () {
    const runtime = yield* AcpSessionRuntime.make({
      spawn: {
        command: "node",
        args: [
          NodeURL.fileURLToPath(new URL("../../../scripts/acp-mock-agent.ts", import.meta.url)),
        ],
      },
      cwd: process.cwd(),
      clientInfo: { name: "unread-backlog-regression", version: "0.0.0" },
      authMethodId: "test",
    });
    let textChunks = 0;
    yield* runtime.handleSessionUpdate(({ update }) =>
      Effect.sync(() => {
        if (update.sessionUpdate === "agent_message_chunk") textChunks += 1;
      }),
    );
    yield* runtime.start();
    // Catalog consumers can lag while callbacks still project text and lifecycle updates.
    const exit = yield* Effect.gen(function* () {
      for (let turn = 0; turn < 200; turn++) {
        yield* runtime.prompt({ prompt: [{ type: "text", text: "hi" }] });
      }
    }).pipe(Effect.exit);
    assert.isTrue(Exit.isSuccess(exit));
    assert.equal(textChunks, 200);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
