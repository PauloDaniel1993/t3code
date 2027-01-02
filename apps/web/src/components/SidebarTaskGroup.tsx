import { durationClock, toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  formatSidebarTaskElapsed,
  formatSidebarTaskDuration,
  resolveSidebarTaskState,
  sidebarTaskOutcomes,
  sidebarTaskRequest,
  sidebarTaskSeenAt,
  sidebarTaskWasReturned,
  sidebarTaskCountLabel,
} from "@t3tools/client-runtime/state/sidebar-task-subthreads";
import * as DateTime from "effect/DateTime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { T, useGT, Var } from "gt-react";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import {
  deriveNativeAgentRollup,
  NATIVE_AGENT_SETTLED_WINDOW,
} from "@t3tools/client-runtime/state/native-agent-rollup";
import {
  useKnownSidebarTaskPresentation,
  useSidebarTaskProjection,
  useRememberSidebarTaskPresentation,
} from "./sidebarTaskPresentation";
import { contextMenuSourceOf } from "../contextMenuSource";
import { useUiStateStore } from "../uiStateStore";
import { useThreadFamily } from "../state/threads";
import { cn } from "../lib/utils";
import { useSidebarTaskClock } from "./sidebarTaskClock";
import { useSidebarTaskVisibility } from "./sidebarTaskVisibility";
import { SidebarTaskMark, SidebarTaskOutcomeCounts } from "./SidebarTaskMark";
import { SidebarProviderStack, type SidebarProviderEntry } from "./sidebar/SidebarProviderStack";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { closeSidebarTaskPeek, leaveSidebarTaskPeek, openSidebarTaskPeek } from "./SidebarTaskPeek";

export const EMPTY_SIDEBAR_TASKS: ReadonlyArray<EnvironmentThreadShell> = Object.freeze([]);
type GroupProps = {
  parent: EnvironmentThreadShell;
  tasks: ReadonlyArray<EnvironmentThreadShell>;
  nativeThreads?: ReadonlyArray<EnvironmentThreadShell>;
  /** Scoped key of the open thread; marks the matching task row as current. */
  openThreadKey?: string | null;
  /** Under a collapsed thread group the list starts closed, until the user opens it. */
  startsClosed?: boolean;
};

function taskTimestamp(value: string | null | undefined): number {
  const timestamp = Date.parse(value ?? "");
  return Number.isFinite(timestamp) ? timestamp : -Infinity;
}

function taskThreadKey(thread: EnvironmentThreadShell): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

function useTaskGroup({
  parent,
  tasks,
  nativeThreads = EMPTY_SIDEBAR_TASKS,
  openThreadKey = null,
  startsClosed = false,
}: GroupProps) {
  const parentRef = scopeThreadRef(parent.environmentId, parent.id);
  const presentation = useKnownSidebarTaskPresentation(parentRef);
  const { subagents } = presentation;
  const rollup = deriveNativeAgentRollup(presentation);
  const key = scopedThreadKey(parentRef);
  const override = useUiStateStore((state) => state.sidebarTaskGroupsExpandedById[key]);
  const setExpanded = useUiStateStore((state) => state.setSidebarTaskGroupExpanded);
  const visitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[key]);
  // Revisit the remembered roster only when it changes, never on visit/clock renders.
  const knownDeliveredAt = subagents.reduce(
    (latest, task) =>
      task.origin === "app_owned"
        ? Math.max(latest, taskTimestamp(task.completionDelivery?.deliveredAt))
        : latest,
    -Infinity,
  );
  const delivered = Math.max(knownDeliveredAt, taskTimestamp(parent.source.latestTaskDeliveredAt));
  const seen = sidebarTaskSeenAt(parent, visitedAt);
  const unread = Number.isFinite(delivered) && delivered > seen;
  const outcomes = sidebarTaskOutcomes(tasks, seen);
  const hasOpenTask =
    openThreadKey !== null && tasks.some((t) => taskThreadKey(t) === openThreadKey);
  const defaultOpen =
    unread ||
    hasOpenTask ||
    tasks.some((thread) => {
      const state = resolveSidebarTaskState(thread);
      return state === "queued" || state === "running";
    }) ||
    rollup.groups.some((group) => group.summary.runningCount > 0) ||
    nativeThreads.some((thread) => resolveSidebarTaskState(thread) === "running");
  // Add shells not yet learned by the bounded detail roster, including while collapsed.
  const knownNativeChildren = new Set(
    subagents
      .filter((agent) => agent.origin === "provider_native")
      .map((agent) => agent.childThreadId),
  );
  const unknown = nativeThreads.filter((thread) => !knownNativeChildren.has(thread.id));
  const liveNativeCount = unknown.filter((thread) => {
    const state = resolveSidebarTaskState(thread);
    return state === "queued" || state === "running";
  }).length;
  const agentCount =
    rollup.agentCount +
    liveNativeCount +
    Math.min(
      Math.max(
        0,
        NATIVE_AGENT_SETTLED_WINDOW -
          (rollup.agentCount -
            rollup.groups.reduce((count, group) => count + group.summary.runningCount, 0)),
      ),
      unknown.length - liveNativeCount,
    );
  return {
    parentRef,
    key,
    subagents,
    rollup,
    agentCount,
    unread,
    outcomes,
    expanded: override ?? (defaultOpen && !startsClosed),
    setExpanded,
  };
}

