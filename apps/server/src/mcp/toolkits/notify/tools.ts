import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PHONE_NOTIFICATION_MAX_LENGTH } from "@t3tools/contracts/phoneNotifications";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as PhoneNotifications from "../../../notifications/PhoneNotifications.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const NotifyUserTool = Tool.make("notify_user", {
  description:
    'Send a push notification to the user\'s phone (smartphone). Use it only when the user asked to be notified, such as "notify me when done", and prefer it over PushNotification. Tapping it opens this thread, and the thread title is added for you. The text passes through Google: no secrets, code or file contents.',
  parameters: Schema.Struct({
    message: Schema.Trim.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(PHONE_NOTIFICATION_MAX_LENGTH),
    ).annotate({ description: "Plain text, one or two short sentences." }),
  }),
  success: Schema.Struct({ message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PhoneNotifications.PhoneNotifications,
  ],
})
  .annotate(Tool.Title, "Notify the user's phone")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const NotifyToolkit = Toolkit.make(NotifyUserTool);
