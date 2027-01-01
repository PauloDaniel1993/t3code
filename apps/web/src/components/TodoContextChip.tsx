import type { TodoContextRecord } from "@t3tools/contracts/composerContext";
import type { GoneTodo } from "@t3tools/shared/composerContextReferences";
import { ListRestartIcon, ListTodoIcon } from "lucide-react";
import { useGT } from "gt-react";

import { ContextChip, ContextChipLabel } from "./ContextChip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** Inline chip for an item of the project's to-do list, in the composer and in sent messages. */
export function TodoContextChip(props: {
  record: Pick<TodoContextRecord, "label" | "text" | "completedAt">;
  copyMarkdown?: string;
  /** Why the agent will be told to leave it out. */
  gone?: GoneTodo | null;
}) {
  const gt = useGT();
  const { label, text, completedAt } = props.record;
  // Sent, it asks for finished work to be done again.
  const redo = completedAt !== undefined;
  const leftOut = {
    finished: gt`Left out: already complete`,
    deleted: gt`Left out: deleted`,
    taken: gt`Left out: another thread has it`,
    moved: gt`Left out: it is on another project's list`,
  };
  const reason = props.gone ? leftOut[props.gone] : null;
  const name = redo ? gt`Completed task to redo, ${{ label }}` : gt`Task, ${{ label }}`;
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          kind="todo"
          tabIndex={0}
          aria-label={reason ? `${name}. ${reason}` : name}
          data-markdown-copy={props.copyMarkdown}
        >
          {redo ? <ListRestartIcon /> : <ListTodoIcon />}
          <ContextChipLabel
            className={reason ? "text-muted-foreground line-through decoration-current" : undefined}
          >
            {redo ? gt`Redo: ${{ label }}` : label}
          </ContextChipLabel>
        </ContextChip>
      }
      label={
        <>
          {redo ? <span className="block opacity-70">{gt`Completed task to redo`}</span> : null}
          {reason ? <span className="block opacity-70">{reason}</span> : null}
          <span className="line-clamp-12 whitespace-pre-wrap">{text}</span>
        </>
      }
    />
  );
}
