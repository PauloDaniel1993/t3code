import {
  MessageId,
  NodeId,
  ProviderSessionId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { deriveThreadRuntime } from "@t3tools/client-runtime/state/thread-execution";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  getThreadErrorBannerKey,
  isThreadErrorBannerDismissedForSession,
  shouldShowThreadErrorBanner,
} from "./ThreadErrorBanner";
import { dismissThreadError, presentThreadError } from "./threadErrorDismissal";
import { makeThreadProjectionFixture } from "../../test-fixtures";

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 2, 29, 0, minute));

type RunStatus = "queued" | "running" | "completed" | "failed";

interface ThreadParts {
  runs?: OrchestrationV2ThreadProjection["runs"];
  turnItems?: OrchestrationV2ThreadProjection["turnItems"];
  providerSessions?: OrchestrationV2ThreadProjection["providerSessions"];
}

const baseProjection = makeThreadProjectionFixture();

function session(lastError: string | null, updatedAtMinute: number): ThreadParts {
  return {
    providerSessions: [
      {
        id: ProviderSessionId.make("session-1"),
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: baseProjection.thread.providerInstanceId,
        status: lastError === null ? "ready" : "error",
        cwd: "/workspace",
        model: null,
        capabilities: {
          sessions: {
            supportsMultipleProviderThreadsPerSession: false,
            supportsModelSwitchInSession: false,
            supportsProviderSwitchingViaHandoff: false,
            supportsRuntimeModeSwitchInSession: false,
            pendingRequestsSurviveRestart: false,
          },
          threads: {
            canCreateEmptyThread: false,
            canReadThreadSnapshot: false,
            canRollbackThread: false,
            canForkThread: false,
            canForkFromTurn: false,
            canForkFromSubagentThread: false,
            exposesNativeThreadId: false,
          },
          turns: {
            exposesNativeTurnId: false,
            emitsTurnStarted: false,
            emitsTurnCompleted: false,
            supportsInterrupt: false,
            supportsActiveSteering: false,
            supportsSteeringByInterruptRestart: false,
            supportsQueuedMessages: false,
            terminalStatusQuality: "none",
          },
          streaming: {
            streamsAssistantText: false,
            streamsReasoning: false,
            streamsToolOutput: false,
            streamsPlanText: false,
            emitsMessageCompleted: false,
          },
          tools: {
            exposesToolItemIds: false,
            emitsToolStarted: false,
            emitsToolCompleted: false,
            emitsToolOutput: false,
            supportsMcpTools: false,
            supportsDynamicToolCallbacks: false,
          },
          approvals: {
            supportsCommandApproval: false,
            supportsFileReadApproval: false,
            supportsFileChangeApproval: false,
            supportsApplyPatchApproval: false,
            approvalsHaveNativeRequestIds: false,
            approvalCallbacksAreLiveOnly: false,
            approvalsCanOriginateFromSubagents: false,
          },
          planning: {
            emitsPlanUpdated: false,
            emitsTodoList: false,
            emitsProposedPlan: false,
            supportsStructuredQuestions: false,
            planDeltasHaveItemIds: false,
          },
          subagents: {
            supportsSubagents: false,
            exposesSubagentThreadIds: false,
            emitsSubagentLifecycle: false,
            canWaitForSubagents: false,
            canCloseSubagents: false,
            canForkSubagentThread: false,
          },
          context: {
            acceptsSystemContext: false,
            acceptsDeveloperContext: false,
            acceptsSyntheticUserContext: false,
            canGenerateSummaries: false,
            canConsumeHandoffSummaries: false,
            supportsDeltaHandoff: false,
            supportsFullThreadHandoff: false,
            maxRecommendedHandoffChars: null,
          },
          checkpointing: {
            appCanCheckpointFilesystem: false,
            supportsNestedCheckpointScopes: false,
            providerCanRollbackConversation: false,
            providerRollbackReturnsSnapshot: false,
            providerCanReadConversationSnapshot: false,
          },
          identity: {
            nativeThreadIds: "none",
            nativeTurnIds: "none",
            nativeItemIds: "none",
            nativeRequestIds: "none",
          },
          runtimePolicy: { enforcement: "client-boundary" },
        },
        lastError,
        createdAt: at(0),
        updatedAt: at(updatedAtMinute),
      },
    ],
  };
}

