import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { type Todo, TODO_OPEN_MAX, TodoError, type TodoUpdateInput } from "@t3tools/contracts/todo";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

const isTodoError = Schema.is(TodoError);

/** Changes to a project's tasks. Each tells whether it was made, and shows why if not. */
export function useTodoCommands(environmentId: EnvironmentId) {
  const gt = useGT();
  const m = useMessages();
  const options = { reportFailure: false } as const;
  const add = useAtomCommand(serverEnvironment.addTodo, options);
  const update = useAtomCommand(serverEnvironment.updateTodo, options);
  const remove = useAtomCommand(serverEnvironment.deleteTodo, options);
  /** `reworded` tells what to do when the task has newer words than the change was made from. */
  const succeeded = (
    result: Awaited<ReturnType<typeof add | typeof update | typeof remove>>,
    reworded = "",
  ) => {
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const refusals: Partial<Record<NonNullable<TodoError["reason"]>, string>> = {
        reworded,
        full: gt`This project already has ${{ count: TODO_OPEN_MAX }} open tasks. Finish or delete one first.`,
        missing: gt`This task no longer exists.`,
      };
      toastManager.add({
        type: "error",
        title: gt`Could not update the task list`,
        description:
          (isTodoError(error) && error.reason && refusals[error.reason]) ||
          (thrownErrorMessage(error, m) ?? String(error)),
      });
    }
    return false;
  };
  return {
    add: async (projectId: ProjectId, text: string) =>
      succeeded(await add({ environmentId, input: { projectId, text } })),
    update: async (id: Todo["id"], change: Omit<TodoUpdateInput, "id">) =>
      succeeded(
        await update({ environmentId, input: { id, ...change } }),
        gt`This task was reworded since your edit began. Copy your words, then cancel the edit to see the new ones.`,
      ),
    // These two act on the words on screen, which another device may have changed.
    move: async ({ id, text }: Todo, status: "todo" | "done") =>
      succeeded(
        await update({ environmentId, input: { id, replaces: text, status } }),
        gt`This task was reworded in the meantime. Read its new words, then try again.`,
      ),
    remove: async ({ id, text }: Todo) =>
      succeeded(
        await remove({ environmentId, input: { id, text } }),
        gt`This task was reworded in the meantime. Read its new words, then try again.`,
      ),
  };
}
