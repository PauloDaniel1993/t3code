// Each run replaces only superseded in-progress snapshots; finals and control events stay lossless.
// Memory remains unbounded by design: upstream queues prevent backpressure, so a hard cap needs disk spooling.
// Count bytes only after a backlog forms; warn at 1,000 events or 8 MiB without failing a run.
// Provider failure drains accepted events; explicit close discards them. No extra queue or flush timer.
import type { ProviderSessionId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type {
  ProviderAdapterV2Error,
  ProviderAdapterV2Event,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { sanitizeProviderEvent } from "./ProviderEventPayload.ts";

const PROVIDER_EVENT_BACKLOG_MAX_ITEMS = 1_000;
const PROVIDER_EVENT_BACKLOG_MAX_BYTES = 8 * 1024 * 1024;

function replacementKey(event: ProviderAdapterV2Event): string | undefined {
  switch (event.type) {
    case "node.updated":
      return event.node.kind === "tool_call" && event.node.status === "running"
        ? JSON.stringify([
            event.type,
            event.driver,
            event.node.id,
            event.node.threadId,
            event.node.runId,
            event.node.providerThreadId,
            event.node.providerTurnId,
            event.node.parentNodeId,
            event.node.rootNodeId,
          ])
        : undefined;
    case "message.updated":
      return event.message.streaming
        ? JSON.stringify([
            event.type,
            event.driver,
            event.message.threadId,
            event.message.runId,
            event.message.id,
          ])
        : undefined;
    case "turn_item.updated":
      switch (event.turnItem.type) {
        case "assistant_message":
        case "reasoning":
        case "command_execution":
        case "dynamic_tool":
        case "file_change":
        case "file_search":
        case "web_search":
          return event.turnItem.status === "running"
            ? JSON.stringify([
                event.type,
                event.driver,
                event.turnItem.threadId,
                event.turnItem.runId,
                event.turnItem.providerTurnId,
                event.turnItem.id,
              ])
            : undefined;
        default:
          return undefined;
      }
    default:
      return undefined;
  }
}
type Entry = { event: ProviderAdapterV2Event; key: string | undefined; bytes: number };
const sizes = new WeakMap<ProviderAdapterV2Event, number>();
function eventBytes(event: ProviderAdapterV2Event): number {
  const cached = sizes.get(event);
  if (cached !== undefined) return cached;
  const bytes = Buffer.byteLength(JSON.stringify(event));
  sizes.set(event, bytes);
  return bytes;
}

export const makeProviderEventFlowStage = Effect.fnUntraced(function* (input: {
  readonly driver: ProviderAdapterV2Event["driver"];
  readonly providerSessionId: ProviderSessionId;
  readonly accept?: ((event: ProviderAdapterV2Event) => boolean) | undefined;
  readonly maxItems?: number;
  readonly maxBytes?: number;
  readonly pressure?: { items: number; bytes: number; warned: boolean };
}) {
  const wake = yield* Queue.unbounded<void, Cause.Done>();
  const pending = new Map<number, Entry>();
  const replaceable = new Map<string, Entry>();
  let admit: (event: ProviderAdapterV2Event) => boolean = () => true;
  let nextId = 0;
  let lookupReady = false;
  let inFlight: Entry | undefined;
  let ended = false;
  let interrupted = false;
  let failure: Cause.Cause<ProviderAdapterV2Error> | undefined;
  let notified = false;
  const pressure = input.pressure ?? { items: 0, bytes: 0, warned: false };
  const budget = {
    items: input.maxItems ?? PROVIDER_EVENT_BACKLOG_MAX_ITEMS,
    bytes: input.maxBytes ?? PROVIDER_EVENT_BACKLOG_MAX_BYTES,
  };
  let retainedBytes = 0;
  const adjust = (items: number, bytes: number) => {
    retainedBytes += bytes;
    pressure.items += items;
    pressure.bytes += bytes;
  };
  const warn = () => {
    if (pressure.warned || (pressure.items <= budget.items && pressure.bytes <= budget.bytes))
      return undefined;
    pressure.warned = true;
    return Effect.logWarning("orchestration-v2.provider-event-backlog", {
      driver: input.driver,
      providerSessionId: input.providerSessionId,
      items: pressure.items,
      bytes: pressure.bytes,
      maxItems: budget.items,
      maxBytes: budget.bytes,
    });
  };
  const notify = () => {
    if (notified) return;
    notified = true;
    Queue.offerUnsafe(wake, undefined);
  };
  const clear = () => {
    adjust(-pending.size - (inFlight === undefined ? 0 : 1), -retainedBytes);
    pending.clear();
    replaceable.clear();
    inFlight = undefined;
    lookupReady = false;
  };
  // The shared pump already has an Effect boundary. It can admit all subscribers
  // synchronously with sanitized events, then evaluate the optional warning in its current fiber.
  const offerUnsafe = (event: ProviderAdapterV2Event) => {
    // The subscription filter tracks ownership in publication order. Never replay it in filter().
    if (ended || input.accept?.(event) === false || !admit(event)) return undefined;
    if (pending.size === 0) lookupReady = false;
    // A consumer keeping up never needs a replacement key.
    // Materialize lookup only when another snapshot is actually waiting.
    if (pending.size > 0 && !lookupReady) {
      for (const entry of pending.values()) {
        entry.key = replacementKey(entry.event);
        if (entry.key === undefined) replaceable.clear();
        else replaceable.set(entry.key, entry);
      }
      lookupReady = true;
    }
    const key = pending.size === 0 ? undefined : replacementKey(event);
    const previous = key === undefined ? undefined : replaceable.get(key);
    const bytes = pending.size === 0 ? 0 : eventBytes(event);
    if (previous) {
      adjust(0, bytes - previous.bytes);
      previous.event = event;
      previous.bytes = bytes;
    } else {
      const entry = { event, key, bytes };
      adjust(1, bytes);
      pending.set(nextId++, entry);
      if (key === undefined) replaceable.clear();
      else replaceable.set(key, entry);
    }
    notify();
    return warn();
  };
  const offer = (raw: ProviderAdapterV2Event) =>
    Effect.suspend(() => offerUnsafe(sanitizeProviderEvent(raw)) ?? Effect.void);
  const end = Effect.sync(() => {
    ended = true;
    notify();
  });
  const close = Effect.sync(() => {
    ended = true;
    clear();
    Queue.endUnsafe(wake);
  });
  const interrupt = Effect.sync(() => {
    ended = true;
    interrupted = true;
    clear();
  }).pipe(Effect.andThen(Queue.interrupt(wake)));
  const take = Effect.fnUntraced(function* () {
    if (inFlight !== undefined) adjust(-1, -inFlight.bytes);
    inFlight = undefined;
    while (true) {
      if (interrupted) return yield* Effect.interrupt;
      const first = pending.entries().next().value;
      if (first) {
        const [id, entry] = first;
        pending.delete(id);
        if (entry.key !== undefined && replaceable.get(entry.key) === entry)
          replaceable.delete(entry.key);
        if (pending.size === 0) lookupReady = false;
        inFlight = entry;
        return entry.event;
      }
      if (failure) return yield* Effect.failCause(failure);
      if (ended) return yield* Cause.done();
      yield* Queue.take(wake);
      notified = false;
    }
  });
  return {
    offer,
    offerUnsafe,
    fail: (cause: Cause.Cause<ProviderAdapterV2Error>) =>
      Effect.sync(() => {
        if (ended) return;
        ended = true;
        failure = cause;
        notify();
      }),
    end,
    close,
    interrupt,
    // Configure before startTurn. Re-route the small pre-configuration tail too,
    // since inherited-background discovery may yield while the session is busy.
    filter: (predicate: (event: ProviderAdapterV2Event) => boolean) =>
      Effect.sync(() => {
        admit = predicate;
        lookupReady = true;
        replaceable.clear();
        for (const [id, entry] of pending) {
          if (!admit(entry.event)) {
            adjust(-1, -entry.bytes);
            pending.delete(id);
            continue;
          }
          entry.key = replacementKey(entry.event);
          if (entry.key === undefined) replaceable.clear();
          else replaceable.set(entry.key, entry);
        }
      }),
    events: Stream.fromEffectRepeat(take()).pipe(Stream.ensuring(close)),
    budget,
    usage: Effect.sync(() => ({
      items: pending.size + (inFlight === undefined ? 0 : 1),
      bytes: retainedBytes,
    })),
  };
});
export type ProviderEventFlowStage = Effect.Success<ReturnType<typeof makeProviderEventFlowStage>>;