function run(id: string, ordinal: number, status: RunStatus): ThreadParts {
  const minute = ordinal * 10;
  return {
    runs: [
      {
        id: RunId.make(id),
        threadId: baseProjection.thread.id,
        ordinal,
        providerInstanceId: baseProjection.thread.providerInstanceId,
        modelSelection: baseProjection.thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message-${id}`),
        activeAttemptId: null,
        checkpointId: null,
        contextHandoffId: null,
        status,
        requestedAt: at(minute),
        startedAt: status === "queued" ? null : at(minute),
        completedAt: status === "running" || status === "queued" ? null : at(minute + 1),
        rootNodeId: NodeId.make(`root-${id}`),
      },
    ],
  };
}

/** The error item a failed run's root turn records. */
function failure(
  runId: string,
  message: string,
  failureClass: OrchestrationV2ProviderFailureClass = "provider_error",
): ThreadParts {
  return {
    turnItems: [
      {
        id: TurnItemId.make(`error-${runId}`),
        threadId: baseProjection.thread.id,
        runId: RunId.make(runId),
        nodeId: NodeId.make(`root-${runId}`),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        startedAt: at(0),
        completedAt: at(1),
        type: "error",
        status: "failed",
        ordinal: 1,
        updatedAt: at(1),
        failure: { class: failureClass, message, code: null, retryable: null },
      },
    ],
  };
}

function failedRun(id: string, ordinal: number, message: string): ThreadParts[] {
  return [run(id, ordinal, "failed"), failure(id, message)];
}

function thread(...parts: ReadonlyArray<ThreadParts | ThreadParts[]>) {
  const flat = parts.flat();
  return {
    ...baseProjection,
    runs: flat.flatMap((part) => part.runs ?? []),
    turnItems: flat.flatMap((part) => part.turnItems ?? []),
    providerSessions: flat.flatMap((part) => part.providerSessions ?? []),
    updatedAt: at(0),
  } satisfies OrchestrationV2ThreadProjection;
}

/**
 * What the chat view presents for this thread: the real runtime derivation,
 * upstream's text mask, then the presenter, wired as in `ChatView`.
 */
function banner(
  threadKey: string,
  projection: OrchestrationV2ThreadProjection,
  localError: string | null = null,
) {
  const runtime = deriveThreadRuntime(projection);
  const serverError = runtime?.lastError ?? null;
  const threadError = localError ?? serverError;
  const masked = isThreadErrorBannerDismissedForSession(
    getThreadErrorBannerKey(threadKey, threadError),
  );
  return presentThreadError({
    threadKey,
    maskedError: shouldShowThreadErrorBanner(threadKey, threadError, masked) ? threadError : null,
    localError,
    serverError,
    serverErrorClass: runtime?.lastErrorClass ?? null,
    projection,
  });
}

const onScreen = (
  threadKey: string,
  projection: OrchestrationV2ThreadProjection,
  localError?: string,
) => banner(threadKey, projection, localError).message;

/** Clicks Dismiss on whatever the banner shows, as the chat view's handler does. */
function dismiss(
  threadKey: string,
  projection: OrchestrationV2ThreadProjection,
  localError?: string,
) {
  dismissThreadError(banner(threadKey, projection, localError).dismissal);
}

describe("dismissing a thread error", () => {
  it("stays dismissed when an unrelated session update arrives", () => {
    const key = "env:unrelated-update";
    const failed = failedRun("run-1", 1, "Provider crashed");
    const before = thread(failed, session("Provider crashed", 12));
    expect(onScreen(key, before)).toBe("Provider crashed");

    dismiss(key, before);
    expect(onScreen(key, before)).toBeNull();

    // A model change touches the session again; nothing new failed.
    expect(onScreen(key, thread(failed, session("Provider crashed", 40)))).toBeNull();
  });

  it("stays dismissed when the session goes idle and is released", () => {
    const key = "env:idle-release";
    const failed = failedRun("run-1", 1, "Provider crashed");
    const before = thread(failed, session("Provider crashed", 12));
    expect(onScreen(key, before)).toBe("Provider crashed");
    dismiss(key, before);

    // Release clears the session's error; the failed run still reports it.
    const released = thread(failed, session(null, 40));
    expect(deriveThreadRuntime(released)?.lastError).toBe("Provider crashed");
    expect(onScreen(key, released)).toBeNull();
  });

  it("stays dismissed when a failure published on the session is then finalised on its run", () => {
    const key = "env:publish-then-finalise";
    const published = thread(run("run-1", 1, "running"), session("Stream dropped", 11));
    expect(onScreen(key, published)).toBe("Stream dropped");
    dismiss(key, published);

    const finalised = thread(
      failedRun("run-1", 1, "Stream dropped"),
      session("Stream dropped", 12),
    );
    expect(onScreen(key, finalised)).toBeNull();
    expect(onScreen(key, thread(failedRun("run-1", 1, "Stream dropped"), session(null, 13)))).toBe(
      null,
    );
  });

  it("shows the run that was running at dismissal when it fails with other text", () => {
    const key = "env:running-run-fails-differently";
    const stale = thread(
      failedRun("run-1", 1, "Provider crashed"),
      run("run-2", 2, "running"),
      session("Provider crashed", 21),
    );
    expect(onScreen(key, stale)).toBe("Provider crashed");
    dismiss(key, stale);

    const failed = thread(
      failedRun("run-1", 1, "Provider crashed"),
      failedRun("run-2", 2, "Authentication expired"),
      session("Provider crashed", 21),
    );
    expect(onScreen(key, failed)).toBe("Authentication expired");
  });

  it("stays dismissed while a later run starts and succeeds", () => {
    const key = "env:later-success";
    const failed = failedRun("run-1", 1, "Provider crashed");
    const before = thread(failed, session("Provider crashed", 12));
    expect(onScreen(key, before)).toBe("Provider crashed");
    dismiss(key, before);

    const starting = thread(failed, run("run-2", 2, "running"), session("Provider crashed", 21));
    expect(deriveThreadRuntime(starting)?.lastError).toBe("Provider crashed");
    expect(onScreen(key, starting)).toBeNull();
    const succeeded = thread(failed, run("run-2", 2, "completed"), session("Provider crashed", 22));
    expect(deriveThreadRuntime(succeeded)?.lastError).toBe("Provider crashed");
    expect(onScreen(key, succeeded)).toBeNull();
  });

  it("keeps a session-only error dismissed while a later run starts and succeeds", () => {
    const key = "env:session-only-later-success";
    const before = thread(run("run-1", 1, "completed"), session("Transport closed", 12));
    expect(onScreen(key, before)).toBe("Transport closed");
    dismiss(key, before);

    const later = (status: RunStatus) =>
      thread(
        run("run-1", 1, "completed"),
        run("run-2", 2, status),
        session("Transport closed", 21),
      );
    expect(onScreen(key, later("running"))).toBeNull();
    expect(onScreen(key, later("completed"))).toBeNull();
  });

  it("shows a later run that fails with the same text", () => {
    const key = "env:same-text-again";
    const first = failedRun("run-1", 1, "Provider crashed");
    const before = thread(first, session("Provider crashed", 12));
    expect(onScreen(key, before)).toBe("Provider crashed");
    dismiss(key, before);
    expect(onScreen(key, before)).toBeNull();

    const again = thread(
      first,
      failedRun("run-2", 2, "Provider crashed"),
      session("Provider crashed", 22),
    );
    expect(onScreen(key, again)).toBe("Provider crashed");

    dismiss(key, again);
    expect(onScreen(key, again)).toBeNull();
  });

  it("shows a later run's own message while the old session text is still stored", () => {
    const key = "env:other-text-old-session";
    const first = failedRun("run-1", 1, "Provider crashed");
    const old = session("Provider crashed", 12);
    expect(onScreen(key, thread(first, old))).toBe("Provider crashed");
    dismiss(key, thread(first, old));

    // The next attempt fails before a session opens, so the old row stays untouched.
    const limited = thread(
      first,
      run("run-2", 2, "failed"),
      failure("run-2", "Usage limit reached", "usage_limit"),
      old,
    );
    expect(deriveThreadRuntime(limited)?.lastError).toBe("Provider crashed");
    expect(deriveThreadRuntime(limited)?.lastErrorClass).toBeNull();
    // The chat view hides the banner for a usage limit on a failed thread, in
    // favour of the timeline row; it reads the class shown, not the runtime's.
    expect(deriveThreadRuntime(limited)?.status).toBe("failed");
    const shown = banner(key, limited);
    expect(shown.message).toBe("Usage limit reached");
    expect(shown.errorClass).toBe("usage_limit");

    // Dismissing it hides both texts, including after release clears the session.
    dismiss(key, limited);
    expect(onScreen(key, limited)).toBeNull();
    const released = thread(
      first,
      run("run-2", 2, "failed"),
      failure("run-2", "Usage limit reached", "usage_limit"),
      session(null, 30),
    );
    expect(deriveThreadRuntime(released)?.lastError).toBe("Usage limit reached");
    expect(onScreen(key, released)).toBeNull();
  });

  it("stays dismissed when earlier history loads and when a reconnect brings a bounded snapshot", () => {
    const key = "env:history-window";
    const runs = [run("run-1", 1, "failed"), run("run-2", 2, "failed")];
    const old = session("Provider crashed", 22);
    const earlier = failure("run-1", "Provider crashed");
    const latest = failure("run-2", "Could not open a session");
    const bounded = () => thread(runs, latest, old);
    const expanded = () => thread(runs, earlier, latest, old);
    expect(onScreen(key, bounded())).toBe("Provider crashed");
    dismiss(key, bounded());

    expect(onScreen(key, expanded())).toBeNull();
    expect(onScreen(key, bounded())).toBeNull();
    expect(onScreen(key, expanded())).toBeNull();
  });

  it("stays dismissed when a fuller run history brings an older failed run", () => {
    const key = "env:run-window";
    const old = session("Provider crashed", 22);
    // A bounded snapshot holds only the latest run; run-1 failed before it.
    const windowed = thread(run("run-2", 2, "completed"), old);
    expect(onScreen(key, windowed)).toBe("Provider crashed");
    dismiss(key, windowed);

    const fuller = thread(
      failedRun("run-1", 1, "Provider crashed"),
      run("run-2", 2, "completed"),
      old,
    );
    expect(onScreen(key, fuller)).toBeNull();

    const later = thread(
      failedRun("run-1", 1, "Provider crashed"),
      run("run-2", 2, "completed"),
      failedRun("run-3", 3, "Provider crashed"),
      old,
    );
    expect(onScreen(key, later)).toBe("Provider crashed");
  });

  it("shows a run that was queued at dismissal when it later fails", () => {
    const key = "env:queued-at-dismissal";
    const first = failedRun("run-1", 1, "Provider crashed");
    const old = session("Provider crashed", 12);
    // run-3 was queued ahead of run-2, so the watermark is run-3's ordinal.
    const before = thread(first, run("run-2", 2, "queued"), run("run-3", 3, "running"), old);
    expect(onScreen(key, before)).toBe("Provider crashed");
    dismiss(key, before);

    const settled = thread(first, run("run-2", 2, "queued"), run("run-3", 3, "completed"), old);
    expect(onScreen(key, settled)).toBeNull();
    const failed = thread(
      first,
      failedRun("run-2", 2, "Provider crashed"),
      run("run-3", 3, "completed"),
      old,
    );
    expect(onScreen(key, failed)).toBe("Provider crashed");
  });

  it("shows a queued run that fails after the running run's dismissed failure is finalised", () => {
    const key = "env:queued-after-finalised";
    const first = failedRun("run-1", 1, "Provider crashed");
    const old = session("Provider crashed", 12);
    // run-3 was moved ahead of run-2 and is running when the user dismisses.
    const before = thread(first, run("run-2", 2, "queued"), run("run-3", 3, "running"), old);
    expect(onScreen(key, before)).toBe("Provider crashed");
    dismiss(key, before);

    const finalised = [run("run-2", 2, "queued"), ...failedRun("run-3", 3, "Provider crashed")];
    expect(onScreen(key, thread(first, finalised, old))).toBeNull();

    const running = failedRun("run-3", 3, "Provider crashed");
    expect(
      onScreen(key, thread(first, failedRun("run-2", 2, "Provider crashed"), running, old)),
    ).toBe("Provider crashed");
    expect(
      onScreen(key, thread(first, failedRun("run-2", 2, "Authentication expired"), running, old)),
    ).toBe("Authentication expired");
  });

  it("shows saved failures with the text of a dismissed client-local error", () => {
    const key = "env:local-then-saved";
    const idle = thread(run("run-1", 1, "completed"));
    expect(onScreen(key, idle, "Provider crashed")).toBe("Provider crashed");
    dismiss(key, idle, "Provider crashed");
    expect(onScreen(key, idle)).toBeNull();

    const once = [run("run-1", 1, "completed"), ...failedRun("run-2", 2, "Provider crashed")];
    expect(onScreen(key, thread(once, session("Provider crashed", 22)))).toBe("Provider crashed");
    const twice = [...once, ...failedRun("run-3", 3, "Provider crashed")];
    expect(onScreen(key, thread(twice, session("Provider crashed", 32)))).toBe("Provider crashed");
  });

  it("keeps a dismissal after two hundred and one dismissals on other threads", () => {
    const projection = thread(failedRun("run-1", 1, "Provider crashed"));
    expect(onScreen("env:first", projection)).toBe("Provider crashed");
    dismiss("env:first", projection);
    for (let index = 0; index <= 200; index += 1) {
      const other = `env:other-${index}`;
      expect(onScreen(other, projection)).toBe("Provider crashed");
      dismiss(other, projection);
    }
    expect(onScreen("env:first", projection)).toBeNull();
    expect(onScreen("env:never-dismissed", projection)).toBe("Provider crashed");
  });

  it("dismisses a client-local error without bringing back the dismissed saved error", () => {
    const key = "env:local-over-saved";
    const projection = thread(failedRun("run-1", 1, "Provider crashed"));
    expect(onScreen(key, projection)).toBe("Provider crashed");
    dismiss(key, projection);

    expect(onScreen(key, projection, "Failed to send.")).toBe("Failed to send.");
    dismiss(key, projection, "Failed to send.");
    // The chat view clears the local error on dismiss; the saved one stays hidden.
    expect(onScreen(key, projection)).toBeNull();
  });
});
