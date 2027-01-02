import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  TODO_FIRST_PAGE,
  TODO_PAGE,
  type TodoActivity,
  type TodoRows,
  todoAsksUser,
  todoEditingRowsAtom,
  todoFieldAtom,
  todoLimitsAtom,
  todoRefusal,
  todoSections,
} from "@t3tools/client-runtime/project-todos";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type Todo,
  TODO_COMPLETED_LIMIT_MAX,
  TODO_TEXT_MAX_CHARS,
  type TodoStatus,
  type TodoThread,
} from "@t3tools/contracts/todo";
import { todoContextRecord } from "@t3tools/shared/composerContextReferences";
import { sliceCodeUnits } from "@t3tools/shared/String";
import { Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleIcon,
  CopyIcon,
  CornerDownLeftIcon,
  EllipsisIcon,
  GripVerticalIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { requestConfirmDialog } from "../../confirmDialog";
import { namedClipboardTarget, writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { observeResize } from "../../lib/observeResize";
import { useSideChatLinkClick } from "../../lib/useSideChatLinkClick";
import { cn } from "../../lib/utils";
import {
  TextFieldDictationCover,
  TextFieldSpeechControls,
  useTextFieldSpeech,
} from "../../speech/useTextFieldSpeech";
import { useEnvironmentQuery } from "../../state/query";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { environmentThreadShells, useTodoActivities } from "../../state/threads";
import { textDirection } from "../../textDirection";
import { CircleCheckFilledIcon } from "../Icons";
import { Button, InlineButton } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { useTodoCommands } from "./useTodoCommands";
import {
  COMPOSER_TODO_DRAG_TYPE,
  encodeTodoDragPayload,
  TODO_REFUSAL_MESSAGES,
} from "./composerMentionDrag";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "./providerIconUtils";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const SECTIONS = [
  { status: "todo", label: msg({ context: "task list section: not started" })`To do` },
  { status: "doing", label: msg({ context: "task list section: in progress" })`Doing` },
  { status: "done", label: msg({ context: "task list section: finished" })`Complete` },
] as const satisfies ReadonlyArray<{ status: TodoStatus; label: unknown }>;

const OpenSections = Schema.Struct({
  tasks: Schema.Boolean,
  todo: Schema.Boolean,
  doing: Schema.Boolean,
  done: Schema.Boolean,
});
const DEFAULT_OPEN: typeof OpenSections.Type = {
  tasks: true,
  todo: true,
  doing: true,
  done: false,
};

const NO_TODOS = { todos: [], completedCount: 0 };

const selectShellTitle = (shell: EnvironmentThreadShell | null) => shell?.title.trim() || null;
const selectShellProvider = (shell: EnvironmentThreadShell | null) =>
  shell?.runtime?.providerInstanceId ?? shell?.modelSelection.instanceId ?? null;
const selectShellModel = (shell: EnvironmentThreadShell | null) =>
  shell?.modelSelection.model ?? null;

/** A task's text with the mic, for adding and for editing. Enter saves; Shift+Enter breaks the line. */
function TodoField(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  ownerKey: string;
  initialText?: string;
  autoFocus?: boolean;
  label: string;
  action: ReactNode;
  actionLabel: string;
  onSubmit: (text: string) => Promise<boolean>;
  /** The text was saved. */
  onSaved?: () => void;
  onCancel?: () => void;
}) {
  const gt = useGT();
  const saved = props.initialText ?? "";
  const state = todoFieldAtom(props.ownerKey);
  const field = useAtomValue(state);
  const setField = useAtomSet(state);
  const text = field.text ?? saved;
  const { saving } = field;
  const change = (value: string) =>
    setField((current) => ({ ...current, text: value === saved ? null : value }));
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const speech = useTextFieldSpeech({
    environmentId: props.environmentId,
    projectId: props.projectId,
    ownerKey: props.ownerKey,
    text,
    textareaRef,
    onTextChange: change,
    disabled: saving,
  });
  const submit = async (value: string) => {
    const trimmed = value.trim();
    if (trimmed.length === 0 || saving) return;
    // The field holds any length: a limit on it would cut a long paste and save the rest.
    if (trimmed.length > TODO_TEXT_MAX_CHARS) {
      toastManager.add({
        type: "error",
        title: gt`This task is too long`,
        description: gt`It has ${{ count: trimmed.length }} characters. A task holds up to ${{ max: TODO_TEXT_MAX_CHARS }}.`,
      });
      return;
    }
    if (props.onCancel === undefined) {
      // A new task leaves the field at once, so the next one can be typed while it is saved. Its
      // words come back, before any typed since, if it was not.
      change("");
      if (await props.onSubmit(trimmed)) return;
      setField(({ text, ...current }) => ({
        ...current,
        text: text === null ? trimmed : `${trimmed}\n${text}`,
      }));
      return;
    }
    setField((current) => ({ ...current, saving: true }));
    const submitted = await props.onSubmit(trimmed);
    // The card may have closed and come back meanwhile: its new field was locked by the same
    // save, and is cleared by it.
    setField((current) => ({ text: submitted ? null : current.text, saving: false }));
    if (submitted) props.onSaved?.();
  };
  const submitAfterDictation = () => speech.submitAfterDictation((value) => void submit(value));
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) submitAfterDictation();
    } else if (event.key === "Escape" && props.onCancel) {
      event.preventDefault();
      event.stopPropagation();
      // A save on its way ends the edit itself; cancelling now would let it close a later one.
      if (!saving) cancel();
    }
  };
  const cancel = () => {
    speech.cancel();
    setField((current) => ({ ...current, text: null }));
    props.onCancel?.();
  };
  return (
    // The controls drop to a line of their own when a dictation notice makes them too wide, and
    // always under an edit, so a task's words keep the width they have in the list.
    <form
      className="flex min-w-0 flex-wrap items-end rounded-lg border border-input bg-background pe-1 text-base/6 ring-ring/24 transition-shadow has-[textarea:focus-visible]:border-ring has-[textarea:focus-visible]:ring-3 has-[textarea:focus-visible]:ring-inset sm:text-xs/5 dark:bg-input/32"
      onSubmit={(event) => {
        event.preventDefault();
        submitAfterDictation();
      }}
    >
      <div
        className={cn(
          "min-w-28 flex-1",
          props.onCancel ? "basis-full" : "pointer-coarse:self-center",
        )}
      >
        <TextFieldDictationCover speech={speech}>
          <Textarea
            ref={textareaRef}
            unstyled
            size="sm"
            rows={1}
            className="flex w-full [&_textarea]:resize-none"
            autoFocus={props.autoFocus}
            aria-label={props.label}
            placeholder={props.label}
            value={text}
            readOnly={speech.freezesEditor || saving}
            onChange={(event) => change(event.target.value)}
            onKeyDown={onKeyDown}
          />
        </TextFieldDictationCover>
      </div>
      <div className="ms-auto flex min-h-[calc(1lh+6px)] max-w-full flex-wrap items-center justify-end gap-0.5 pointer-coarse:gap-0 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11">
        <TextFieldSpeechControls speech={speech} disabled={saving} />
        {props.onCancel ? (
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            aria-label={gt`Cancel`}
            disabled={saving}
            onClick={cancel}
          >
            <XIcon />
          </Button>
        ) : null}
        <Button
          type="submit"
          variant="ghost-muted"
          size="icon-xs"
          aria-label={props.actionLabel}
          disabled={
            saving || speech.preparing || (text.trim().length === 0 && !speech.blocksSubmission)
          }
        >
          {props.action}
        </Button>
      </div>
    </form>
  );
}

