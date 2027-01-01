import { useMessages } from "gt-react";
import type { PendingSubagentRequest } from "@t3tools/client-runtime/state/models";
import type { SidebarTaskState } from "@t3tools/client-runtime/state/sidebar-task-subthreads";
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
