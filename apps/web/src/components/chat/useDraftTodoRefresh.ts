import { type EnvironmentId, type ProjectId, TodoId } from "@t3tools/contracts/baseSchemas";
import { heldTodoRecords, sentTodosInput } from "@t3tools/client-runtime/project-todos";
import { sentTodoContexts } from "@t3tools/shared/composerContextReferences";
import { useEffect } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

/**
 * Keeps the draft's task chips to the words their tasks have now, whether or not the task list is
 * on screen. Only the draft's own tasks are followed, and only while it holds one; a send reads
 * the same answer to tell whether each is still there to take.
 */
export function useDraftTodoRefresh(
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
  composerTarget: ComposerThreadTarget,
) {
  // The draft's task chips and their words. One may arrive with old words at any time: restored
  // from a stash, pasted, or taken back out of a sent message.
  const chips = useComposerDraftStore((drafts) => {
    const draft = drafts.getComposerDraft(composerTarget);
    return sentTodoContexts(draft?.prompt ?? "", draft?.environmentContexts ?? [])
      .map((record) => `${record.todoId}\n${record.contextId}\n${record.text}`)
      .join("\n\n");
  });
  const { data: live } = useEnvironmentQuery(
    chips === "" || projectId === null
      ? null
      : serverEnvironment.todosLive({
          environmentId,
          input: sentTodosInput(
            projectId,
            chips.split("\n\n").map((chip) => ({ todoId: TodoId.make(chip.split("\n", 1)[0]!) })),
          ),
        }),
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
