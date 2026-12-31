import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { T, Var } from "gt-react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { flowEnvironment } from "../../state/flows";
import { useEnvironmentQuery } from "../../state/query";

export function ScheduledFlowLabel({
  environmentId,
  task,
}: {
  environmentId: EnvironmentId;
  task: ScheduledTask;
}) {
  const definitions = useEnvironmentQuery(
    task.flow
      ? flowEnvironment.list({ environmentId, input: { projectId: task.projectId } })
      : null,
  );
  const flow = definitions.data?.flows.find((entry) => entry.flowId === task.flow?.flowId);
  return (
    <Text className="text-sm text-foreground-muted">
      <T>
        Runs flow: <Var>{flow?.definition?.title ?? task.prompt.replace(/^Run flow: /, "")}</Var>
      </T>
    </Text>
  );
}
