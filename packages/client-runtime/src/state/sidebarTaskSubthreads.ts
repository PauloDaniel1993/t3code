import {
  isProviderNativeSubagentThread,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg, mSource } from "gt-i18n";

import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  threadRuntimeIsActive,
} from "./models.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import type { createThreadFamilyAtoms } from "./threadFamilies.ts";
import { THREAD_STATUS_TEXT } from "./threadActivityAnnouncement.ts";
import { subagentRequest } from "./threadShell.ts";
import { scopedThreadKey } from "../environment/scoped.ts";

type Thread = EnvironmentThreadShell;
export type SidebarTaskState =
  | "queued"
  | "running"
  | "finished"
  | "failed"
  | "cancelled"
  | "unavailable";

/** Fork lineage and provider-owned child transcripts are not delegated task threads. */
export function isSidebarTaskThread(thread: Pick<Thread, "lineage" | "source">): boolean {
  return (
    thread.lineage.parentThreadId !== null &&
    thread.lineage.relationshipToParent !== "fork" &&
    !isProviderNativeSubagentThread({
      lineage: thread.lineage,
      creationSource: thread.source.creationSource,
    })
  );
}

/** The new thread starts from the task's latest response, so that run must have finished. */
export function canContinueTaskAsThread(
  thread: Pick<Thread, "lineage" | "source" | "latestRun">,
): boolean {
  return isSidebarTaskThread(thread) && thread.latestRun?.status === "completed";
}

/** What the task itself waits on the user for. Its parent's row shows the same request. */
export function sidebarTaskRequest(thread: Pick<Thread, "source">): PendingSubagentRequest | null {
  return subagentRequest(thread.source);
}

/** The words for a task's request, as its parent thread's status says them. */
export function sidebarTaskRequestWord(
  request: PendingSubagentRequest,
  resolve: M = mSource,
): string {
  return resolve(request === "approval" ? THREAD_STATUS_TEXT.approval : THREAD_STATUS_TEXT.input);
}

/**
 * Join within one environment, then filter: a task follows its thread's project.
 * Reuse unchanged child arrays on shell updates.
 */
