import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TodoContextRecord } from "@t3tools/contracts/composerContext";
import type { TodoListResult } from "@t3tools/contracts/todo";
import {
  type GoneTodo,
  goneTodo,
  todoContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { ListRestartIcon, ListTodoIcon } from "lucide-react";
import { useGT } from "gt-react";

import { useTodoActivities } from "../state/threads";
import { textDirection } from "../textDirection";
import { ContextChipPopover } from "./contextChipParts";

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
    <ContextChipPopover
      kind="todo"
      icon={redo ? <ListRestartIcon /> : <ListTodoIcon />}
      label={redo ? gt`Redo: ${{ label }}` : label}
      labelClassName={reason ? "text-muted-foreground line-through decoration-current" : undefined}
      accessibleLabel={reason ? `${name}. ${reason}` : name}
      copyMarkdown={props.copyMarkdown}
      openOnHover
    >
      <div className="text-xs/5">
        {redo ? <p className="text-muted-foreground">{gt`Completed task to redo`}</p> : null}
        {reason ? <p className="text-muted-foreground">{reason}</p> : null}
        <p
          className="max-h-80 overflow-y-auto whitespace-pre-wrap wrap-anywhere"
          dir={textDirection(text)}
        >
          {text}
        </p>
      </div>
    </ContextChipPopover>
  );
}

export interface PendingTodos {
  readonly environmentId: EnvironmentId;
  readonly thread: Parameters<typeof goneTodo>[2];
  /** The message's tasks as they are now. */
  readonly list: TodoListResult | null;
}

/**
 * The task of a message no agent has yet, a draft's or a waiting one's, as its agent would get it
 * now: reworded, or to be left out.
 */
export function PendingTodoChip(props: PendingTodos & { readonly record: TodoContextRecord }) {
  const { environmentId, thread, list, record } = props;
  const todo = list?.todos.find(({ id }) => id === record.todoId) ?? null;
  const activity = useTodoActivities(environmentId, todo === null ? [] : [todo]).get(record.todoId);
  return (
    <TodoContextChip
      record={todo ? todoContextRecord({ ...todo, completedAt: record.completedAt }) : record}
      gone={list ? goneTodo(record, todo, thread, () => activity?.kept === true) : null}
    />
  );
}
