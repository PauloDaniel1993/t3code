import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TodoContextRecord } from "@t3tools/contracts/composerContext";
import type { TodoListResult } from "@t3tools/contracts/todo";
import {
  type GoneTodo,
  goneTodo,
  holdsTodos,
  todoContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { ListRestartIcon, ListTodoIcon } from "lucide-react";
import { useGT } from "gt-react";

import { useQuietThreadShellSelector } from "../state/entities";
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

/** As the server tells it: a thread this client has not loaded keeps nothing. */
const selectKeeps = (shell: EnvironmentThreadShell | null) => holdsTodos(shell?.source ?? null);

export interface PendingTodos {
  readonly environmentId: EnvironmentId;
  readonly thread: Parameters<typeof goneTodo>[2];
  /** The message's tasks as they are now. */
  readonly list: TodoListResult | null;
  /** When the message was sent, for one that waits in the queue. */
  readonly sentAt?: string | undefined;
  /** The draft goes to several models, each of which gets its tasks. */
  readonly shared?: true | undefined;
}

/**
 * The task of a message no agent has yet, a draft's or a waiting one's, as its agent would get it
 * now: reworded, or to be left out.
 */
export function PendingTodoChip(props: PendingTodos & { readonly record: TodoContextRecord }) {
  const { environmentId, thread, list, sentAt } = props;
  const record = props.shared ? { ...props.record, shared: props.shared } : props.record;
  const todo = list?.todos.find(({ id }) => id === record.todoId) ?? null;
  const holder = todo?.threadId;
  const keeps = useQuietThreadShellSelector(
    holder ? { environmentId, threadId: holder } : null,
    selectKeeps,
  );
  return (
    <TodoContextChip
      record={todo ? todoContextRecord({ ...todo, completedAt: record.completedAt }) : record}
      gone={list ? goneTodo(record, todo, thread, () => keeps, sentAt) : null}
    />
  );
}