export function createSidebarTaskGrouper() {
  let previous = new Map<string, ReadonlyArray<Thread>>();
  let previousNative = new Map<string, ReadonlyArray<Thread>>();
  let previousTopLevel: ReadonlyArray<Thread> = [];
  return (input: {
    threads: ReadonlyArray<Thread>;
    scopedProjectKeys: ReadonlySet<string> | null;
    supportsTasks: (thread: Thread) => boolean;
    enabled?: boolean;
  }) => {
    const topLevel: Thread[] = [];
    const grouped = new Map<string, Thread[]>();
    const nativeParentKeys = new Set<string>();
    const nativeGrouped = new Map<string, Thread[]>();
    let parents: Map<Thread["environmentId"], Map<Thread["id"], Thread>> | undefined;
    const findParent = (environmentId: Thread["environmentId"], parentId: Thread["id"]) => {
      if (parents === undefined) {
        parents = new Map();
        for (const candidate of input.threads) {
          if (candidate.archivedAt !== null || candidate.deletedAt !== null) continue;
          let environment = parents.get(candidate.environmentId);
          if (environment === undefined)
            parents.set(candidate.environmentId, (environment = new Map()));
          environment.set(candidate.id, candidate);
        }
      }
      return parents.get(environmentId)?.get(parentId);
    };
    // Flatten to the nearest displayed ancestor, as V2 can delegate below a task or a side chat.
    const displayedAncestor = (thread: Thread, start: Thread | undefined) => {
      let parent = start;
      const seen = new Set([
        scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ]);
      while (parent !== undefined && input.supportsTasks(parent)) {
        const key = scopedThreadKey({ environmentId: parent.environmentId, threadId: parent.id });
        if (seen.has(key)) return undefined;
        seen.add(key);
        const ancestorId = parent.lineage.parentThreadId;
        if (
          ancestorId !== null &&
          (isSidebarTaskThread(parent) || parent.lineage.sideChat === true)
        ) {
          parent = findParent(parent.environmentId, ancestorId);
          continue;
        }
        const delegatedFrom = parent.delegatedFrom;
        if (ancestorId !== null || delegatedFrom == null) break;
        const source = findParent(delegatedFrom.environmentId, delegatedFrom.threadId);
        if (source === undefined || !input.supportsTasks(source)) break;
        parent = source;
      }
      return parent;
    };
    const inProjectFilter = (thread: Thread) =>
      input.scopedProjectKeys === null ||
      input.scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`);
    const addTask = (parent: Thread, thread: Thread) => {
      const key = scopedThreadKey({ environmentId: parent.environmentId, threadId: parent.id });
      const group = grouped.get(key);
      if (group === undefined) grouped.set(key, [thread]);
      else group.push(thread);
    };
    for (const thread of input.threads) {
      if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
      // A task a linked environment runs for a thread here joins that thread's group,
      // which the parent's project filter scopes.
      const delegatedFrom = thread.delegatedFrom;
      if (delegatedFrom != null && thread.lineage.parentThreadId === null) {
        const parent =
          input.enabled === false
            ? undefined
            : displayedAncestor(
                thread,
                findParent(delegatedFrom.environmentId, delegatedFrom.threadId),
              );
        if (parent !== undefined && input.supportsTasks(parent)) {
          if (inProjectFilter(parent)) addTask(parent, thread);
          continue;
        }
      }
      if (thread.lineage.sideChat === true) continue;
      const parentId = thread.lineage.parentThreadId;
      if (
        input.enabled !== false &&
        parentId !== null &&
        isSidebarTaskThread(thread) &&
        input.supportsTasks(thread)
      ) {
        const parent = displayedAncestor(thread, findParent(thread.environmentId, parentId));
        // Older servers may retain children after parent removal. Only their
        // surviving work belongs at top level, within the project filter.
        if (parent === undefined) {
          if (
            inProjectFilter(thread) &&
            (sidebarTaskIsLive(thread) || thread.latestRun?.status === "queued")
          )
            topLevel.push(thread);
        } else if (inProjectFilter(parent)) addTask(parent, thread);
        continue;
      }
      if (!inProjectFilter(thread)) continue;
      if (thread.lineage.relationshipToParent !== "subagent" && parentId === null) {
        topLevel.push(thread);
        continue;
      }
      // Match upstream's list when the local grouping preference is off.
      if (input.enabled === false && isSidebarTaskThread(thread)) continue;
      if (
        isProviderNativeSubagentThread({
          lineage: thread.lineage,
          creationSource: thread.source.creationSource,
        })
      ) {
        if (parentId !== null) {
          const key = scopedThreadKey({ environmentId: thread.environmentId, threadId: parentId });
          nativeParentKeys.add(key);
          const group = nativeGrouped.get(key);
          if (group === undefined) nativeGrouped.set(key, [thread]);
          else group.push(thread);
        }
        continue;
      }
      topLevel.push(thread);
    }
    const tasksByParent = new Map<string, ReadonlyArray<Thread>>();
    for (const [key, tasks] of grouped) {
      tasks.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      const old = previous.get(key);
      for (let index = 0; index < tasks.length; index++) {
        const retained = old?.[index];
        if (retained !== undefined && sidebarTaskDisplayEqual(retained, tasks[index]!))
          tasks[index] = retained;
      }
      tasksByParent.set(key, old !== undefined && arrayElementsEqual(old, tasks) ? old : tasks);
    }
    previous = tasksByParent;
    const nativeThreadsByParent = new Map<string, ReadonlyArray<Thread>>();
    for (const [key, rows] of nativeGrouped) {
      const old = previousNative.get(key);
      nativeThreadsByParent.set(
        key,
        old !== undefined &&
          old.length === rows.length &&
          old.every((row, index) => sidebarTaskDisplayEqual(row, rows[index]!))
          ? old
          : rows,
      );
    }
    previousNative = nativeThreadsByParent;
    if (!arrayElementsEqual(previousTopLevel, topLevel)) previousTopLevel = topLevel;
    return { topLevel: previousTopLevel, tasksByParent, nativeParentKeys, nativeThreadsByParent };
  };
}

/**
 * The key of the top-level row that shows `threadKey`: the group's parent for a grouped task or
 * agent, else the thread itself. Collapsed shelves keep the open thread's row visible by this key.
 */
export function sidebarRowKeyForThread(
  threadKey: string,
  groups: ReadonlyArray<ReadonlyMap<string, ReadonlyArray<Thread>>>,
): string {
  for (const group of groups) {
    for (const [parentKey, children] of group) {
      if (
        children.some(
          (thread) =>
            scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }) ===
            threadKey,
        )
      )
        return parentKey;
    }
  }
  return threadKey;
}

/** Retain shells while everything the compact row draws is unchanged. Peek reads the live shell. */
function sidebarTaskDisplayEqual(left: Thread, right: Thread) {
  return (
    left.environmentId === right.environmentId &&
    left.id === right.id &&
    left.title === right.title &&
    left.createdAt === right.createdAt &&
    left.runtime?.activeRunId === right.runtime?.activeRunId &&
    left.runtime?.status === right.runtime?.status &&
    left.runtime?.providerInstanceId === right.runtime?.providerInstanceId &&
    left.modelSelection.instanceId === right.modelSelection.instanceId &&
    arrayElementsEqual(left.providerInstanceHistory, right.providerInstanceHistory) &&
    left.latestRun?.status === right.latestRun?.status &&
    left.latestRun?.runId === right.latestRun?.runId &&
    left.latestRun?.requestedAt === right.latestRun?.requestedAt &&
    left.latestRun?.startedAt === right.latestRun?.startedAt &&
    left.latestRun?.completedAt === right.latestRun?.completedAt &&
    sidebarTaskRequest(left) === sidebarTaskRequest(right)
  );
}

function currentSidebarTaskRecord(thread: Thread, task?: OrchestrationV2Subagent) {
  return task !== undefined &&
    !sidebarTaskIsLive(thread) &&
    thread.latestRun?.completedAt != null &&
    Date.parse(thread.latestRun.completedAt) >= DateTime.toEpochMillis(task.updatedAt)
    ? undefined
    : task;
}

function sidebarTaskIsLive(thread: Thread): boolean {
  const status = thread.runtime?.status ?? thread.latestRun?.status;
  return (
    thread.runtime?.activeRunId != null ||
    status === "preparing" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

export function resolveSidebarTaskState(
  thread: Thread,
  task?: OrchestrationV2Subagent,
): SidebarTaskState {
  if (sidebarTaskIsLive(thread)) return "running";
  const status = currentSidebarTaskRecord(thread, task)?.status ?? thread.latestRun?.status;
  switch (status) {
    case "queued":
    case "pending":
      return "queued";
    case "preparing":
    case "starting":
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return "finished";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
    case "rolled_back":
      return "cancelled";
    default:
      return "unavailable";
  }
}

export function sidebarTaskStatusWord(state: SidebarTaskState, resolve: M = mSource): string {
  return state === "queued" || state === "running"
    ? resolve(msg("Running"))
    : state === "finished"
      ? resolve(msg("Done"))
      : state === "failed"
        ? resolve(msg("Failed"))
        : state === "cancelled"
          ? resolve(msg("Cancelled"))
          : resolve(msg("Task status unavailable"));
}

export function formatSidebarTaskElapsed(
  thread: Thread,
  task: OrchestrationV2Subagent | undefined,
  nowMs: number,
): string {
  task = currentSidebarTaskRecord(thread, task);
  const revived = sidebarTaskIsLive(thread);
  const state = resolveSidebarTaskState(thread, task);
  const start = revived
    ? (thread.latestRun?.startedAt ?? thread.latestRun?.requestedAt)
    : task?.startedAt == null
      ? (thread.latestRun?.startedAt ?? thread.latestRun?.requestedAt ?? thread.createdAt)
      : DateTime.formatIso(task.startedAt);
  const end =
    state === "running" || state === "queued"
      ? nowMs
      : task?.completedAt == null
        ? Date.parse(thread.latestRun?.completedAt ?? "")
        : DateTime.toEpochMillis(task.completedAt);
  const startMs = Date.parse(start ?? "");
  if (!Number.isFinite(startMs) || !Number.isFinite(end) || state === "unavailable") return "";
  return formatSidebarTaskDuration(end - startMs);
}

export function formatSidebarTaskDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs)) return "";
  const seconds = Math.floor(Math.max(0, durationMs) / 1000);
  return seconds < 60
    ? `${seconds}s`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)}m`
      : seconds < 86400
        ? `${Math.floor(seconds / 3600)}h`
        : `${Math.floor(seconds / 86400)}d`;
}

export function formatSidebarTaskStatus(
  thread: Thread,
  task: OrchestrationV2Subagent | undefined,
  nowMs: number,
  resolve: M = mSource,
): string {
  const state = resolveSidebarTaskState(thread, task);
  const elapsed = formatSidebarTaskElapsed(thread, task, nowMs);
  const request = sidebarTaskRequest(thread);
  const label =
    request !== null
      ? sidebarTaskRequestWord(request, resolve)
      : state === "queued"
        ? resolve(msg("Queued"))
        : state === "running"
          ? resolve(msg("Working"))
          : sidebarTaskStatusWord(state, resolve);
  // A request can outlive its run, and then the run's ending is not the news.
  if (elapsed === "" || (request !== null && state !== "queued" && state !== "running"))
    return label;
  if (state === "finished") return resolve(msg`Done in ${{ elapsed }}`);
  if (state === "failed") return resolve(msg`Failed after ${{ elapsed }}`);
  if (state === "cancelled") return resolve(msg`Cancelled after ${{ elapsed }}`);
  return resolve(msg`${{ label }} · ${{ elapsed }}`);
}

export function sidebarTaskCountLabel(tasks: number, agents: number): string {
  return [
    tasks > 0 ? `${tasks} ${tasks === 1 ? "task" : "tasks"}` : "",
    agents > 0 ? `${agents} ${agents === 1 ? "agent" : "agents"}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Old records without a delivery watermark cannot establish an unread delivery. */
export function sidebarHasUnreadTaskResults(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  visitedAt: string | undefined,
): boolean {
  const visited = Date.parse(visitedAt ?? "");
  return subagents.some((task) => {
    const delivered = Date.parse(
      task.origin === "app_owned" ? (task.completionDelivery?.deliveredAt ?? "") : "",
    );
    return Number.isFinite(delivered) && (!Number.isFinite(visited) || delivered > visited);
  });
}

const timestamp = (value: string | null | undefined) => {
  const at = Date.parse(value ?? "");
  return Number.isFinite(at) ? at : -Infinity;
};

/**
 * When the user last saw a thread's task results: the server's visit mark, or this client's own
 * when it is newer. History imported before shells existed starts seen. -Infinity when never.
 */
export function sidebarTaskSeenAt(
  parent: Pick<Thread, "lastVisitedAt" | "source">,
  localVisitedAt?: string,
): number {
  return Math.max(
    timestamp(localVisitedAt),
    timestamp(parent.lastVisitedAt),
    timestamp(
      parent.source.historyOrigin === "v1_import" ? parent.source.legacyImportedAt : undefined,
    ),
  );
}

export interface SidebarTaskOutcomes {
  readonly finished: number;
  readonly failed: number;
}

const NO_TASK_OUTCOMES: SidebarTaskOutcomes = { finished: 0, failed: 0 };
const NO_OUTCOMES_BY_THREAD: ReadonlyMap<string, SidebarTaskOutcomes> = new Map();

/**
 * The tasks that finished or failed since their thread was last opened, which its row and its
 * group's heading count. A task that still asks shows its request instead.
 */
export function sidebarTaskOutcomes(
  tasks: ReadonlyArray<Thread>,
  seenAt: number,
): SidebarTaskOutcomes {
  let finished = 0;
  let failed = 0;
  for (const task of tasks) {
    if (timestamp(task.latestRun?.completedAt) <= seenAt || sidebarTaskRequest(task) !== null) {
      continue;
    }
    const state = resolveSidebarTaskState(task);
    if (state === "finished") finished += 1;
    else if (state === "failed") failed += 1;
  }
  return finished === 0 && failed === 0 ? NO_TASK_OUTCOMES : { finished, failed };
}

/** Each thread's task outcomes, from every loaded shell. Joined on first use: most lists have no group. */
export function sidebarTaskOutcomesByParent(
  threads: ReadonlyArray<Thread>,
): (parent: Thread) => SidebarTaskOutcomes {
  let byParent: Map<string, Thread[]> | undefined;
  return (parent) => {
    if (byParent === undefined) {
      byParent = new Map();
      for (const thread of threads) {
        const parentId = thread.lineage.parentThreadId;
        if (
          parentId === null ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          !isSidebarTaskThread(thread)
        ) {
          continue;
        }
        const key = `${thread.environmentId}:${parentId}`;
        const tasks = byParent.get(key);
        if (tasks === undefined) byParent.set(key, [thread]);
        else tasks.push(thread);
      }
    }
    const tasks = byParent.get(`${parent.environmentId}:${parent.id}`);
    return tasks === undefined
      ? NO_TASK_OUTCOMES
      : sidebarTaskOutcomes(tasks, sidebarTaskSeenAt(parent));
  };
}

/** Whether tasks of the thread may have ended since it was last opened. Its run follows theirs. */
function mayHaveUnseenTaskOutcomes(thread: Thread): boolean {
  return (
    (thread.runningSubagentCount ?? 0) > 0 ||
    threadRuntimeIsActive(thread.runtime) ||
    Math.max(
      timestamp(thread.latestRun?.completedAt),
      timestamp(thread.source.latestTaskDeliveredAt),
    ) > sidebarTaskSeenAt(thread)
  );
}

/**
 * Loads the ended tasks that group headings count while mounted. The shell leaves ended tasks
 * out, and a collapsed group or a phone list has no row that loads them.
 */
export function createGroupedTaskFamiliesAtom(input: {
  readonly navigationThreadShellsAtom: Atom.Atom<ReadonlyArray<Thread>>;
  readonly threadFamilies: Pick<ReturnType<typeof createThreadFamilyAtoms>, "mountAtom">;
}) {
  const rootKeysAtom = Atom.make((get) => {
    const keys = new Set<string>();
    for (const thread of get(input.navigationThreadShellsAtom)) {
      if (
        thread.group != null &&
        thread.settledOverride !== "settled" &&
        mayHaveUnseenTaskOutcomes(thread)
      ) {
        keys.add(
          threadKey({
            environmentId: thread.environmentId,
            threadId: thread.lineage.rootThreadId,
          }),
        );
      }
    }
    return [...keys];
  }).pipe(Atom.withEquality(arrayElementsEqual<string>));
  return Atom.make((get) => {
    for (const key of get(rootKeysAtom)) {
      const { environmentId, threadId } = parseThreadKey(key);
      get(input.threadFamilies.mountAtom(environmentId, threadId, "group-heading"));
    }
    return null;
  }).pipe(Atom.withLabel("environment-grouped-task-families"));
}

/**
 * Task outcomes of the listed threads that are in a group, by thread key, for its heading. Lists
 * that arrange threads leave the tasks out, so they read this beside their rows.
 */
export function createGroupedTaskOutcomesAtom(input: {
  readonly navigationThreadShellsAtom: Atom.Atom<ReadonlyArray<Thread>>;
  readonly quietThreadShellsAtom: Atom.Atom<ReadonlyArray<Thread>>;
  readonly groupedTaskFamiliesAtom: Atom.Atom<null>;
}) {
  return Atom.make((get): ReadonlyMap<string, SidebarTaskOutcomes> => {
    get(input.groupedTaskFamiliesAtom);
    const grouped = get(input.navigationThreadShellsAtom).filter((thread) => thread.group != null);
    if (grouped.length === 0) return NO_OUTCOMES_BY_THREAD;
    const outcomesOf = sidebarTaskOutcomesByParent(get(input.quietThreadShellsAtom));
    const next = new Map<string, SidebarTaskOutcomes>();
    for (const thread of grouped) {
      const outcomes = outcomesOf(thread);
      if (outcomes === NO_TASK_OUTCOMES) continue;
      next.set(
        scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id }),
        outcomes,
      );
    }
    return next.size === 0 ? NO_OUTCOMES_BY_THREAD : next;
  }).pipe(
    Atom.withEquality(
      (
        left: ReadonlyMap<string, SidebarTaskOutcomes>,
        right: ReadonlyMap<string, SidebarTaskOutcomes>,
      ) =>
        left.size === right.size &&
        [...right].every(([key, outcomes]) => {
          const held = left.get(key);
          return held?.finished === outcomes.finished && held.failed === outcomes.failed;
        }),
    ),
    Atom.withLabel("environment-grouped-task-outcomes"),
  );
}

/** Acknowledgement/disposal cannot undo a delivery that actually happened. */
export function sidebarTaskWasReturned(task: OrchestrationV2Subagent | undefined): boolean {
  return (
    task?.completionDelivery?.state === "delivered" ||
    task?.completionDelivery?.deliveredAt !== undefined
  );
}
