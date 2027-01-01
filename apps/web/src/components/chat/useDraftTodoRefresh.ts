import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { heldTodoRecords, sentTodoIds } from "@t3tools/client-runtime/project-todos";
import { sentTodoContexts } from "@t3tools/shared/composerContextReferences";
import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

/**
 * Keeps the draft's task chips to what their tasks are now, in words and completion, whether or not the task list is
 * on screen. Only the draft's own tasks are followed, and only while it holds one; a send reads
 * the same answer to tell whether each is still there to take.
 */
export function useDraftTodoRefresh(
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
  composerTarget: ComposerThreadTarget,
) {
  const sent = (drafts: ReturnType<typeof useComposerDraftStore.getState>) => {
    const draft = drafts.getComposerDraft(composerTarget);
    return sentTodoContexts(draft?.prompt ?? "", draft?.environmentContexts ?? []);
  };
  // Taken from the records, never read back out of text: a task's words may hold any line.
  const todoIds = useComposerDraftStore(useShallow((drafts) => sentTodoIds(sent(drafts))));
  // What the chips say of their tasks, only to tell when one changed. One may arrive with old words at any time:
  // restored from a stash, pasted, or taken back out of a sent message.
  const chips = useComposerDraftStore((drafts) =>
    sent(drafts)
      .map((record) => `${record.contextId}\n${record.completedAt}\n${record.text}`)
      .join("\n\n"),
  );
  const { data: live } = useEnvironmentQuery(
    todoIds.length === 0 || projectId === null
      ? null
      : serverEnvironment.todosLive({ environmentId, input: { projectId, todoIds } }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the draft lives in a store outside React: a task reworded in the list, by anyone, must not be sent with the words its chip was given
  useEffect(() => {
    if (!live || chips === "") return;
    const drafts = useComposerDraftStore.getState();
    const held = new Set(
      drafts
        .getComposerDraft(composerTarget)
        ?.environmentContexts.flatMap((record) =>
          record.kind === "todo" ? [record.contextId] : [],
        ),
    );
    // Adding a task the draft already holds changes nothing but its words.
    drafts.addEnvironmentContexts(composerTarget, heldTodoRecords(live, held));
  }, [live, composerTarget, chips]);
}
