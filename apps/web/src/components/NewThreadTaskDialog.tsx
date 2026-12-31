import { msg, T, useGT, useLocale, useMessages, Var } from "gt-react";
import { Field } from "@base-ui/react/field";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { PROVIDER_WORKSPACE_FOLDER_ACCESS_MESSAGE } from "@t3tools/contracts/providerPolicy";
import {
  isProviderEligibleForScope,
  workspaceFolderScope,
} from "@t3tools/client-runtime/workspace-folder-access";
import { createModelSelection } from "@t3tools/shared/model";
import { useId, useRef, useState } from "react";
import { useEnvironmentSettings } from "../hooks/useSettings";
import { withAsyncCleanup } from "../lib/withAsyncCleanup";
import {
  type AppModelOption,
  getAppModelOptionsForInstance,
  selectsPlanAgent,
} from "../modelSelection";
import { isProviderInstancePickerReady, providerInstanceEntriesFor } from "../providerInstances";
import {
  useNewThreadTaskAvailability,
  useNewThreadTaskParent,
} from "../hooks/useNewThreadTaskAvailability";
import { ProviderModelPicker } from "./chat/ProviderModelPicker";
import { readPromptUltrathink, TraitsPicker } from "./chat/TraitsPicker";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { Label } from "./ui/label";
import { Checkbox } from "./ui/checkbox";
import {
  deriveTaskTitle,
  getNewThreadTaskModeNotice,
  TASK_PROMPT_MAX_LENGTH,
  ORCHESTRATOR_MCP_TITLE_MAX_LENGTH,
  validateNewThreadTaskDraft,
  validateNewThreadTaskRequest,
  type NewThreadTaskDraft,
} from "./NewThreadTaskDialog.logic";

