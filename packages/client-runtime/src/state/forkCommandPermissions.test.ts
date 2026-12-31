import {
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { it } from "@effect/vitest";

import * as Story from "../../testkit/story/Story.ts";

const { Commands } = Story;

it.effect("uses the destination grant for Flow definition and run commands", () => {
  const target = Commands.host("flow-target");
  const other = Commands.host("flow-other");
  const definitionMethods = [
    WS_METHODS.flowImportImage,
    WS_METHODS.flowSave,
    WS_METHODS.flowRename,
    WS_METHODS.flowDelete,
  ];
  const runMethods = [
    WS_METHODS.flowStart,
    WS_METHODS.flowStop,
    WS_METHODS.flowResume,
    WS_METHODS.flowRetryStep,
    WS_METHODS.flowAnswerApproval,
  ];
  return Story.make({ name: "flow-command-permissions", hosts: [target, other] })(
    Commands.connect(target),
    Commands.connect(other),
    Commands.grant(target, [AuthOrchestrationOperateScope]),
    Commands.grant(other, []),
    ...definitionMethods.map((method) =>
      Commands.expectDenied(target, method, { requiredPermission: AuthFilesystemWriteScope }),
    ),
    ...runMethods.flatMap((method) => [
      Commands.expectAllowed(target, method, { memoized: true }),
      Commands.expectDenied(other, method),
    ]),
    Commands.grant(target, [AuthFilesystemWriteScope]),
    ...definitionMethods.flatMap((method) => [
      Commands.expectAllowed(target, method),
      Commands.expectDenied(other, method),
    ]),
  );
});

it.effect("requires both grants for workspace actions and thread worktrees", () => {
  const target = Commands.host("workspace-target");
  const methods = [
    WS_METHODS.vcsRunWorkspaceAction,
    WS_METHODS.vcsCreateThreadWorktrees,
    WS_METHODS.vcsRemoveThreadWorktrees,
    WS_METHODS.vcsSwitchWorktreeSetBranch,
  ];
  return Story.make({ name: "workspace-command-permissions", hosts: [target] })(
    Commands.connect(target),
    Commands.grant(target, [AuthOrchestrationOperateScope]),
    ...methods.map((method) =>
      Commands.expectDenied(target, method, { requiredPermission: AuthSourceControlWriteScope }),
    ),
    Commands.grant(target, [AuthSourceControlWriteScope]),
    ...methods.map((method) =>
      Commands.expectDenied(target, method, { requiredPermission: AuthOrchestrationOperateScope }),
    ),
    Commands.grant(target, [AuthSourceControlWriteScope, AuthOrchestrationOperateScope]),
    ...methods.map((method) => Commands.expectAllowed(target, method)),
  );
});
