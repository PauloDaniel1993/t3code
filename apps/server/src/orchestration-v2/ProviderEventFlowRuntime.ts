import type { ThreadId } from "@t3tools/contracts";
import type {
  ProviderAdapterV2Error,
  ProviderAdapterV2Event,
  ProviderAdapterV2EventSubscription,
  ProviderAdapterV2SessionRuntime,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderAdapterEventStreamError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  makeProviderEventFlowStage,
  type ProviderEventFlowStage,
} from "./ProviderEventFlowStage.ts";
import { sanitizeProviderEvent } from "./ProviderEventPayload.ts";
import {
  routeProviderEvent,
  type ProviderEventRouteIdentity,
  type ProviderEventRoutingState,
} from "./RunExecutionService.ts";

const subscriptions = new WeakMap<ProviderAdapterV2EventSubscription, ProviderEventFlowStage>();
const closures = new WeakMap<ProviderAdapterV2SessionRuntime, Effect.Effect<void>>();
const publications = new WeakMap<
  ProviderAdapterV2SessionRuntime,
  (event: ProviderAdapterV2Event) => Effect.Effect<void>
>();
const endings = new WeakMap<
  ProviderAdapterV2SessionRuntime,
  (afterDrain: Effect.Effect<void>) => Effect.Effect<void>
>();
const failures = new WeakMap<
  ProviderAdapterV2SessionRuntime,
  (
    detail: string,
    afterDrain: Effect.Effect<void>,
    cause?: Cause.Cause<ProviderAdapterV2Error>,
    detachedThreadId?: ThreadId,
  ) => Effect.Effect<void>
>();

/** One attachment at session creation; raw events never enter an upstream subscriber queue. */
export const attachProviderEventFlow = Effect.fnUntraced(function* (
  runtime: ProviderAdapterV2SessionRuntime,
  decorate: (runtime: ProviderAdapterV2SessionRuntime) => ProviderAdapterV2SessionRuntime,
  scope: Scope.Closeable,
) {
  const stages = new Set<ProviderEventFlowStage>();
  const pressure = { items: 0, bytes: 0, warned: false };
  let finishStage: ((stage: ProviderEventFlowStage) => Effect.Effect<void>) | undefined;
  let releaseCleanup: Effect.Effect<void> | undefined;
  const seal = Effect.fn("ProviderEventFlowRuntime.seal")(function* (
    afterDrain?: Effect.Effect<void>,
    cause?: Cause.Cause<ProviderAdapterV2Error>,
  ) {
    if (finishStage !== undefined) return;
    finishStage = (stage) => (cause === undefined ? stage.end : stage.fail(cause));
    if (stages.size > 0) releaseCleanup = afterDrain;
    // Keep the sealed stages alive until each consumer drains and unregisters.
    yield* Effect.forEach(stages, finishStage, { discard: true });
  });
  const close = Effect.gen(function* () {
    finishStage = (stage) => Effect.asVoid(stage.interrupt);
    yield* Effect.forEach(stages, finishStage, { discard: true });
    stages.clear();
  });
  const subscribeEvents = Effect.fn("ProviderEventFlowRuntime.subscribeEvents")(function* (
    accept?: (event: ProviderAdapterV2Event) => boolean,
  ) {
    const stage = yield* makeProviderEventFlowStage({
      driver: runtime.driver,
      providerSessionId: runtime.providerSessionId,
      pressure,
      accept,
    });
    if (finishStage !== undefined) {
      yield* finishStage(stage);
      return { events: stage.events, close: stage.close };
    }
    stages.add(stage);
    const unregister = Effect.suspend(() => {
      if (!stages.delete(stage)) return Effect.void;
      if (stages.size !== 0 || releaseCleanup === undefined) return stage.close;
      // Only the last pre-release subscriber can finish the sweep, off the run's failure path.
      const cleanup = releaseCleanup;
      releaseCleanup = undefined;
      return stage.close.pipe(Effect.andThen(Effect.forkDetach(cleanup)), Effect.asVoid);
    });
    const subscription = {
      events: stage.events.pipe(Stream.ensuring(unregister)),
      close: unregister,
    };
    subscriptions.set(subscription, stage);
    return subscription;
  });
  const stagedRuntime = {
    ...runtime,
    get providerSession() {
      return runtime.providerSession;
    },
    events: runtime.events.pipe(Stream.map(sanitizeProviderEvent)),
  };
  const decoratedRuntime = decorate(stagedRuntime);
  const exposedRuntime = {
    ...decoratedRuntime,
    get providerSession() {
      return decoratedRuntime.providerSession;
    },
    subscribeEvents,
    events: Stream.unwrap(
      subscribeEvents().pipe(Effect.map((subscription) => subscription.events)),
    ),
  };
  closures.set(exposedRuntime, close);
  publications.set(exposedRuntime, (event) =>
    Effect.suspend(() => {
      if (finishStage !== undefined) return Effect.void;
      let warning = Effect.void;
      for (const stage of stages) warning = stage.offerUnsafe(event) ?? warning;
      return warning;
    }),
  );
  const fail = (
    detail: string,
    afterDrain?: Effect.Effect<void>,
    cause?: Cause.Cause<ProviderAdapterV2Error>,
    detachedThreadId?: ThreadId,
  ) =>
    seal(
      afterDrain,
      cause ??
        Cause.fail(
          new ProviderAdapterEventStreamError({
            driver: runtime.driver,
            providerSessionId: runtime.providerSessionId,
            raisedByT3: true,
            ...(detachedThreadId === undefined ? {} : { detachedThreadId }),
            cause: detail,
          }),
        ),
    );
  endings.set(exposedRuntime, seal);
  failures.set(exposedRuntime, fail);
  // Non-graceful release is a fence too. Shutdown explicitly closes below.
  yield* Scope.addFinalizer(
    scope,
    Effect.suspend(() =>
      finishStage === undefined ? fail("Provider session released.") : Effect.void,
    ),
  );
  return { runtime: stagedRuntime, exposedRuntime };
});

