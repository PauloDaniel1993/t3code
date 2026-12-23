import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import {
  applyWithAttachmentPruning,
  mayPruneAttachmentReferences,
} from "./AttachmentReferences.ts";
import { EffectOutboxV2 } from "./EffectOutbox.ts";
import { ProjectionStoreV2, ProjectionStoreApplyEventError } from "./ProjectionStore.ts";

/** EventSink owns the transaction. Rebuilds use the base store and only rebuild the index. */
export const layer = Layer.effect(
  ProjectionStoreV2,
  Effect.gen(function* () {
    const base = yield* ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutboxV2;
    return ProjectionStoreV2.of({
      ...base,
      prepareProgress: Effect.fn("ProjectionStoreV2.prepareProgress")(
        (event, payloadJson, ordinal) =>
          mayPruneAttachmentReferences(event)
            ? Effect.undefined
            : (base.prepareProgress?.(event, payloadJson, ordinal) ?? Effect.undefined),
      ),
      // Flush projections before inspecting any event that can remove a reference.
      applyStoredEvents: Effect.fnUntraced(function* (events) {
        let start = 0;
        let attachmentCleanupCount = 0;
        for (const [index, stored] of events.entries()) {
          if (!mayPruneAttachmentReferences(stored.event)) continue;
          if (start < index) yield* base.applyStoredEvents(events.slice(start, index));
          attachmentCleanupCount += yield* applyWithAttachmentPruning(
            stored,
            base.applyStoredEvents([stored]).pipe(Effect.asVoid),
          ).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.provideService(EffectOutboxV2, outbox),
            Effect.mapError(
              (cause) =>
                new ProjectionStoreApplyEventError({ eventType: stored.event.type, cause }),
            ),
          );
          start = index + 1;
        }
        if (start < events.length) {
          yield* base.applyStoredEvents(start === 0 ? events : events.slice(start));
        }
        return attachmentCleanupCount;
      }),
    });
  }),
);
