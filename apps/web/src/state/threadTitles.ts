import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { useQuietThreadShellSelector } from "./entities";
import { orchestrationEnvironment } from "./orchestration";
import { environmentPresentations } from "./presentation";
import { useEnvironmentQuerySelector } from "./query";

const selectShellTitle = (shell: { readonly title: string } | null) =>
  shell === null ? null : shell.title.trim();
const selectTitles = (result: AsyncResult.AsyncResult<Record<ThreadId, string>, unknown>) =>
  AsyncResult.getOrElse(result, () => undefined);

const NO_ENVIRONMENT = Atom.make(null);

/**
 * A thread's title, asked of its environment when the shells leave the thread out, as they do for
 * archived, older settled and idle child threads. Undefined until it is known, as for a thread this
 * client cannot reach, and null for a deleted one. `environmentId` is the one it is shown in.
 */
export function useThreadTitle(
  ref: ScopedThreadRef | null,
  environmentId: EnvironmentId,
): string | null | undefined {
  const shellTitle = useQuietThreadShellSelector(ref, selectShellTitle);
  const remote = ref !== null && ref.environmentId !== environmentId;
  const connected = useAtomValue(
    remote ? environmentPresentations.presentationAtom(ref.environmentId) : NO_ENVIRONMENT,
    (environment) => !remote || environment?.connection.phase === "connected",
  );
  const titles = useEnvironmentQuerySelector(
    ref !== null && shellTitle === null && connected
      ? orchestrationEnvironment.threadTitles({
          environmentId: ref.environmentId,
          input: { threadIds: [ref.threadId] },
        })
      : null,
    selectTitles,
  );
  return shellTitle || (ref === null ? null : titles && (titles[ref.threadId]?.trim() || null));
}
