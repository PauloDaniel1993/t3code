import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VcsStatusStreamEvent } from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { subscribeVcsBranch } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";

const local = {
  refName: "main",
  isRepo: true,
  hasPrimaryRemote: false,
  isDefaultRef: true,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
};
const events: ReadonlyArray<VcsStatusStreamEvent> = [
  { _tag: "branch", refName: "main", isRepo: true },
  { _tag: "localUpdated", local },
];

it.effect.each(events)("reads a legacy $_tag status event as a branch", (event) =>
  Effect.gen(function* () {
    const target = new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make("legacy-vcs"),
      label: "Legacy VCS",
      httpBaseUrl: "https://legacy-vcs.example.test",
      wsBaseUrl: "wss://legacy-vcs.example.test",
    });
    const session = {
      client: { [WS_METHODS.subscribeVcsStatus]: () => Stream.make(event) },
      initialConfig: Effect.succeed({ environment: { capabilities: {} } } as ServerConfig),
      closed: Effect.never,
    } as unknown as RpcSession;
    const supervisor = EnvironmentSupervisor.of({
      target,
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
      }),
      session: yield* SubscriptionRef.make(Option.some(session)),
      prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
    const branch = yield* Stream.runHead(subscribeVcsBranch({ cwd: "/repo" })).pipe(
      Effect.provideService(EnvironmentSupervisor, supervisor),
    );
    expect(branch).toEqual(Option.some({ refName: "main", isRepo: true }));
  }),
);
