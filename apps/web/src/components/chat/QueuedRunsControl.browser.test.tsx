import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { CommandId, ProjectId, RunId, TodoId } from "@t3tools/contracts/baseSchemas";
import {
  SKILL_REQUIRES_NEW_TURN_CODE,
  OrchestrationV2DispatchCommandError,
} from "@t3tools/contracts/orchestrationV2";
import {
  formatComposerContextReference,
  todoContextRecord,
} from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { createRef, Profiler, type ComponentProps } from "react";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  threadState: null as unknown as Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>,
  workflow: null as unknown,
  todos: [] as ReadonlyArray<object>,
  threadProject: "project:one",
  command: vi.fn<() => Promise<unknown>>(),
}));

vi.mock(import("@t3tools/client-runtime/state/thread-workflows"), async (importOriginal) => ({
  ...(await importOriginal()),
  deriveThreadQueueWorkflowState: (() => state.workflow) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  // The linked environment is connected, but its thread is not in the loaded shell.
  useQuietThreadShell: ((target: { readonly environmentId: string } | null) =>
    target === null || target.environmentId === "environment:linked"
      ? null
      : { title: "Release lead" }) as never,
  useQuietThreadShellSelector: ((
    target: { readonly threadId: string } | null,
    select: (shell: object | null) => unknown,
  ) => select(target === null ? null : { projectId: state.threadProject })) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentLabel: ((environmentId: string | null) =>
    environmentId === "environment:linked" ? "Linked" : null) as never,
}));

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: { tasks: [{ id: "task:webhook", title: "PR dispatcher" }], todos: state.todos },
  })) as never,
}));

// Model mention chips read the environment's provider models from its server config.
vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make({
    environment: { platform: { os: "linux" }, capabilities: {} },
    availableEditors: [],
    settings: { providerInstances: {} },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        models: [{ slug: "gpt-6.1", name: "GPT-6.1", isCustom: false, capabilities: {} }],
      },
    ],
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => config) as never,
    },
  };
});

// The thread detail atoms are real, fed by one state atom the test writes.
vi.mock(import("../../state/threads"), async (importOriginal) => {
  const { createEnvironmentThreadDetailAtoms, EMPTY_ENVIRONMENT_THREAD_STATE } =
    await import("@t3tools/client-runtime/state/threads");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  const { makeThreadProjectionFixture } = await import("../../test-fixtures");
  state.threadState = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some(makeThreadProjectionFixture()),
    }),
  ).pipe(Atom.keepAlive);
  return {
    ...(await importOriginal()),
    environmentThreadDetails: createEnvironmentThreadDetailAtoms(() => state.threadState),
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => state.command) as never,
}));

vi.mock(import("../../assets/assetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAssetUrls: ((_environmentId: never, resources: ReadonlyArray<{ attachmentId: string }>) =>
    resources.map((resource) => `https://assets.test/${resource.attachmentId}`)) as never,
}));

import "~/index.css";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import { ToastProvider } from "../ui/toast";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";

import { act, render as renderUi } from "../../../test/render";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./QueuedRunsControl";

function setup() {
  state.workflow = null;
  state.command.mockReset().mockResolvedValue(AsyncResult.success(undefined));
}

const baseProps = {
  canOperateThread: true,
  environmentId: "environment:test" as never,
  optimisticMessages: [],
  threadId: "thread:test" as never,
  editingRunId: null,
  editBlockedReason: null,
  onEditQueuedRun: () => undefined,
  onCancelEdit: () => undefined,
  timestampFormat: "locale",
  onOpenThread: () => undefined,
  onImageExpand: () => undefined,
} satisfies ComponentProps<typeof QueuedRunsControl>;

async function renderQueue(props: Partial<ComponentProps<typeof QueuedRunsControl>> = {}) {
  return renderUi(<QueuedRunsControl {...baseProps} {...props} />);
}

