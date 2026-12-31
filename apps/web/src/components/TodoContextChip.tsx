import type { TodoContextRecord } from "@t3tools/contracts/composerContext";
import { ListTodoIcon } from "lucide-react";
import { useGT } from "gt-react";

import { ContextChip, ContextChipLabel } from "./ContextChip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** Inline chip for an item of the project's to-do list, in the composer and in sent messages. */
export function TodoContextChip(props: {
  record: Pick<TodoContextRecord, "label" | "text">;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  const { label, text } = props.record;
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          kind="todo"
          tabIndex={0}
          aria-label={gt`Task, ${{ label }}`}
          data-markdown-copy={props.copyMarkdown}
        >
          <ListTodoIcon />
          <ContextChipLabel>{label}</ContextChipLabel>
        </ContextChip>
      }
      label={<span className="line-clamp-12 whitespace-pre-wrap">{text}</span>}
    />
  );
}
