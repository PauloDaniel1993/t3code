import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AcpErrors from "effect-acp/errors";

import { applyKimiAcpModelSelection } from "../../provider/acp/KimiAcpSupport.ts";
import { extractKimiPermissionQuestion } from "../../provider/acp/KimiProtocol.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  AcpProviderCapabilities,
  makeAcpAdapter,
  type AcpAdapterFlavor,
} from "@t3tools/provider-acp/server/adapter";
import { WORKSPACE_FOLDER_ACCESS } from "@t3tools/provider-core/server/workspaceFolderAccess";

const KIMI = ProviderDriverKind.make("kimi");
const loggedFailure = Schema.Struct({
  kimiFailure: Schema.Struct({
    message: Schema.String,
    code: Schema.optionalKey(Schema.String),
    retryable: Schema.optionalKey(Schema.Boolean),
  }),
});
const isLoggedFailure = Schema.is(loggedFailure);
const isRequestError = Schema.is(AcpErrors.AcpRequestError);

export interface KimiAdapterOptions extends Omit<Parameters<typeof makeAcpAdapter>[0], "flavor"> {
  readonly makeRuntime: AcpAdapterFlavor["makeRuntime"];
  readonly onSessionConfigurationUpdate?: AcpAdapterFlavor["onSessionConfigurationUpdate"];
  readonly onSessionEvent?: AcpAdapterFlavor["onSessionEvent"];
}

function kimiPromptFailure(cause: unknown) {
  if (isRequestError(cause) && isLoggedFailure(cause.data)) {
    return makeProviderFailure({ ...cause.data.kimiFailure, class: "provider_error" });
  }
  return makeProviderFailure({ cause, class: "provider_error" });
}

function makeKimiAcpAdapterFlavor(options: KimiAdapterOptions): AcpAdapterFlavor {
  let interactionMode = "default";
  return {
    driver: KIMI,
    workspaceDirectoriesOnNewSessionOnly: true,
    runtimeHarness: "Kimi Code",
    capabilities: {
      ...AcpProviderCapabilities,
      runtimePolicy: {
        ...AcpProviderCapabilities.runtimePolicy,
        workspaceFolderAccess: WORKSPACE_FOLDER_ACCESS.kimi,
      },
    },
    makeRuntime: (input) =>
      options.makeRuntime(input).pipe(
        Effect.map((runtime) => ({
          ...runtime,
          prompt: Effect.fn("KimiAdapter.prompt")(function* (payload, promptOptions) {
            if (interactionMode === "plan") {
              const mode = yield* runtime.getModeState;
              if (mode?.currentModeId !== "plan" && mode?.currentModeId !== "architect") {
                const message =
                  "Kimi cannot run a plan turn because this session does not report an active read-only plan mode. Start a new Kimi thread and try again.";
                return yield* new AcpErrors.AcpRequestError({
                  code: -32602,
                  errorMessage: message,
                  data: {
                    kimiFailure: { message, code: "plan_mode_unavailable", retryable: false },
                  },
                });
              }
            }
            return yield* runtime.prompt(payload, promptOptions);
          }),
        })),
      ),
    applyModelSelection: Effect.fn("KimiAdapter.applyModelSelection")(function* ({
      runtime,
      startResult,
      modelSelection,
    }) {
      // Publish fresh discovery even when the requested model was removed.
      yield* (
        options.onSessionConfigurationUpdate?.(
          yield* runtime.getConfigOptions,
          yield* runtime.getModeState,
          startResult.sessionSetupResult.models,
        ) ?? Effect.void
      );
      return yield* applyKimiAcpModelSelection({ runtime, model: modelSelection.model });
    }),
    // The common adapter applies plan after saving the supervised build mode,
    // then restores it on leaving plan. T3 owns automatic approvals in all modes.
    sessionModeForPolicy: (policy) => {
      interactionMode = policy.interactionMode;
      return policy.runtimeMode === "approval-required" ? "ask" : "default";
    },
    extractPermissionQuestion: extractKimiPermissionQuestion,
    promptFailure: kimiPromptFailure,
    ...(options.onSessionConfigurationUpdate
      ? { onSessionConfigurationUpdate: options.onSessionConfigurationUpdate }
      : {}),
    ...(options.onSessionEvent ? { onSessionEvent: options.onSessionEvent } : {}),
  };
}

export const makeKimiAdapter = Effect.fn("makeKimiAdapter")(function* (
  options: KimiAdapterOptions,
) {
  // The prompt guard's policy belongs to one session, including replacement runtimes.
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof makeAcpAdapter>>>();
  const makeAdapter = () =>
    makeAcpAdapter({ ...options, flavor: makeKimiAcpAdapterFlavor(options) }).pipe(
      Effect.provide(context),
    );
  const adapter = yield* makeAdapter();
  // This synthetic option belonged to the generic ACP mode picker. Kimi's
  // mode comes exclusively from the turn policy, including entering plan.
  const selection = (value: ModelSelection): ModelSelection => ({
    ...value,
    ...(value.options
      ? { options: value.options.filter((option) => option.id !== "_t3/session-mode") }
      : {}),
  });
  return {
    ...adapter,
    openSession: (input: Parameters<typeof adapter.openSession>[0]) =>
      makeAdapter().pipe(
        Effect.flatMap((nextAdapter) =>
          nextAdapter.openSession({ ...input, modelSelection: selection(input.modelSelection) }),
        ),
        Effect.map((session) => ({
          ...session,
          get providerSession() {
            return session.providerSession;
          },
          ensureThread: (input: Parameters<typeof session.ensureThread>[0]) =>
            session.ensureThread({ ...input, modelSelection: selection(input.modelSelection) }),
          resumeThread: (input: Parameters<typeof session.resumeThread>[0]) =>
            session.resumeThread({
              ...input,
              ...(input.modelSelection ? { modelSelection: selection(input.modelSelection) } : {}),
            }),
          startTurn: (input: Parameters<typeof session.startTurn>[0]) =>
            session.startTurn({ ...input, modelSelection: selection(input.modelSelection) }),
          ...(session.compactThread
            ? {
                compactThread: (input: Parameters<NonNullable<typeof session.compactThread>>[0]) =>
                  session.compactThread!({
                    ...input,
                    modelSelection: selection(input.modelSelection),
                  }),
              }
            : {}),
          forkThread: (input: Parameters<typeof session.forkThread>[0]) =>
            session.forkThread({
              ...input,
              ...(input.modelSelection ? { modelSelection: selection(input.modelSelection) } : {}),
            }),
        })),
      ),
  };
});