function TodoThreadLink(props: {
  /** On any machine. Its title is the list's, for one this client has not loaded. */
  thread: TodoThread;
  current: boolean;
  /** Unset when the task is not in Doing. */
  state: TodoActivity["state"] | undefined;
  /** The task is not its own any more: what it did for it is there. */
  worked: boolean;
  /** One of several models that are doing the task: named by its model, as they share their title. */
  several: boolean;
}) {
  const gt = useGT();
  const { state } = props;
  const { environmentId, threadId } = props.thread;
  const shell = environmentThreadShells.quietThreadShellAtom({ environmentId, threadId });
  const title = useAtomValue(shell, selectShellTitle) ?? props.thread.title;
  const openSideChat = useSideChatLinkClick({ environmentId, threadId });
  const instanceId = useAtomValue(shell, selectShellProvider);
  const model = useAtomValue(shell, selectShellModel);
  const provider = useAtomValue(providersIgnoringCheckedAtAtom(environmentId), (providers) =>
    providers.find((candidate) => candidate.instanceId === instanceId),
  );
  const className =
    "flex min-w-0 items-center gap-1 text-2xs text-muted-foreground pointer-coarse:-mb-2 pointer-coarse:min-h-9";
  const icon = <MessageSquareIcon aria-hidden className="size-3 shrink-0" />;
  const asking = "text-foreground";
  // In the sidebar's words.
  const notes = {
    approval: {
      label: gt({ context: "thread status: needs approval" })`Approval`,
      className: asking,
    },
    input: { label: gt({ context: "thread status: needs user input" })`Input`, className: asking },
    action: {
      label: gt({
        context: "thread status: the agent waits until the user does something outside the thread",
      })`Needs you`,
      className: asking,
    },
    failed: {
      label: gt({ context: "thread status" })`Failed`,
      className: "text-error-foreground",
    },
    limited: {
      label: gt({ context: "thread status: usage limited" })`Limited`,
      className: "text-warning-foreground",
    },
    idle: { label: gt`Idle`, className: undefined },
  };
  const note =
    state === undefined || state === "working" ? null : (
      <span className={cn("shrink-0", notes[state].className)}>· {notes[state].label}</span>
    );
  if (props.current) {
    return (
      <span className={className}>
        {icon}
        {props.worked ? gt`Worked on in this thread` : gt`In this thread`}
        {note}
      </span>
    );
  }
  const link = (
    <Link
      to="/$environmentId/$threadId"
      params={{ environmentId, threadId }}
      onClick={openSideChat}
      draggable={false}
      className={cn(className, "hover:text-foreground hover:underline")}
    />
  );
  const providerName = provider ? resolveProviderInstanceDisplayName(provider) : null;
  const known = provider?.models.find((candidate) => candidate.slug === model);
  const modelName = known ? getTriggerDisplayModelName(known, provider?.driver) : model;
  const agent = [providerName, modelName].filter(Boolean).join(" · ");
  const name = title || gt`Another thread`;
  const byModel = props.several && modelName !== null;
  const label = (
    <>
      {agent === "" ? null : <span className="block opacity-70">{agent}</span>}
      {name}
    </>
  );
  return (
    <SharedTooltipTrigger render={link} side="bottom" label={label}>
      {provider && providerName ? (
        <ProviderInstanceIcon
          driverKind={provider.driver}
          displayName={providerName}
          acpRegistryIconUrl={provider.iconUrl}
          className="z-auto"
          iconClassName="size-3"
        />
      ) : (
        icon
      )}
      {agent === "" ? null : <span className="sr-only">{agent}, </span>}
      {byModel ? <span className="sr-only">{name}</span> : null}
      <span
        aria-hidden={byModel}
        className="min-w-0 truncate"
        dir={title && !byModel && !props.worked ? textDirection(title) : undefined}
      >
        {byModel ? modelName : props.worked ? gt`Worked on in ${{ title: name }}` : name}
      </span>
      {note}
    </SharedTooltipTrigger>
  );
}

