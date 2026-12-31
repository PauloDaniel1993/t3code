import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { FlowRunSnapshot } from "@t3tools/contracts/flowRun";
import { useGT } from "gt-react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { flowEnvironment } from "../../state/flows";
import { useEnvironmentQuery } from "../../state/query";

export function FlowRunStatusChip({
  threadRef,
  projectId,
}: {
  threadRef: ScopedThreadRef;
  projectId: FlowRunSnapshot["summary"]["projectId"];
}) {
  const gt = useGT();
  const lookup = useEnvironmentQuery(
    flowEnvironment.runForThread({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const runs = useEnvironmentQuery(
    lookup.data?.role === "flow_run_thread"
      ? flowEnvironment.runs({ environmentId: threadRef.environmentId, input: { projectId } })
      : null,
  );
  const recent = runs.data?.runs.find((run) => run.id === lookup.data?.flowRunId);
  const older = useEnvironmentQuery(
    lookup.data?.role === "flow_run_thread" && runs.data && !recent
      ? flowEnvironment.run({
          environmentId: threadRef.environmentId,
          input: { flowRunId: lookup.data.flowRunId },
        })
      : null,
  );
  const summary = recent ?? older.data?.summary;
  return summary ? (
    <Text
      className="rounded bg-secondary px-2 text-xs text-foreground"
      accessibilityLabel={gt`Flow run ${{ status: summary.status.replaceAll("_", " ") }}`}
    >
      {summary.status === "waiting_approval"
        ? gt`Needs approval`
        : summary.status.replaceAll("_", " ")}
    </Text>
  ) : null;
}
