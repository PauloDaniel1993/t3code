import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createWayfinderEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    maps: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:wayfinder:maps",
      tag: WS_METHODS.subscribeWayfinderMaps,
      // A folder switch must release its watcher and the server's bounded subscription slot.
      idleTtlMs: 0,
    }),
    refreshMaps: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:wayfinder:refresh-maps",
      tag: WS_METHODS.wayfinderRefreshMaps,
    }),
  };
}
