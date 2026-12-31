import { msg, useMessages } from "gt-react";
import type { FlowStep } from "@t3tools/contracts/flowDefinition";
import type { FlowRunSummary, FlowStepRunStatus } from "@t3tools/contracts/flowRun";
import { Bot, Terminal, CheckCheck, Repeat2, Layers } from "lucide-react";
import { cn } from "../../lib/utils";

type Status = FlowStepRunStatus | FlowRunSummary["status"];
const labels: Record<Status, string> = {
  pending: msg("Queued"),
  starting: msg("Starting"),
  running: msg("Running"),
  waiting_report: msg("Waiting for report"),
  waiting_approval: msg("Waiting for approval"),
  succeeded: msg("Succeeded"),
  failed: msg("Failed"),
  interrupted: msg("Interrupted"),
  skipped: msg("Skipped"),
  cancelled: msg("Cancelled"),
};
function flowStatusTone(status: Status) {
  if (status === "succeeded") return "text-success-foreground";
  if (status === "failed" || status === "interrupted") return "text-destructive";
  if (status === "waiting_approval") return "text-warning-foreground";
  if (status === "running" || status === "starting" || status === "waiting_report")
    return "text-primary";
  return "text-muted-foreground";
}
export function FlowStepStatus({ status }: { status: Status }) {
  const resolve = useMessages();
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap text-2xs",
        flowStatusTone(status),
      )}
    >
      <span className="size-1.5 shrink-0 rounded-full bg-current" />
      {resolve(labels[status])}
    </span>
  );
}
const icons = { agent: Bot, command: Terminal, approval: CheckCheck, loop: Repeat2, map: Layers };
export function FlowKindIcon({ kind }: { kind: FlowStep["kind"] }) {
  const Icon = icons[kind];
  return <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

export function flowStatusBar(status: Status) {
  if (status === "succeeded") return "bg-success";
  if (status === "failed" || status === "interrupted") return "bg-destructive";
  if (status === "waiting_approval") return "bg-warning";
  if (status === "running" || status === "starting" || status === "waiting_report")
    return "bg-primary";
  return "bg-muted-foreground/50";
}
