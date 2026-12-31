import type { FlowInput } from "@t3tools/contracts/flowDefinition";
import { msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";

export function flowInputTypeHint(field: FlowInput, resolve: MessageResolver) {
  return field.required
    ? resolve(msg`${{ type: field.type }} · required`)
    : resolve(msg`${{ type: field.type }} · optional`);
}
