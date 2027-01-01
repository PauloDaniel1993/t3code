import { useGT, useMessages } from "gt-react";
import type { PendingSubagentRequest } from "@t3tools/client-runtime/state/models";
import type {
  SidebarTaskOutcomes,
  SidebarTaskState,
} from "@t3tools/client-runtime/state/sidebar-task-subthreads";
import {
  sidebarTaskRequestWord,
  sidebarTaskStatusWord,
} from "@t3tools/client-runtime/state/sidebar-task-subthreads";
import { CheckIcon, ChevronDownIcon, LoaderIcon, CircleHelpIcon, XIcon } from "lucide-react";
import { CircleHelpFilledIcon, ShieldAlertFilledIcon } from "./Icons";

// The icon and color of a thread row's Approval and Input statuses, which the parent row shows.
const REQUEST_MARKS = {
  approval: { Icon: ShieldAlertFilledIcon, className: "text-warning-foreground" },
  user_input: { Icon: CircleHelpFilledIcon, className: "text-indigo-600 dark:text-indigo-300" },
} as const;

/** How many tasks finished and failed since their thread was last opened. Nothing when none did. */
export function SidebarTaskOutcomeCounts({ finished, failed }: SidebarTaskOutcomes) {
  const gt = useGT();
  return (
    <>
      {failed > 0 ? (
        <span className="flex shrink-0 items-center gap-0.5 text-xs font-normal text-destructive-foreground tabular-nums">
          <XIcon aria-hidden className="size-3" />
          <span aria-hidden>{failed}</span>
          <span className="sr-only">{gt`Tasks failed: ${{ count: failed }}`}</span>
        </span>
      ) : null}
      {finished > 0 ? (
        <span className="flex shrink-0 items-center gap-0.5 text-xs font-normal text-success-foreground tabular-nums">
          <CheckIcon aria-hidden className="size-3" />
          <span aria-hidden>{finished}</span>
          <span className="sr-only">{gt`Tasks finished: ${{ count: finished }}`}</span>
        </span>
      ) : null}
    </>
  );
}

export function SidebarTaskMark({
  state,
  request = null,
  animate = true,
}: {
  state: SidebarTaskState;
  /** What the task waits on the user for. It shows in place of the run state, as on a thread row. */
  request?: PendingSubagentRequest | null;
  animate?: boolean;
}) {
  const resolveMessage = useMessages();
  if (request !== null) {
    const { Icon, className } = REQUEST_MARKS[request];
    return (
      <span
        role="img"
        aria-label={sidebarTaskRequestWord(request, resolveMessage)}
        className={className}
      >
        <Icon aria-hidden className="size-3.5" />
      </span>
    );
  }
  const running = state === "queued" || state === "running";
  const Icon = running
    ? LoaderIcon
    : state === "finished"
      ? CheckIcon
      : state === "failed"
        ? XIcon
        : state === "cancelled"
          ? ChevronDownIcon
          : CircleHelpIcon;
  return (
    <span
      role="img"
      aria-label={sidebarTaskStatusWord(state, resolveMessage)}
      className={
        running
          ? "text-info-foreground"
          : state === "finished"
            ? "text-success-foreground"
            : state === "failed"
              ? "text-destructive-foreground"
              : "text-muted-foreground"
      }
    >
      <Icon
        aria-hidden
        className={
          running && animate ? "size-3.5 animate-spin motion-reduce:animate-none" : "size-3.5"
        }
      />
    </span>
  );
}