const STATUS_MARKS = {
  todo: { Icon: CircleIcon, className: "text-muted-foreground/70" },
  doing: { Icon: CircleDashedIcon, className: "text-info-foreground" },
  idle: { Icon: CircleDashedIcon, className: "text-muted-foreground/70" },
  done: { Icon: CircleCheckFilledIcon, className: "text-success-foreground" },
} as const;

/**
 * A task's state, drawn the way the sidebar draws a thread's. Click to complete or reopen. It is a
 * checkbox named by the task's text, so "checked" is what says the task is complete.
 */
function TodoStatusMark(props: {
  status: TodoStatus;
  /** Its threads have stopped, so nobody is at work with it. */
  idle: boolean;
  textId: string;
  disabled: boolean;
  onToggle: () => void;
}) {
  const { Icon, className } = STATUS_MARKS[props.idle ? "idle" : props.status];
  const open = props.status !== "done";
  return (
    <button
      type="button"
      role="checkbox"
      // Doing is neither open nor finished.
      aria-checked={props.status === "doing" ? "mixed" : !open}
      aria-labelledby={props.textId}
      disabled={props.disabled}
      onClick={props.onToggle}
      className={cn(
        "group/mark relative flex size-5 shrink-0 items-center justify-center rounded-full outline-none pointer-coarse:after:absolute pointer-coarse:after:-inset-3 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset not-disabled:cursor-pointer disabled:opacity-64",
        className,
      )}
    >
      <Icon
        aria-hidden
        className={cn("size-3.5", open && "group-hover/mark:group-enabled/mark:hidden")}
      />
      {open ? (
        <CircleCheckIcon
          aria-hidden
          className="hidden size-3.5 text-success-foreground group-hover/mark:group-enabled/mark:block"
        />
      ) : null}
    </button>
  );
}

/** A task's checkbox, or its menu for someone who can only read the list. */
const firstControl = (row: Element | null | undefined) =>
  row?.matches("[data-todo-status]") ? row.querySelector<HTMLElement>("button:enabled") : null;

/**
 * Where keyboard focus goes when a row leaves its list, so the page does not take it: the row
 * after it, the one before, or the toggle on screen (a short card has no heading).
 */