/** Match upstream's explicit shutdown discard; other release paths drain. */
export function closeProviderEventFlow(
  runtime: ProviderAdapterV2SessionRuntime,
): Effect.Effect<void> {
  return closures.get(runtime) ?? Effect.void;
}

/** Seal retained events with upstream's specific session-release reason. */
export function failProviderEventFlow(
  runtime: ProviderAdapterV2SessionRuntime,
  detail: string,
  afterDrain: Effect.Effect<void>,
  cause?: Cause.Cause<ProviderAdapterV2Error>,
  detachedThreadId?: ThreadId,
): Effect.Effect<void> {
  return failures.get(runtime)?.(detail, afterDrain, cause, detachedThreadId) ?? Effect.void;
}

/** Publish only after the session manager has normalized retry terminals. */
export function publishProviderEventFlow(
  runtime: ProviderAdapterV2SessionRuntime,
  event: ProviderAdapterV2Event,
): Effect.Effect<void> {
  return publications.get(runtime)?.(event) ?? Effect.void;
}

export function endProviderEventFlow(
  runtime: ProviderAdapterV2SessionRuntime,
  afterDrain: Effect.Effect<void>,
): Effect.Effect<void> {
  return endings.get(runtime)?.(afterDrain) ?? Effect.void;
}

/** Admission and consumption use independent copies of the authoritative V2 router. */
export const configureProviderEventFlow = Effect.fnUntraced(function* (
  subscription: ProviderAdapterV2EventSubscription,
  identity: ProviderEventRouteIdentity,
  routing: Ref.Ref<ProviderEventRoutingState>,
) {
  const stage = subscriptions.get(subscription);
  if (stage === undefined) return;
  let state = yield* Ref.get(routing);
  yield* stage.filter((event) => {
    // Even rejected events wake background-work checks after the terminal. A rejected
    // handoff must also reach the consumer so it can retire the moved child's work.
    if (state.rootTurnEnded) return true;
    const [accepted, next] = routeProviderEvent(event, identity, state);
    const changed = next !== state;
    state = next;
    return accepted || changed;
  });
});