export function NewThreadTaskDialog(props: {
  readonly parentThreadRef: ScopedThreadRef;
  readonly initialModelSelection: ModelSelection;
  readonly initialDraft?: NewThreadTaskDraft;
  readonly onClose: () => void;
  readonly onRequest: (draft: NewThreadTaskDraft, model: ModelSelection) => Promise<string | null>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const { parentThreadRef, initialModelSelection, onClose, onRequest } = props;
  const { providers, problem: parentProblem } = useNewThreadTaskAvailability(parentThreadRef);
  const parent = useNewThreadTaskParent(parentThreadRef);
  const settings = useEnvironmentSettings(parentThreadRef.environmentId);
  const [draft, setDraft] = useState<NewThreadTaskDraft>(
    () => props.initialDraft ?? { title: "", prompt: "" },
  );
  const [model, setModel] = useState(initialModelSelection);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const formId = useId();
  const entries = providerInstanceEntriesFor(providers, settings, parent?.projectId ?? null);
  const modelOptionsByInstance = new Map(
    entries.map((entry) => [
      entry.instanceId,
      getAppModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === model.instanceId ? model.model : null,
      ),
    ]),
  ) satisfies ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  const selectedEntry = entries.find((entry) => entry.instanceId === model.instanceId);
  const selectedModel = modelOptionsByInstance
    .get(model.instanceId)
    ?.find((option) => option.slug === model.model);
  const draftProblem = validateNewThreadTaskDraft(draft, messages);
  const parentProvider = providers.find(
    (provider) => provider.instanceId === parent?.modelSelection.instanceId,
  );
  const modeNotice = parent
    ? getNewThreadTaskModeNotice(parent, parentProvider?.driver, messages)
    : null;
  // The task works in its parent's folders, so it needs a provider that reaches them all.
  const workspaceScope = workspaceFolderScope({ thread: parent, project: null });
  const getModelDisabledReason = (instanceId: ProviderInstanceId) =>
    isProviderEligibleForScope(
      providers.find((provider) => provider.instanceId === instanceId),
      workspaceScope,
    )
      ? null
      : PROVIDER_WORKSPACE_FOLDER_ACCESS_MESSAGE;
  const problem =
    parentProblem ??
    validateNewThreadTaskRequest(draft, model, messages, locale) ??
    getModelDisabledReason(model.instanceId) ??
    (!selectedEntry ||
    !isProviderInstancePickerReady(selectedEntry) ||
    !selectedModel ||
    selectedModel.isUnavailable
      ? gt`Choose an available provider instance and model.`
      : null);

  async function submit() {
    if (problem !== null || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setFailure(null);
    await withAsyncCleanup(
      async () => {
        try {
          const error = await onRequest(draft, model);
          if (error === null) onClose();
          else setFailure(error);
        } catch (error) {
          setFailure(
            error instanceof Error ? error.message : messages(msg("Could not request a task.")),
          );
        }
      },
      () => {
        submittingRef.current = false;
        setSubmitting(false);
      },
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submittingRef.current) onClose();
      }}
    >
      <DialogPopup data-testid="new-thread-task-dialog" showCloseButton={!submitting}>
        <DialogHeader>
          <DialogTitle>
            <T>New task</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Ask this thread's agent to delegate a task. This uses one parent turn and queues
              behind any active work. The finished task's result wakes the parent for a second turn
              on its model.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <fieldset disabled={submitting} className="flex min-w-0 flex-col gap-4">
              <legend className="sr-only">
                <T>Task details</T>
              </legend>
              <Field.Root className="flex flex-col gap-1.5">
                <Field.Label render={<Label />}>
                  <T>Title (optional)</T>
                </Field.Label>
                <Input
                  value={draft.title}
                  maxLength={ORCHESTRATOR_MCP_TITLE_MAX_LENGTH}
                  placeholder={deriveTaskTitle(draft) || gt`Taken from the task prompt`}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, title: event.target.value }))
                  }
                />
              </Field.Root>
              <Field.Root
                className="flex flex-col gap-1.5"
                invalid={draftProblem !== null && draft.prompt.length > 0}
              >
                <Field.Label render={<Label />}>
                  <T>What should this task do?</T>
                </Field.Label>
                <Textarea
                  autoFocus
                  value={draft.prompt}
                  aria-invalid={draftProblem !== null && draft.prompt.length > 0}
                  placeholder={gt`Inventory every provider handler and report the ones without tests.`}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, prompt: event.target.value }))
                  }
                />
                <Field.Description className="text-xs text-muted-foreground">
                  <T>
                    <Var>{draft.prompt.length.toLocaleString("en-US")}</Var> /{" "}
                    <Var>{TASK_PROMPT_MAX_LENGTH.toLocaleString("en-US")}</Var> characters. The
                    parent must repeat this prompt in a tool call. Put longer context in files the
                    task can read. Include any context the task needs or let the parent summarize it
                    below.
                  </T>
                </Field.Description>
              </Field.Root>
              <Field.Root className="flex flex-col gap-1.5">
                <Field.Label render={<Label />}>
                  <Checkbox
                    checked={draft.includeThreadContext === true}
                    disabled={submitting}
                    onCheckedChange={(includeThreadContext) =>
                      setDraft((current) => ({ ...current, includeThreadContext }))
                    }
                  />
                  <T>Let the parent add relevant thread context</T>
                </Field.Label>
                <Field.Description className="text-xs text-muted-foreground">
                  <T>
                    The parent's agent writes a summary of the context the task needs. The
                    conversation itself is not copied. This is off by default.
                  </T>
                </Field.Description>
              </Field.Root>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">
                  <T>Model</T>
                </span>
                <ProviderModelPicker
                  environmentId={parentThreadRef.environmentId}
                  activeInstanceId={model.instanceId}
                  model={model.model}
                  lockedProvider={null}
                  instanceEntries={entries}
                  modelOptionsByInstance={modelOptionsByInstance}
                  disabled={submitting}
                  isComposerOwned={false}
                  getModelDisabledReason={getModelDisabledReason}
                  onInstanceModelChange={(instanceId, nextModel) =>
                    setModel(createModelSelection(instanceId, nextModel))
                  }
                />
                {selectedEntry ? (
                  <TraitsPicker
                    provider={selectedEntry.driverKind}
                    instanceId={selectedEntry.instanceId}
                    models={selectedEntry.models}
                    model={model.model}
                    modelOptions={model.options}
                    includePlanAgent={selectsPlanAgent(model.options)}
                    promptUltrathink={readPromptUltrathink(draft.prompt)}
                    onPromptEdit={(edit) =>
                      setDraft((current) => ({ ...current, prompt: edit(current.prompt) }))
                    }
                    onModelOptionsChange={(options) =>
                      setModel(createModelSelection(model.instanceId, model.model, options ?? []))
                    }
                  />
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setModel(initialModelSelection)}
                >
                  <T>Reset</T>
                </Button>
              </div>
            </fieldset>
            {modeNotice ? (
              <p role="status" className="text-sm text-muted-foreground">
                {modeNotice}
              </p>
            ) : null}
            {(failure ?? problem) ? (
              <p
                role={failure ? "alert" : "status"}
                className={failure ? "text-sm text-destructive" : "text-sm text-muted-foreground"}
              >
                {failure ?? problem}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={problem !== null || submitting}>
            {submitting ? gt`Requesting…` : gt`Request task`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