function focusAfterLeaving(row: HTMLElement | null): () => void {
  const target = firstControl(row?.nextElementSibling) ?? firstControl(row?.previousElementSibling);
  const toggle = row
    ?.closest("[data-project-todos]")
    ?.querySelector<HTMLElement>("button[aria-expanded]");
  return () => {
    const active = row?.ownerDocument.activeElement;
    if (active && active !== row?.ownerDocument.body && !row?.contains(active)) return;
    // The neighbour may have left with it.
    (target?.isConnected ? target : toggle)?.focus();
  };
}

/**
 * Moves keyboard focus to the first task "Show more" brings in, since the button itself may go. It
 * may come before one that was on screen already, past its page.
 */
function focusFirstAdded(button: HTMLElement) {
  const list = button.closest("ul");
  if (!list) return;
  const before = new Set(list.children);
  const observer = new MutationObserver(() => {
    const added = [...list.children].find((item) => !before.has(item));
    if (!added) return;
    observer.disconnect();
    const active = list.ownerDocument.activeElement;
    if (active !== button && active !== list.ownerDocument.body) return;
    firstControl(added)?.focus();
  });
  observer.observe(list, { childList: true });
  setTimeout(() => observer.disconnect(), 10_000);
}

function TodoRow(props: {
  todo: Todo;
  /** What its threads are at, while it is in Doing. */
  activity: TodoActivity | null;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  canEdit: boolean;
  /**
   * The task as it was when its edit began, while it is being edited. The list owns this, so the
   * edit outlives the row moving to another section.
   */
  editingFrom: Todo | undefined;
  /** The user has just opened this edit; one that came back with the card leaves focus alone. */
  focusEdit: boolean;
  onEditingChange: (editing: boolean) => void;
  /** On screen only for its edit: the task moved, left the page or is no longer sent. */
  held: boolean;
  commands: ReturnType<typeof useTodoCommands>;
  onAddToMessage: (todo: Todo) => void;
}) {
  const gt = useGT();
  const { todo, activity, commands, editingFrom } = props;
  const threads: ReadonlyArray<TodoThread & { state?: TodoActivity["state"] }> =
    activity?.threads ?? todo.threads;
  const textId = useId();
  const menuLabelId = useId();
  const rowRef = useRef<HTMLLIElement>(null);
  const refocusMenu = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const done = todo.status === "done";
  const doing = todo.status === "doing";
  const measure = (text: HTMLParagraphElement | null) => {
    if (!text) return;
    const update = () => setClipped(text.scrollHeight > text.clientHeight + 1);
    update();
    return observeResize(text, update);
  };
  // The row drags as a whole, so its words cannot be selected: this is how they are copied.
  const copy = () =>
    void writeTextToClipboard(todo.text, namedClipboardTarget("task text")).then(
      (copied) => {
        if (copied) toastManager.add({ type: "success", title: gt`Task text copied` });
      },
      (error: unknown) =>
        toastManager.add({
          type: "error",
          title: gt`Could not copy the task`,
          description: thrownErrorMessage(error) ?? String(error),
        }),
    );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an agent or another device moves the task too: the row leaves with the keyboard focus it has, which only its removal tells
  useLayoutEffect(() => {
    const row = rowRef.current;
    return () => {
      if (row?.contains(row.ownerDocument.activeElement)) queueMicrotask(focusAfterLeaving(row));
    };
  }, []);
  const stopEditing = () => {
    // A held row leaves this list when its edit ends, so focus goes to a neighbour, not its menu.
    const refocus = props.held ? focusAfterLeaving(rowRef.current) : null;
    // Only if focus is still here: a save that lands late must not take it from another edit.
    const { activeElement, body } = rowRef.current?.ownerDocument ?? document;
    const here = activeElement === body || rowRef.current?.contains(activeElement) === true;
    refocusMenu.current = !props.held && here;
    flushSync(() => props.onEditingChange(false));
    refocus?.();
  };
  /** A status change or a delete takes the row out of this list. */
  const leave = async (change: () => Promise<boolean>) => {
    const refocus = focusAfterLeaving(rowRef.current);
    if (await change()) refocus();
  };
  const remove = async () => {
    const title = todo.text.length > 80 ? `${sliceCodeUnits(todo.text, 80)}…` : todo.text;
    const message = `${gt`Delete "${{ title }}"?`}\n${gt`This cannot be undone.`}`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    await leave(() => commands.remove(todo));
  };
  if (editingFrom !== undefined) {
    return (
      // Indented so the words stay in the column they have in the row.
      <li ref={rowRef} className="py-1 ps-6 pe-2.5">
        <TodoField
          environmentId={props.environmentId}
          projectId={todo.projectId}
          ownerKey={JSON.stringify(["project-todo-edit", props.environmentId, todo.id])}
          initialText={editingFrom.text}
          autoFocus={props.focusEdit}
          label={gt`Edit task`}
          action={<CornerDownLeftIcon />}
          actionLabel={gt`Save task`}
          onSubmit={async (text) => {
            // Untouched words are not saved: the task may have been reworded since the edit began.
            if (text === editingFrom.text || text === todo.text) return true;
            // An open task that was completed while it was reworded opens again on the server:
            // nobody did the new words.
            const reopen = editingFrom.status === "done" ? {} : { reopen: true };
            const change = { text, replaces: editingFrom.text, ...reopen };
            if (!(await commands.update(todo.id, change))) return false;
            // Shorter words may no longer need "Show less".
            setExpanded(false);
            return true;
          }}
          onSaved={stopEditing}
          onCancel={stopEditing}
        />
      </li>
    );
  }
  return (
    <li
      ref={rowRef}
      data-todo-status={todo.status}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "copyMove";
        event.dataTransfer.setData(COMPOSER_TODO_DRAG_TYPE, encodeTodoDragPayload(todo));
        event.dataTransfer.setData("text/plain", todo.text);
        setDragging(true);
      }}
      onDragEnd={() => setDragging(false)}
      className={cn(
        "group/todo relative flex min-w-0 cursor-grab items-start gap-1.5 rounded-md py-1 ps-1.75 pe-1.5 hover:bg-foreground/4 active:cursor-grabbing pointer-coarse:py-3",
        dragging && "opacity-50",
      )}
    >
      {/* Says the row can be dragged, and where to; the whole row is the handle. */}
      <SharedTooltipTrigger
        render={
          <span
            aria-hidden
            className="absolute inset-y-0 -start-0.5 pt-2 text-muted-foreground/70 opacity-0 group-hover/todo:opacity-100 group-has-focus-visible/todo:opacity-100 pointer-coarse:hidden"
          />
        }
        label={gt`Drag into a message`}
      >
        <GripVerticalIcon className="size-3" />
      </SharedTooltipTrigger>
      <TodoStatusMark
        status={todo.status}
        idle={activity !== null && activity.state !== "working" && !todoAsksUser(activity.state)}
        textId={textId}
        disabled={!props.canEdit}
        onToggle={() => void leave(() => commands.move(todo, done ? "todo" : "done"))}
      />
      <div className="min-w-0 flex-1">
        <p
          // New words are measured again for "Show more".
          key={todo.text}
          id={textId}
          ref={measure}
          dir={textDirection(todo.text)}
          onDoubleClick={props.canEdit ? () => props.onEditingChange(true) : undefined}
          className={cn(
            "text-xs/5 whitespace-pre-line wrap-anywhere",
            !expanded && "line-clamp-3",
            done ? "text-muted-foreground" : "text-foreground/90",
          )}
        >
          {todo.text}
        </p>
        {clipped || expanded ? (
          <div className="text-2xs/4">
            <InlineButton
              tone="muted"
              touchTarget="padded"
              aria-expanded={expanded}
              aria-controls={textId}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? gt`Show less` : gt`Show more`}
            </InlineButton>
          </div>
        ) : null}
        {threads.length === 0 ? null : (
          <div className="flex flex-wrap gap-x-2.5">
            {threads.map(({ state, ...thread }) => (
              <TodoThreadLink
                key={thread.threadId}
                thread={thread}
                current={thread.threadId === props.threadId}
                state={state}
                worked={todo.status === "todo"}
                several={threads.length > 1}
              />
            ))}
          </div>
        )}
      </div>
      <div className="-ms-1 flex h-5 shrink-0 items-center opacity-0 group-hover/todo:opacity-100 group-has-focus-visible/todo:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
        <Menu>
          <MenuTrigger
            render={
              <Button
                ref={(button) => {
                  // Editing replaces the row, so the menu it was opened from takes the focus back.
                  if (!button || !refocusMenu.current) return;
                  refocusMenu.current = false;
                  button.focus();
                }}
                variant="ghost-muted"
                size="icon-micro"
                aria-labelledby={`${menuLabelId} ${textId}`}
              />
            }
          >
            <EllipsisIcon />
            <span id={menuLabelId} className="sr-only">{gt`Task actions`}</span>
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => props.onAddToMessage(todo)}>
              <MessageSquarePlusIcon />
              {gt`Add to message`}
            </MenuItem>
            <MenuItem onClick={copy}>
              <CopyIcon />
              {gt`Copy text`}
            </MenuItem>
            {props.canEdit ? (
              <>
                <MenuItem onClick={() => props.onEditingChange(true)}>
                  <PencilIcon />
                  {gt({ context: "verb, change a task's text" })`Edit`}
                </MenuItem>
                {doing ? (
                  <MenuItem onClick={() => void leave(() => commands.move(todo, "todo"))}>
                    <Undo2Icon />
                    {gt`Move to To do`}
                  </MenuItem>
                ) : null}
                <MenuItem variant="destructive" onClick={() => void remove()}>
                  <Trash2Icon />
                  {gt({ context: "verb, delete a task" })`Delete`}
                </MenuItem>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      </div>
    </li>
  );
}

