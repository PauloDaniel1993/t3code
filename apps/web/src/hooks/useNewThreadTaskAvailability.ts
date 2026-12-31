import { useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import {
  getNewThreadTaskUnavailableReason,
  NEW_THREAD_TASK_NO_ACCESS,
  NEW_THREAD_TASK_NO_PARENT,
} from "../components/NewThreadTaskDialog.logic";
import { environmentPresentations } from "../state/presentation";
import { environmentThreadDetails } from "../state/threads";
import { useEnvironmentScope } from "../state/session";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../state/server";

const parentAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const ref = parseScopedThreadKey(key);
    return ref === null
      ? null
      : (get(environmentThreadDetails.threadAtom(ref))?.projection.thread ?? null);
  }),
);
const providersAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) =>
    environmentId === null
      ? EMPTY_SERVER_PROVIDERS
      : (get(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS),
  ),
);
// Cache the message descriptor so the hook can resolve it in the current language.
const problemAtom = Atom.family((key: string | null) =>
  Atom.make((get) => {
    const ref = key === null ? null : parseScopedThreadKey(key);
    if (ref === null) return NEW_THREAD_TASK_NO_PARENT;
    const thread = get(environmentThreadDetails.threadAtom(ref));
    const presentation = get(environmentPresentations.presentationAtom(ref.environmentId));
    return getNewThreadTaskUnavailableReason(
      {
        projection: thread?.projection ?? null,
        status: get(environmentThreadDetails.statusAtom(ref)),
        connected: presentation?.connection.phase === "connected",
        providers: get(providersAtom(ref.environmentId)),
      },
      (message) => message,
    );
  }),
);

/** Mounts only the requested parent stream and ignores updates to its conversation entities. */
export function useNewThreadTaskParent(threadRef: ScopedThreadRef) {
  return useAtomValue(parentAtom(scopedThreadKey(threadRef)));
}

/** All entry points share the same writable-parent and environment checks. */
export function useNewThreadTaskAvailability(threadRef: ScopedThreadRef | null) {
  const messages = useMessages();
  const environmentId = threadRef?.environmentId ?? null;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const providers = useAtomValue(providersAtom(environmentId));
  // Subscribe to the reason alone, so streaming tokens do not repaint the header or palette.
  const problem = useAtomValue(problemAtom(threadRef === null ? null : scopedThreadKey(threadRef)));
  return {
    providers,
    problem:
      problem !== null
        ? messages(problem)
        : canOperate
          ? null
          : messages(NEW_THREAD_TASK_NO_ACCESS),
  };
}
