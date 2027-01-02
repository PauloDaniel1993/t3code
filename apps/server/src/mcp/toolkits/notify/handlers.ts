import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as PhoneNotifications from "../../../notifications/PhoneNotifications.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { NotifyToolkit } from "./tools.ts";

const handlers = {
  notify_user: McpToolAccess.actsAsCaller(
    Effect.fnUntraced(function* (input) {
      const phones = yield* PhoneNotifications.PhoneNotifications;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const { thread: caller } = yield* McpInvocationContext.McpInvocationContext;
      const thread =
        caller === undefined
          ? null
          : yield* threads.getThreadShell(caller.threadId).pipe(Effect.orElseSucceed(() => null));
      if (thread === null) {
        return yield* new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: "The calling thread could not be read, so nothing was sent.",
        });
      }
      const result = yield* phones
        .notify({ threadId: thread.id, threadTitle: thread.title, message: input.message })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return {
        message:
          result === "already-sent"
            ? "This thread already sent that text in the last ten minutes, so it was not sent again."
            : `Google accepted it for ${result.acceptedFor} ${result.acceptedFor === 1 ? "phone" : "phones"}. Whether a phone showed it is not known.`,
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof NotifyToolkit.tools>;

export const layer = McpToolAccess.toLayer(NotifyToolkit, handlers);
