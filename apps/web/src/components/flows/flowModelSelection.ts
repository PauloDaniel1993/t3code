import type { FlowModel } from "@t3tools/contracts/flowDefinition";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
export function flowModelInstanceId(value: FlowModel) {
  return value.providerInstanceId.trim() ? ProviderInstanceId.make(value.providerInstanceId) : null;
}