it("does not re-render while assistant text streams into the thread", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Run the tests next",
        attachments: [],
      },
    ],
  };
  const base = makeThreadProjectionFixture();
  // Each delta replaces only the streaming reply; every other item keeps its identity.
  const timeline = makeStreamingTimelineFixture().visibleTurnItems;
  const thread = (text: string, done = false) => {
    const items = timeline.map((entry) =>
      entry.item.type === "assistant_message" && entry.item.streaming
        ? {
            ...entry,
            item: done
              ? { ...entry.item, text, streaming: false, status: "completed" as const }
              : { ...entry.item, text },
          }
        : entry,
    );
    return AsyncResult.success<EnvironmentThreadState>({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some({
        ...base,
        turnItems: items.map(({ item }) => item),
        visibleTurnItems: items,
      }),
    });
  };
  const registry = AtomRegistry.make();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => registry.dispose());
  registry.set(state.threadState, thread("Hel"));
  let renders = 0;
  await using _screen = await renderUi(
    <RegistryContext.Provider value={registry}>
      <Profiler id="queue" onRender={() => (renders += 1)}>
        <QueuedRunsControl {...baseProps} />
      </Profiler>
    </RegistryContext.Provider>,
  );
  await expect.element(page.getByText("Run the tests next", { exact: true })).toBeVisible();
  const settled = renders;

  await act(() => registry.set(state.threadState, thread("Hello")));
  await act(() => registry.set(state.threadState, thread("Hello there")));
  expect(renders).toBe(settled);

  await act(() => registry.set(state.threadState, thread("Hello there", true)));
  expect(renders).toBeGreaterThan(settled);
});

it("keeps the send shortcut without sending while editing the first queued message", async () => {
  setup();
  const firstRunId = RunId.make("run:first");
  const secondRunId = RunId.make("run:second");
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: firstRunId, userMessageId: "message:first" },
        text: "First follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
      {
        run: { id: secondRunId, userMessageId: "message:second" },
        text: "Second follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  const ref = createRef<QueuedRunsControlHandle>();
  await using screen = await renderQueue({ ref, editingRunId: firstRunId });

  await expect.element(page.getByText("First follow up", { exact: true })).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(true);
  expect(state.command).toHaveBeenCalledTimes(0);

  await screen.rerender(<QueuedRunsControl {...baseProps} ref={ref} editingRunId={secondRunId} />);
  await act(async () => {
    expect(ref.current?.steerNext(false)).toBe(true);
  });
  expect(state.command).toHaveBeenCalledTimes(1);
  const moveDown = page.getByRole("button", { name: "Move down" });
  await expect.element(moveDown).toBeEnabled();
  await screen.rerender(<QueuedRunsControl {...baseProps} canOperateThread={false} />);
  await expect.element(moveDown).not.toBeInTheDocument();
});

it("keeps a blocked skill confirmation available and blocks edits during the send", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active", activeAttemptId: "attempt:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "$review",
        attachments: [],
      },
      {
        run: { id: "run:later", userMessageId: "message:later" },
        text: "Later",
        attachments: [],
      },
    ],
  };
  const removal = Promise.withResolvers<unknown>();
  const retry = Promise.withResolvers<unknown>();
  state.command
    .mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new OrchestrationV2DispatchCommandError({
            commandId: CommandId.make("cmd:steer"),
            commandType: "queued-message.promote-to-steer",
            message: "Skill requires a new turn",
            code: SKILL_REQUIRES_NEW_TURN_CODE,
          }),
        ),
      ),
    )
    .mockReturnValueOnce(removal.promise)
    .mockReturnValueOnce(retry.promise);
  const ref = createRef<QueuedRunsControlHandle>();
  await using _screen = await renderUi(
    <ToastProvider position="bottom-left">
      <QueuedRunsControl {...baseProps} ref={ref} />
    </ToastProvider>,
  );
  await act(async () => {
    ref.current?.steerNext(false);
  });
  const confirm = page.getByRole("button", { name: "Stop turn and send" });
  await page.getByRole("button", { name: "Remove queued message" }).nth(1).click();
  await confirm.click();
  expect(state.command).toHaveBeenCalledTimes(2);
  await act(async () => {
    removal.resolve(AsyncResult.success(undefined));
  });
  const edit = page.getByRole("button", { name: "Edit queued message" }).first();
  await expect.element(edit).toBeEnabled();
  await confirm.click();
  expect(state.command).toHaveBeenCalledTimes(3);
  expect(ref.current?.editLatest(false)).toBe(false);
  await expect.element(edit).toBeDisabled();
  await act(async () => {
    retry.resolve(AsyncResult.success(undefined));
  });
  await expect.element(edit).toBeEnabled();
});

it("shows a queued code fragment with its first line's indentation", async () => {
  setup();
  const fragment = "  retries: 3\n  timeout: 30";
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:indented"), userMessageId: "message:indented" },
        text: fragment,
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  const bubble = page.getByText("retries: 3", { exact: false });
  await expect.element(bubble).toBeVisible();
  expect(bubble.element().textContent).toBe(fragment);
});

