import type { TodoContextRecord } from "@t3tools/contracts/composerContext";
import { ListRestartIcon, ListTodoIcon } from "lucide-react";
import { useGT } from "gt-react";

import { ContextChip, ContextChipLabel } from "./ContextChip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** Inline chip for an item of the project's to-do list, in the composer and in sent messages. */
export function TodoContextChip(props: {
  record: Pick<TodoContextRecord, "label" | "text" | "completedAt">;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  const { label, text, completedAt } = props.record;
  // Sent, it asks for finished work to be done again.
  const redo = completedAt !== undefined;
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          kind="todo"
          tabIndex={0}
          aria-label={redo ? gt`Completed task to redo, ${{ label }}` : gt`Task, ${{ label }}`}
          data-markdown-copy={props.copyMarkdown}
        >
          {redo ? <ListRestartIcon /> : <ListTodoIcon />}
          <ContextChipLabel>{redo ? gt`Redo: ${{ label }}` : label}</ContextChipLabel>
        </ContextChip>
      }
      label={
        <>
          {redo ? <span className="block opacity-70">{gt`Completed task to redo`}</span> : null}
          <span className="line-clamp-12 whitespace-pre-wrap">{text}</span>
        </>
      }
    />
  );
}