/**
 * To do, Doing and Complete sit inside Tasks, so their headers are quieter than the card's block
 * titles and open from the left. An empty one has nothing to open: it dims and loses its chevron.
 */
function TodoSectionHeader(props: {
  id: string;
  label: string;
  /** What a closed section would hide, most urgent first: how many wait for the user, failed… */
  notes?: ReadonlyArray<string>;
  count: number;
  /** Nothing to open: no task, and no row kept on screen for its edit. */
  empty: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { empty } = props;
  const className = cn(
    // The label sits over the tasks' words, and the count under the Tasks count, which has a
    // chevron to its right.
    "flex h-6 w-full items-center gap-1.5 rounded-md ps-1.75 pe-7.5 pointer-coarse:h-9 text-left text-2xs text-muted-foreground",
    empty
      ? "opacity-50 select-none"
      : "cursor-pointer outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset",
  );
  const content = (
    <>
      <ChevronDownIcon
        aria-hidden
        className={cn(
          "mx-1 size-3 shrink-0 transition-transform",
          !props.expanded && "-rotate-90",
          empty && "invisible",
        )}
      />
      <span id={props.id} className="shrink-0">
        {props.label}
      </span>
      {/* One text, so that where it is too long the first note stays: the most urgent one. */}
      {props.notes && props.notes.length > 0 ? (
        <span className="-ms-0.5 truncate">· {props.notes.join(" · ")}</span>
      ) : null}
      <span className="ms-auto shrink-0 tabular-nums">{props.count}</span>
    </>
  );
  if (empty) return <div className={className}>{content}</div>;
  return (
    <button
      type="button"
      aria-expanded={props.expanded}
      className={className}
      onClick={props.onToggle}
    >
      {content}
    </button>
  );
}

/** The project's task list: the same in every thread of the project, and in no other project. */
export function ThreadDetailsTodos(props: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  threadId: ThreadId;
  composerTarget: ComposerThreadTarget;
  onComposerFocusRequest: () => void;
  /** The composer holds an answer to an agent's question, which carries no tasks. */
  answeringQuestion: boolean;
  /** A short card keeps one line, which opens the list. */
  compact: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const sectionId = useId();
  const { environmentId, projectId, compact } = props;
  const mayEdit = useAtomValue(serverEnvironment.addTodo.permissionAtom(environmentId));
  const commands = useTodoCommands(environmentId);
  const [open, setOpen] = useLocalStorage("t3code:project-todos-open", DEFAULT_OPEN, OpenSections);
  const toggle = (section: TodoStatus | "tasks") =>
    setOpen((current) => ({ ...current, [section]: !current[section] }));
  // A short card starts closed, unless the card shrank while the user was working in the list.
  const [compactOpen, setCompactOpen] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [wasCompact, setWasCompact] = useState(compact);
  if (compact !== wasCompact) {
    setWasCompact(compact);
    if (compact) setCompactOpen(focusWithin);
  }
  const shown = compact ? compactOpen : open.tasks;
  const editingAtom = todoEditingRowsAtom(`${environmentId}:${projectId}`);
  const editing = useAtomValue(editingAtom);
  const setEditingRows = useAtomSet(editingAtom);
  const [focusedEdit, setFocusedEdit] = useState<Todo["id"] | null>(null);
  const setEditing = (todo: Todo, on: boolean) => {
    // From the kept rows, not this render's: a save that lands late must not undo an edit
    // opened or closed since.
    setEditingRows((rows) => {
      const others = rows.filter((row) => row.id !== todo.id);
      return on ? [...others, todo] : others;
    });
    setFocusedEdit(on ? todo.id : null);
  };
  const limitsAtom = todoLimitsAtom(`${environmentId}:${projectId}`);
  const limits = useAtomValue(limitsAtom);
  const setLimits = useAtomSet(limitsAtom);
  const setLimit = (section: TodoStatus, limit: number) =>
    setLimits((current) => ({ ...current, [section]: limit }));
  const { data: live, error } = useEnvironmentQuery(
    serverEnvironment.todosLive({
      environmentId,
      // Only what is on screen is sent: the counts while the list is closed, and the completed
      // tasks while theirs is open. One more than is shown, so the next is known to be there while
      // a deleted one is edited.
      input: {
        projectId,
        ...(shown ? {} : { todoIds: [] }),
        completedLimit:
          shown && open.done ? Math.min(limits.done + 1, TODO_COMPLETED_LIMIT_MAX) : 0,
      },
    }),
  );
  // Asking for more completed tasks starts a new subscription; the list stays up until it answers.
  const [list, setList] = useState(live);
  if (live && live !== list) setList(live);
  /** The machine that has the list, which does not answer: nothing can be changed until it does. */
  const away = list?.awayOn;
  // Opened again, it has the rows it had before at once, until those of now arrive.
  const [lastRows, setLastRows] = useState<TodoRows>(NO_TODOS);
  if (list && list !== lastRows && !away && (list.todos.length > 0 || list.openCount === 0))
    setLastRows(list);
  const activities = useTodoActivities(lastRows.todos);
  const states = [...activities].map(([id, activity]) => ({ id, state: activity?.state }));
  const [failed, limited, idle] = (["failed", "limited", "idle"] as const).map(
    (wanted) => states.filter(({ state }) => state === wanted).length,
  ) as [number, number, number];
  const waiting = states.flatMap(({ id, state }) => (todoAsksUser(state) ? [id] : []));
  const doingNotes = [
    ...(waiting.length > 0
      ? [
          gt`${plural(
            { count: waiting.length },
            {
              one: part`${{ count: waiting.length }} waiting on you`,
              other: part`${{ count: waiting.length }} waiting on you`,
            },
          )}`,
        ]
      : []),
    ...(failed > 0
      ? [
          gt`${plural(
            { count: failed },
            { one: part`${{ count: failed }} failed`, other: part`${{ count: failed }} failed` },
          )}`,
        ]
      : []),
    ...(limited > 0
      ? [
          gt`${plural(
            { count: limited },
            {
              one: part`${{ count: limited }} limited`,
              other: part`${{ count: limited }} limited`,
            },
          )}`,
        ]
      : []),
    ...(idle > 0
      ? [
          gt`${plural(
            { count: idle },
            { one: part`${{ count: idle }} idle`, other: part`${{ count: idle }} idle` },
          )}`,
        ]
      : []),
  ];
  const { composerTarget } = props;
  if (!list && error !== null) {
    return (
      <ThreadDetailsSection
        headingId="thread-details-todos-heading"
        title={gt`Project tasks`}
        showHeading={!compact}
        data-project-todos
      >
        <p className="px-2.5 py-1.5 text-2xs text-destructive">
          {gt`Could not load project tasks: ${{ error }}`}
        </p>
      </ThreadDetailsSection>
    );
  }

  // Until the list arrives the block shows its heading and the add field, so nothing below jumps.
  const sections = todoSections(lastRows, limits, editing, waiting);
  const canEdit = mayEdit && away === undefined;
  const known = list !== null && away === undefined;
  const openCount = list?.openCount ?? 0;
  const total = sections.todo.count + sections.doing.count + sections.done.count;
  const addToMessage = (todo: Todo) => {
    const refusal = todoRefusal(todo, {
      projectId,
      answeringQuestion: props.answeringQuestion,
    });
    if (refusal) {
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: m(TODO_REFUSAL_MESSAGES[refusal]),
      });
      return;
    }
    useComposerDraftStore
      .getState()
      .addEnvironmentContexts(composerTarget, [todoContextRecord(todo)]);
    props.onComposerFocusRequest();
  };

  const toggleLabel = (isOpen: boolean) =>
    isOpen
      ? gt`Collapse project tasks, ${{ count: openCount }} open`
      : gt`Expand project tasks, ${{ count: openCount }} open`;
  const chevron = (isOpen: boolean) => (
    <ChevronDownIcon
      aria-hidden
      className={cn("size-3 shrink-0 transition-transform", !isOpen && "-rotate-90")}
    />
  );

  return (
    <ThreadDetailsSection
      headingId="thread-details-todos-heading"
      title={gt`Project tasks`}
      showHeading={!compact}
      data-project-todos
      data-thread-details-compact-rows={compact ? "" : undefined}
      onHeadingClick={() => toggle("tasks")}
      actions={
        compact ? undefined : (
          <Button
            variant="ghost-muted"
            size="micro"
            aria-expanded={open.tasks}
            aria-label={known ? toggleLabel(open.tasks) : gt`Project tasks`}
            onClick={() => toggle("tasks")}
          >
            <span className="text-2xs tabular-nums">{known ? openCount : null}</span>
            {chevron(open.tasks)}
          </Button>
        )
      }
    >
      {compact ? (
        <button
          key="compact"
          type="button"
          aria-expanded={compactOpen}
          aria-label={known ? toggleLabel(compactOpen) : gt`Project tasks`}
          className="flex h-6 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset pointer-coarse:h-9"
          onClick={() => setCompactOpen(!compactOpen)}
        >
          <span className="min-w-0 flex-1 truncate">{gt`Project tasks`}</span>
          <span className="text-2xs font-medium tabular-nums">{known ? openCount : null}</span>
          {chevron(compactOpen)}
        </button>
      ) : null}
      {/* The card leaves this list out of its height, so opening it never hides other rows. */}
      <div
        key="list"
        data-thread-details-task-list
        hidden={!shown}
        className="flex flex-col"
        onFocus={() => setFocusWithin(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocusWithin(false);
        }}
      >
        {away === undefined ? null : (
          <p className="px-2.5 pb-1 text-2xs text-muted-foreground">
            {gt`The list is on ${{ machine: away }}, which does not answer now.`}
          </p>
        )}
        {canEdit ? (
          <div className="px-2.5 pb-1">
            <TodoField
              environmentId={environmentId}
              projectId={projectId}
              ownerKey={JSON.stringify(["project-todo", environmentId, projectId])}
              label={gt`Add a project task`}
              action={<PlusIcon />}
              actionLabel={gt`Add project task`}
              onSubmit={(text) => commands.add(projectId, text)}
            />
          </div>
        ) : null}
        {/* A page of Complete that fails to load leaves the rows already here on screen. */}
        {error !== null ? (
          <p className="px-2.5 pb-1 text-2xs text-destructive">
            {gt`Could not load project tasks: ${{ error }}`}
          </p>
        ) : null}
        {total === 0 && editing.length === 0
          ? null
          : SECTIONS.map(({ status, label }) => {
              const { count, more, less } = sections[status];
              // A closed section, or list, only holds the rows being edited, so their text is kept.
              const rows =
                shown && open[status]
                  ? sections[status].rows
                  : sections[status].rows.filter((todo) =>
                      editing.some((row) => row.id === todo.id),
                    );
              return (
                <div key={status}>
                  <TodoSectionHeader
                    id={`${sectionId}-${status}`}
                    label={m(label)}
                    {...(status === "doing" ? { notes: doingNotes } : {})}
                    count={count}
                    empty={count === 0 && sections[status].rows.length === 0}
                    expanded={open[status]}
                    onToggle={() => {
                      toggle(status);
                      // A long section is short again when it opens, and less is sent for it.
                      if (open[status]) setLimit(status, TODO_FIRST_PAGE);
                    }}
                  />
                  {rows.length > 0 ? (
                    <ul
                      aria-labelledby={`${sectionId}-${status}`}
                      hidden={!open[status]}
                      className="flex flex-col"
                    >
                      {rows.map((todo) => {
                        const from = editing.find((row) => row.id === todo.id);
                        return (
                          <TodoRow
                            key={todo.id}
                            todo={todo}
                            activity={activities.get(todo.id) ?? null}
                            environmentId={environmentId}
                            threadId={props.threadId}
                            canEdit={canEdit}
                            editingFrom={from}
                            focusEdit={focusedEdit === todo.id}
                            onEditingChange={(on) => setEditing(todo, on)}
                            held={sections[status].held.has(todo.id)}
                            commands={commands}
                            onAddToMessage={addToMessage}
                          />
                        );
                      })}
                      {open[status] && (more > 0 || less) ? (
                        <li className="flex gap-3 py-1 ps-8.25 pe-2.5 text-2xs/4">
                          {less ? (
                            <InlineButton
                              key="less"
                              tone="muted"
                              touchTarget="padded"
                              onClick={(event) => {
                                const row = event.currentTarget.closest("li");
                                flushSync(() => setLimit(status, TODO_FIRST_PAGE));
                                row?.querySelector("button")?.focus();
                              }}
                            >
                              {gt`Show fewer`}
                            </InlineButton>
                          ) : null}
                          {more > 0 ? (
                            <InlineButton
                              key="more"
                              tone="muted"
                              touchTarget="padded"
                              onClick={(event) => {
                                focusFirstAdded(event.currentTarget);
                                setLimit(
                                  status,
                                  Math.min(limits[status] + TODO_PAGE, TODO_COMPLETED_LIMIT_MAX),
                                );
                              }}
                            >
                              {gt`Show ${{ count: more }} more`}
                            </InlineButton>
                          ) : null}
                        </li>
                      ) : null}
                    </ul>
                  ) : null}
                </div>
              );
            })}
      </div>
    </ThreadDetailsSection>
  );
}
