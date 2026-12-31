import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { todoContextRecord } from "@t3tools/shared/composerContextReferences";
import { useEffect } from "react";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

/**
 * Keeps the draft's task chips to the words their tasks have now, whether or not the task list is
 * on screen. The project's list is only followed while the draft holds a task.
 */
export function useDraftTodoRefresh(
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
  composerTarget: ComposerThreadTarget,
) {
  // The draft's task chips and their words. One may arrive with old words at any time: restored
  // from a stash, pasted, or taken back out of a sent message.
  const chips = useComposerDraftStore((drafts) =>
    (drafts.getComposerDraft(composerTarget)?.environmentContexts ?? [])
      .flatMap((record) => (record.kind === "todo" ? [`${record.contextId}\n${record.text}`] : []))
      .join("\n\n"),
  );
  const { data: live } = useEnvironmentQuery(
    chips === "" || projectId === null
      ? null
      : serverEnvironment.todosLive({ environmentId, input: { projectId } }),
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
    drafts.addEnvironmentContexts(
      composerTarget,
      live.todos.map(todoContextRecord).filter((record) => held.has(record.contextId)),
    );
  }, [live, composerTarget, chips]);
}
