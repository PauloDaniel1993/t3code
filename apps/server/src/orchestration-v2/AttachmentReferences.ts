import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { htmlRenderFromToolItem, mcpAppFromToolItem } from "@t3tools/shared/toolOutput";

import {
  attachmentRelativePath,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { normalizeAttachmentRelativePath } from "../attachmentPaths.ts";
import { EffectOutboxV2 } from "./EffectOutbox.ts";
import {
  attachmentSourceRows,
  initializeAttachmentReferenceIndex,
  isCompleteAttachmentReferenceIndex,
  readAttachmentReferenceIndexState,
  requireCompleteAttachmentReferenceIndex,
} from "./AttachmentReferenceIndex.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

const isAttachment = Schema.is(ChatAttachment);
const decodePayload = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function attachmentReferences(payload: unknown): Array<{ id: string; relativePath: string }> {
  if (isAttachment(payload)) {
    const relativePath = attachmentRelativePath(payload);
    return relativePath === null ||
      normalizeAttachmentRelativePath(relativePath) !== relativePath ||
      relativePath.includes("/")
      ? []
      : [{ id: payload.id, relativePath }];
  }
  if (Array.isArray(payload)) return payload.flatMap(attachmentReferences);
  return Predicate.isObject(payload) ? Object.values(payload).flatMap(attachmentReferences) : [];
}

/**
 * An attachment id carries a sanitized, truncated thread id, so it can name several threads.
 * LIKE only narrows the scan: each `-` may stand for any run of replaced characters.
 */
const threadsNamedByAttachmentId = Effect.fnUntraced(function* (attachmentId: string) {
  const segment = parseThreadSegmentFromAttachmentId(attachmentId);
  if (segment === null) return [];
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE thread_id LIKE ${`%${segment.replaceAll("-", "%")}%`}
  `;
  return rows
    .map((row) => row.thread_id)
    .filter((threadId) => toSafeThreadAttachmentSegment(threadId) === segment);
});

/**
 * Pages a live thread's tool calls published (`html_render`, captured MCP App
 * documents) are stored as `<id>.html`. Providers wrap tool output in different
 * envelopes, so this reads them with the parsers the client renders them with.
 * Forks copy their source's items, so the page may be minted for another thread.
 */
const findToolPage = Effect.fnUntraced(function* (attachmentId: string, threadId?: string) {
  if (!attachmentId.endsWith("-html")) return null;
  const owners =
    threadId === undefined ? yield* threadsNamedByAttachmentId(attachmentId) : [threadId];
  if (owners.length === 0) return null;
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ thread_id: string; payload_json: string }>`
    SELECT item.thread_id, item.payload_json
    FROM orchestration_v2_projection_turn_items AS item
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = item.thread_id
    JOIN projection_projects AS project ON project.project_id = thread.project_id
    WHERE item.thread_id IN ${sql.in(owners)} AND item.type = 'dynamic_tool'
      AND instr(item.payload_json, ${attachmentId}) > 0
      AND thread.deleted_at IS NULL AND project.deleted_at IS NULL
  `;
  const published = rows.find((row) => {
    const item = decodePayload(row.payload_json);
    if (!Predicate.isObject(item)) return false;
    const tool = {
      toolName: typeof item.toolName === "string" ? item.toolName : null,
      output: item.output,
    };
    const page = htmlRenderFromToolItem(tool) ?? mcpAppFromToolItem(tool);
    return page?.attachmentId === attachmentId;
  });
  return published === undefined
    ? null
    : {
        threadId: ThreadId.make(published.thread_id),
        relativePath: `${attachmentId}.html`,
      };
});

/** Prefer trusted partial rows; fallback parses only one thread's unread source rows. */
export const findReadableAttachment = Effect.fnUntraced(function* (
  attachmentId: string,
  threadId?: string,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      let state = yield* readAttachmentReferenceIndexState();
      if (state === undefined) {
        // Broken triggers could leave stale rows: reset before trusting the partial index.
        yield* initializeAttachmentReferenceIndex();
        state = yield* readAttachmentReferenceIndexState();
      }
      if (state === undefined) return null;
      const lookup = (candidates: Statement.Fragment) => sql<{
        thread_id: string;
        attachment_json: string;
      }>`
    SELECT reference.thread_id, reference.attachment_json
    FROM (${candidates}) AS reference
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = reference.thread_id
    JOIN projection_projects AS project ON project.project_id = thread.project_id
    LEFT JOIN orchestration_v2_legacy_imports AS imported ON imported.thread_id = reference.thread_id
    WHERE reference.attachment_id = ${attachmentId}
      AND json_extract(reference.attachment_json, '$.type') IN ('image', 'file')
      AND ${threadId === undefined ? sql`1` : sql`reference.thread_id = ${threadId}`}
      AND thread.deleted_at IS NULL AND project.deleted_at IS NULL
      AND (reference.source <> 'legacy' OR imported.transcript_imported_at IS NULL)
    ORDER BY reference.thread_id LIMIT 1
  `;
      const indexed = yield* lookup(
        sql`SELECT source, thread_id, attachment_id, attachment_json FROM fork_v2_attachment_references`,
      );
      // Client input narrows the fallback; only exact persisted, live references grant access.
      const fallbackThread = threadId ?? parseThreadSegmentFromAttachmentId(attachmentId);
      const row =
        indexed[0] ??
        (state.complete === 1 || fallbackThread === null
          ? undefined
          : (yield* lookup(sql`
        SELECT payload.source, payload.thread_id, json_extract(attachment.value, '$.id') AS attachment_id,
          attachment.value AS attachment_json
        FROM (${yield* attachmentSourceRows(fallbackThread, undefined, state)}) AS payload, json_tree(payload.payload_json) AS attachment
        WHERE attachment.type = 'object' AND json_extract(attachment.value, '$.id') = ${attachmentId}
      `))[0]);
      if (row === undefined) return yield* findToolPage(attachmentId, threadId);
      const reference = attachmentReferences(decodePayload(row.attachment_json))[0];
      return reference === undefined
        ? null
        : {
            threadId: ThreadId.make(row.thread_id),
            relativePath: reference.relativePath,
          };
    }),
  );
});

/** One point-index query for an entire bounded cleanup batch. */
export const referencedAttachmentPaths = Effect.fnUntraced(function* (
  attachmentIds: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  if (attachmentIds.length === 0) return new Set<string>();
  yield* requireCompleteAttachmentReferenceIndex();
  const rows = yield* sql<{ attachment_id: string; attachment_json: string }>`
    SELECT reference.attachment_id, reference.attachment_json
    FROM fork_v2_attachment_references AS reference
    LEFT JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = reference.thread_id
    LEFT JOIN orchestration_v2_legacy_imports AS imported ON imported.thread_id = reference.thread_id
    WHERE reference.attachment_id COLLATE NOCASE IN (${sql.join(",", false)([...attachmentIds, "*"].map((id) => sql`${id}`))}) AND thread.deleted_at IS NULL
      AND (reference.source <> 'legacy' OR imported.transcript_imported_at IS NULL)
  `;
  const retained = new Set<string>();
  for (const row of rows) {
    const references = attachmentReferences(decodePayload(row.attachment_json));
    // Malformed legacy metadata retains all formats for this ID.
    if (references.length === 0) retained.add(row.attachment_id.toLowerCase());
    for (const reference of references) retained.add(reference.relativePath.toLowerCase());
  }
  return retained;
});

export const mayPruneAttachmentReferences = (
  event: OrchestrationV2DomainEvent,
): event is OrchestrationV2DomainEvent & {
  readonly type: "thread.deleted" | "message.updated" | "turn-item.updated";
} =>
  event.type === "thread.deleted" ||
  (event.type === "message.updated" &&
    (!event.payload.streaming || event.payload.attachments.length > 0)) ||
  (event.type === "turn-item.updated" &&
    (event.payload.type === "user_message" ||
      event.payload.type === "user_input_request" ||
      (event.payload.type === "assistant_message" &&
        (!event.payload.streaming || (event.payload.attachments?.length ?? 0) > 0))));

/** Called inside EventSink's transaction so projection changes and cleanup cannot diverge. */
export const applyWithAttachmentPruning = Effect.fnUntraced(function* (
  stored: OrchestrationV2StoredEvent,
  apply: ReturnType<ProjectionStoreV2Shape["apply"]>,
) {
  const event = stored.event;
  if (!mayPruneAttachmentReferences(event)) {
    yield* apply;
    return 0;
  }
  const sql = yield* SqlClient.SqlClient;
  const loadCommandId =
    stored.commandId === null
      ? sql<{ command_id: string | null }>`
          SELECT command_id FROM orchestration_events WHERE event_id = ${event.id}
        `.pipe(Effect.map((rows) => rows[0]?.command_id))
      : Effect.succeed(stored.commandId);
  const deletionCommandId = event.type === "thread.deleted" ? yield* loadCommandId : undefined;
  // The deletion command already queues cleanup and accounts for history shown by live forks.
  if (deletionCommandId != null) {
    yield* apply;
    return 0;
  }
  const oldPayloads = (yield* isCompleteAttachmentReferenceIndex())
    ? yield* sql<{ payload_json: string }>`
    SELECT reference.attachment_json AS payload_json
    FROM fork_v2_attachment_references AS reference
    LEFT JOIN orchestration_v2_legacy_imports AS imported ON imported.thread_id = reference.thread_id
    WHERE ${
      event.type === "thread.deleted"
        ? sql`reference.thread_id = ${event.threadId}`
        : sql`reference.source = ${event.type === "message.updated" ? "message" : "item"} AND reference.row_id = ${event.payload.id}`
    }
      AND (reference.source <> 'legacy' OR imported.transcript_imported_at IS NULL)
  `
    : yield* sql<{ payload_json: string | null }>`
    SELECT payload.payload_json FROM (${yield* attachmentSourceRows(
      event.threadId,
      event.type === "thread.deleted"
        ? undefined
        : {
            source: event.type === "message.updated" ? "message" : "item",
            id: event.payload.id,
          },
    )}) AS payload
    LEFT JOIN orchestration_v2_legacy_imports AS imported ON imported.thread_id = payload.thread_id
    WHERE payload.source <> 'legacy' OR imported.transcript_imported_at IS NULL
  `;
  const retained = new Set(
    event.type === "thread.deleted"
      ? []
      : attachmentReferences({
          attachments: "attachments" in event.payload ? event.payload.attachments : [],
          answers: "questionAnswer" in event.payload ? event.payload.questionAnswer : undefined,
        }).map((reference) => reference.relativePath),
  );
  const removed = new Map(
    oldPayloads.flatMap((row) =>
      attachmentReferences(row.payload_json === null ? null : decodePayload(row.payload_json))
        .filter((reference) => !retained.has(reference.relativePath))
        .map((reference) => [reference.relativePath, reference.id] as const),
    ),
  );
  yield* apply;
  if (removed.size === 0) return 0;
  const outbox = yield* EffectOutboxV2;
  const commandId = event.type === "thread.deleted" ? deletionCommandId : yield* loadCommandId;
  yield* outbox.enqueue([
    {
      id: `effect:${event.id}:attachment.prune`,
      commandId: CommandId.make(commandId ?? `attachment-prune:${event.id}`),
      threadId: event.threadId,
      request: {
        type: "attachment.cleanup",
        attachmentIds: Array.from(new Set(removed.values())),
        relativePaths: Array.from(removed.keys()),
        // Forks can still show inherited files without their own attachment rows.
        ...(event.type === "thread.deleted" ? {} : { skipReferenced: true }),
      },
    },
  ]);
  return 1;
});