export const SidebarTaskDisclosure = memo(
  function SidebarTaskDisclosure(props: GroupProps) {
    const gt = useGT();
    const { agentCount, expanded, key, outcomes, setExpanded, unread } = useTaskGroup(props);
    const label = sidebarTaskCountLabel(props.tasks.length, agentCount);
    if (label === "") return null;
    const counted = outcomes.finished > 0 || outcomes.failed > 0;
    return (
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={[
          `${expanded ? "Hide" : "Show"} ${label}`,
          ...(outcomes.failed > 0 ? [gt`Tasks failed: ${{ count: outcomes.failed }}`] : []),
          ...(outcomes.finished > 0 ? [gt`Tasks finished: ${{ count: outcomes.finished }}`] : []),
          ...(unread && !counted ? ["New task results"] : []),
        ].join(", ")}
        onClick={(event) => {
          event.stopPropagation();
          event.preventDefault();
          setExpanded(key, !expanded);
          if (expanded) closeSidebarTaskPeek();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
        className="relative z-20 inline-flex shrink-0 items-center gap-1 rounded-sm text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronDownIcon aria-hidden className={cn("size-3", !expanded && "-rotate-90")} />
        {label}
        <SidebarTaskOutcomeCounts {...outcomes} />
        {/* A result the counts leave out, like a cancelled task's. */}
        {unread && !counted ? (
          <span
            role="img"
            aria-label={gt`New task results`}
            className="size-1.5 rounded-full bg-info-foreground"
          />
        ) : null}
      </button>
    );
  },
  (before, after) =>
    before.parent === after.parent &&
    before.tasks === after.tasks &&
    before.nativeThreads === after.nativeThreads &&
    before.openThreadKey === after.openThreadKey &&
    before.startsClosed === after.startsClosed,
);

export type TaskGroupProps = GroupProps & {
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  onOpenThread: (ref: ScopedThreadRef) => void;
  onContextMenu: (
    ref: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onCommitRename: (ref: ScopedThreadRef, title: string, originalTitle: string) => void;
  onCancelRename: () => void;
  onRenameTitleChange: (title: string) => void;
  renamingThreadKey: string | null;
  renamingTitle: string;
  onNewTask: (ref: ScopedThreadRef) => void;
};

export const SidebarTaskGroup = memo(
  function SidebarTaskGroup(props: TaskGroupProps) {
    const gt = useGT();
    const { parentRef, subagents, rollup, expanded, agentCount } = useTaskGroup(props);
    // Tasks that wait on the user list first. A collapsed list keeps them and the open task.
    const asking = props.tasks.filter((thread) => sidebarTaskRequest(thread) !== null);
    const rows = [
      ...asking,
      ...props.tasks.filter(
        (thread) =>
          sidebarTaskRequest(thread) === null &&
          (expanded || taskThreadKey(thread) === props.openThreadKey),
      ),
    ];
    const shown = expanded ? props.tasks.length > 0 || agentCount > 0 : rows.length > 0;
    const { visible, leased, rowRef } = useSidebarTaskVisibility(shown, scopedThreadKey(parentRef));
    useThreadFamily(
      leased ? parentRef.environmentId : null,
      leased ? props.parent.lineage.rootThreadId : null,
    );
    const projection = useSidebarTaskProjection(leased ? parentRef : null);
    useRememberSidebarTaskPresentation(parentRef, projection);
    const [turnOverrides, setTurnOverrides] = useState<Record<string, boolean>>({});
    const [openedAt] = useState(() => Date.now());
    const tasksByThreadId = new Map(
      subagents
        .filter((agent) => agent.origin === "app_owned" && agent.childThreadId !== null)
        .map((agent) => [agent.childThreadId, agent]),
    );
    const taskForThread = (thread: EnvironmentThreadShell) =>
      thread.environmentId === parentRef.environmentId ? tasksByThreadId.get(thread.id) : undefined;
    const ticking =
      visible &&
      ((expanded && rollup.groups.some((group) => group.label.startsWith("Earlier turn"))) ||
        rows.some((thread) => {
          const state = resolveSidebarTaskState(thread, taskForThread(thread));
          return state === "queued" || state === "running";
        }));
    const clock = useSidebarTaskClock(ticking);
    const now = ticking ? clock : openedAt;
    const parentNow = toServerClock(parentRef.environmentId, now);
    // Keep the component mounted when collapsed so turn overrides survive.
    if (!shown) return null;
    return (
      <div
        ref={rowRef}
        className="group/sidebar-task-group relative ml-3 pl-3"
        onPointerDown={(event) => event.stopPropagation()}
        onDragOver={(event) => event.stopPropagation()}
        onDrop={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 left-0 w-px bg-sidebar-border"
        />
        <ul
          aria-label={gt`Tasks for ${{ title: props.parent.title }}`}
          className="max-h-48 overflow-y-auto overscroll-contain py-1"
        >
          {rows.map((thread, index) => {
            const key = taskThreadKey(thread);
            const task = taskForThread(thread);
            const startedAtMs = task?.startedAt
              ? DateTime.toEpochMillis(task.startedAt)
              : Date.parse(
                  thread.latestRun?.startedAt ?? thread.latestRun?.requestedAt ?? thread.createdAt,
                );
            const taskNow = ticking
              ? durationClock(thread.environmentId, startedAtMs).getSnapshot()
              : toServerClock(thread.environmentId, now);
            return (
              <SidebarTaskRow
                key={key}
                thread={thread}
                task={task}
                animate={visible}
                // More stuck rows than this would leave the list no room to scroll.
                stuck={index < Math.min(asking.length, 2) ? index : null}
                isActive={props.openThreadKey === key}
                elapsed={formatSidebarTaskElapsed(thread, task, taskNow)}
                providerEntryByInstanceId={props.providerEntryByInstanceId}
                onOpenThread={props.onOpenThread}
                onContextMenu={props.onContextMenu}
                onCommitRename={props.onCommitRename}
                onCancelRename={props.onCancelRename}
                onRenameTitleChange={props.onRenameTitleChange}
                isRenaming={props.renamingThreadKey === key}
                renamingTitle={props.renamingThreadKey === key ? props.renamingTitle : ""}
              />
            );
          })}
          {(expanded ? rollup.groups : []).map((group) => {
            const runId = group.key;
            const turnAgents = group.agents;
            const open = turnOverrides[runId] ?? group.expandedByDefault;
            return (
              <li key={runId} className="list-none">
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setTurnOverrides((current) => ({ ...current, [runId]: !open }))}
                  className="flex w-full items-center gap-1 rounded-sm px-2 py-1 text-left text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <ChevronDownIcon aria-hidden className={cn("size-3", !open && "-rotate-90")} />
                  {group.label.replace(
                    "Earlier turn",
                    `${formatSidebarTaskDuration(parentNow - DateTime.toEpochMillis(group.agents[0]!.startedAt ?? group.agents[0]!.updatedAt))} ago`,
                  )}
                  <span className="ml-auto text-3xs">{group.summary.label}</span>
                </button>
                {open ? (
                  <ul aria-label={gt`Provider-owned agents`}>
                    {turnAgents.map((agent) => (
                      <li key={agent.id} className="list-none">
                        <button
                          type="button"
                          onClick={() =>
                            props.onOpenThread(
                              scopeThreadRef(props.parent.environmentId, props.parent.id),
                            )
                          }
                          onPointerEnter={(event) => {
                            if (event.pointerType !== "touch")
                              openSidebarTaskPeek({
                                anchor: event.currentTarget,
                                thread: props.parent,
                                task: undefined,
                                nativeAgent: agent,
                              });
                          }}
                          onPointerLeave={leaveSidebarTaskPeek}
                          onFocus={(event) =>
                            openSidebarTaskPeek({
                              anchor: event.currentTarget,
                              thread: props.parent,
                              task: undefined,
                              nativeAgent: agent,
                            })
                          }
                          onBlur={leaveSidebarTaskPeek}
                          className="flex h-9 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-muted-foreground outline-none hover:bg-sidebar-row-hover focus-visible:bg-sidebar-row-hover"
                        >
                          <SidebarTaskMark
                            animate={visible}
                            state={
                              agent.status === "completed"
                                ? "finished"
                                : agent.status === "failed"
                                  ? "failed"
                                  : agent.status === "cancelled" || agent.status === "interrupted"
                                    ? "cancelled"
                                    : agent.status === "idle"
                                      ? "unavailable"
                                      : "running"
                            }
                          />
                          <span className="truncate">{agent.title ?? gt`Agent`}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            );
          })}
          {expanded && rollup.hiddenSettledCount > 0 ? (
            <li className="px-2 py-1 text-xs text-muted-foreground">
              <T>
                <Var>{rollup.hiddenSettledCount}</Var> older inactive agents remain in the
                transcript
              </T>
            </li>
          ) : null}
        </ul>
        {expanded ? (
          <button
            type="button"
            onClick={() =>
              props.onNewTask(scopeThreadRef(props.parent.environmentId, props.parent.id))
            }
            className="mb-1 flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-muted-foreground opacity-0 outline-none hover:bg-sidebar-row-hover focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover/sidebar-task-group:opacity-100"
          >
            <PlusIcon aria-hidden className="size-3" />
            <T>New task</T>
          </button>
        ) : null}
      </div>
    );
  },
  (before, after) =>
    Object.keys(before).every(
      (key) => before[key as keyof TaskGroupProps] === after[key as keyof TaskGroupProps],
    ),
);

const SidebarTaskRow = memo(function SidebarTaskRow(props: {
  thread: EnvironmentThreadShell;
  task: OrchestrationV2Subagent | undefined;
  elapsed: string;
  providerEntryByInstanceId: TaskGroupProps["providerEntryByInstanceId"];
  animate: boolean;
  /** Its place among the rows that stay in view while the list scrolls, or null. */
  stuck: number | null;
  isActive: boolean;
  onOpenThread: TaskGroupProps["onOpenThread"];
  onContextMenu: TaskGroupProps["onContextMenu"];
  onCommitRename: TaskGroupProps["onCommitRename"];
  onCancelRename: TaskGroupProps["onCancelRename"];
  onRenameTitleChange: TaskGroupProps["onRenameTitleChange"];
  isRenaming: boolean;
  renamingTitle: string;
}) {
  const { thread, task } = props;
  const gt = useGT();
  const committed = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Starting a rename closes the externally stored hover peek.
  useEffect(() => {
    if (props.isRenaming) {
      committed.current = false;
      closeSidebarTaskPeek();
    }
  }, [props.isRenaming]);
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const state = resolveSidebarTaskState(thread, task);
  const returned = sidebarTaskWasReturned(task);
  const commit = () => {
    if (committed.current) return;
    committed.current = true;
    props.onCommitRename(ref, props.renamingTitle, thread.title);
  };
  if (props.isRenaming)
    return (
      <li className="list-none px-2 py-1">
        <input
          autoFocus
          aria-label={gt`Task title`}
          value={props.renamingTitle}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => props.onRenameTitleChange(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") {
              event.preventDefault();
              commit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              committed.current = true;
              props.onCancelRename();
            }
          }}
          className="w-full rounded-sm border border-input bg-card px-1 py-1 text-sm outline-none focus:border-foreground"
        />
      </li>
    );
  return (
    <li
      className={cn(
        "list-none",
        props.stuck === null
          ? "[content-visibility:auto] [contain-intrinsic-size:auto_36px]"
          : cn("sticky z-10 bg-sidebar", props.stuck === 0 ? "top-0" : "top-9"),
      )}
    >
      <button
        type="button"
        aria-current={props.isActive ? "page" : undefined}
        onClick={() => {
          closeSidebarTaskPeek();
          props.onOpenThread(ref);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          closeSidebarTaskPeek();
          props.onContextMenu(
            ref,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch")
            openSidebarTaskPeek({ anchor: event.currentTarget, thread, task });
        }}
        onPointerLeave={leaveSidebarTaskPeek}
        onFocus={(event) => openSidebarTaskPeek({ anchor: event.currentTarget, thread, task })}
        onBlur={leaveSidebarTaskPeek}
        className={cn(
          "flex h-9 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive
            ? "bg-sidebar-row-active text-sidebar-foreground"
            : "hover:bg-sidebar-row-hover focus-visible:bg-sidebar-row-hover",
        )}
      >
        <SidebarTaskMark
          state={state}
          request={sidebarTaskRequest(thread)}
          animate={props.animate}
        />
        <span className="min-w-0 flex-1 truncate">{thread.title}</span>
        {returned ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  role="img"
                  aria-label={gt`Returned results to the parent thread`}
                  className="shrink-0 text-xs text-info-foreground"
                />
              }
            >
              ↩
            </TooltipTrigger>
            <TooltipPopup>
              <T>Returned results to the parent thread and woke the parent</T>
            </TooltipPopup>
          </Tooltip>
        ) : null}
        <SidebarProviderStack
          thread={thread}
          providerEntryByInstanceId={props.providerEntryByInstanceId}
        />
        <span className="shrink-0 text-3xs text-muted-foreground tabular-nums">
          {props.elapsed}
        </span>
      </button>
    </li>
  );
});