it("shows model mentions in a queued message as chips", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:mention"), userMessageId: "message:mention" },
        text: "Compare with model:codex/gpt-6.1 next",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  await expect
    .element(page.getByRole("button", { name: "Model GPT-6.1. Show details" }))
    .toBeVisible();
  await expect
    .element(page.getByText("model:codex/gpt-6.1", { exact: false }))
    .not.toBeInTheDocument();
});

it("shows a task in a queued message as a chip, in the words it has now", async () => {
  setup();
  const task = {
    id: TodoId.make("todo:one"),
    projectId: ProjectId.make("project:one"),
    text: "Fix the sidebar",
  };
  const record = todoContextRecord(task);
  const text = `First ${formatComposerContextReference(record)} then tell me`;
  const records: Array<typeof record> = [record];
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:task"), userMessageId: "message:task" },
        text,
        attachments: [],
        message: {
          role: "user",
          createdBy: "user",
          creationSource: "web",
          createdAt: DateTime.makeUnsafe("2027-01-01T10:00:00.000Z"),
          text,
          context: { version: 1, records },
        },
        stopBlocksPromotion: false,
      },
    ],
  };
  const shells: Record<string, Atom.Atom<object | null>> = {
    "thread:at-work": Atom.make({ runtime: null, source: { activityRunStatus: "running" } }),
    "thread:stopped": Atom.make({ runtime: null, source: { status: "completed" } }),
    "thread:not-loaded": Atom.make(null),
    "thread:not-loaded-yet": Atom.make(null),
  };
  using threads = vi
    .spyOn(environmentShell, "statusAtom")
    .mockReturnValue(Atom.make("live") as never);
  using _shells = vi
    .spyOn(environmentThreadShells, "quietThreadShellAtom")
    .mockImplementation(({ threadId }) => shells[threadId] as never);
  // The names say what its agent will be told: the words of now, or to leave it out and why.
  const at = "2027-01-01T10:00:00.000Z";
  for (const [todos, name] of [
    [[{ ...task, status: "todo", text: "Fix the header" }], "Task, Fix the header"],
    [
      [{ ...task, status: "done", completedAt: at }],
      "Task, Fix the sidebar. Left out: already complete",
    ],
    [
      [{ ...task, status: "doing", threadId: "thread:at-work" }],
      "Task, Fix the sidebar. Left out: another thread has it",
    ],
    [[{ ...task, status: "doing", threadId: "thread:stopped" }], "Task, Fix the sidebar"],
    [
      [
        {
          ...task,
          status: "doing",
          threadId: "thread:stopped",
          otherThreadIds: ["thread:at-work"],
        },
      ],
      "Task, Fix the sidebar. Left out: another thread has it",
    ],
    [[{ ...task, status: "doing", threadId: "thread:not-loaded" }], "Task, Fix the sidebar"],
    [[], "Task, Fix the sidebar. Left out: deleted"],
  ] as const) {
    state.todos = todos;
    await using _screen = await renderQueue();
    const chip = page.getByRole("button", { name: `${name}. Show details`, exact: true });
    await expect.element(chip).toBeVisible();
    await expect.element(page.getByText("t3-context", { exact: false })).not.toBeInTheDocument();
  }
  // Until the threads are here, one that is missing may be at work.
  threads.mockReturnValue(Atom.make("synchronizing") as never);
  state.todos = [{ ...task, status: "doing", threadId: "thread:not-loaded-yet" }];
  await using _loading = await renderQueue();
  await expect.element(page.getByLabelText(/Left out: another thread has it/)).toBeVisible();
  threads.mockReturnValue(Atom.make("live") as never);
  // It was sent to several models, and one of the others has finished it since.
  const shared = { shared: "send" };
  records[0] = { ...record, ...shared };
  state.todos = [{ ...task, ...shared, status: "done", completedAt: at }];
  await using _shared = await renderQueue();
  await expect
    .element(page.getByLabelText("Task, Fix the sidebar. Show details", { exact: true }))
    .toBeVisible();
  // Its thread was moved to another project, whose agent has another list.
  state.todos = [{ ...task, status: "todo" }];
  state.threadProject = "project:two";
  onTestFinished(() => void (state.threadProject = "project:one"));
  await using _screen = await renderQueue();
  const moved = page.getByRole("button", { name: /Left out: it is on another project/ });
  // A tap says why, and has all the words of a task that is cut in its chip.
  await moved.click();
  const details = page.getByRole("dialog", { name: /^Task, Fix the sidebar/ });
  await expect
    .element(details.getByText("Left out: it is on another project's list"))
    .toBeVisible();
  await expect.element(details.getByText("Fix the sidebar", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(details).not.toBeInTheDocument();
});
