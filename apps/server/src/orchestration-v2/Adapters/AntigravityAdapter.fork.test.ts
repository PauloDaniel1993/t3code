import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { testLayer } from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { makeAntigravityAcpAdapterFlavor } from "./AntigravityAdapter.ts";

it.layer(testLayer())("Antigravity workspace access", (it) => {
  it.effect("keeps the attachment grant and native permission modes", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const fake = yield* makeFakeAcpRuntime();
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-workspace"),
        selfInvocation: yield* resolveSelfInvocation(),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        random: yield* SecureRandom.SecureRandom,
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        host,
        makeRuntime: (input) => {
          assert.deepEqual(input.additionalDirectoryGrants, [host.paths.attachmentsDir]);
          return Effect.succeed(fake.attach(input));
        },
      });
      assert.isUndefined(flavor.compactSession);
      for (const [runtimeMode, mode] of [
        ["approval-required", "default"],
        ["auto-accept-edits", "auto_edit"],
        ["full-access", "yolo"],
      ] as const) {
        assert.equal(
          flavor.sessionModeForPolicy?.({ runtimeMode, interactionMode: "default", cwd: null }),
          mode,
        );
      }
      yield* flavor.makeRuntime({
        cwd: host.paths.cwd,
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        mcpServers: [],
        clientInfo: { name: "test", version: "0.0.0" },
        clientCapabilities: {},
        protocolLogging: {
          logIncoming: false,
          logOutgoing: false,
          logger: () => Effect.void,
        },
        onTermination: () => Effect.void,
      });
    }),
  );
});
