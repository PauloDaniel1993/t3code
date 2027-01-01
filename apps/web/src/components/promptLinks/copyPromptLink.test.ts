import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, TodoId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  formatComposerContextReference,
  todoContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { parseNewThreadLink } from "@t3tools/client-runtime/prompt-links";
import { describe, expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "~/composerDraftStore";

import { composerPromptLink } from "./copyPromptLink";

describe("composerPromptLink", () => {
  it("shares a draft's context chips as their labels, as a sent message's link does", () => {
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
    const image = formatComposerContextReference({
      kind: "image",
      contextId: "image_abc" as ComposerContextId,
      label: "screenshot.png",
    });
    const store = useComposerDraftStore.getState();
    store.setPrompt(target, `Why does ${image} look wrong?`);
    // A task's label is cut; its words are not.
    const text = `Fix ${"every page ".repeat(30)}first`;
    const task = { id: TodoId.make("todo:1"), projectId: ProjectId.make("project-1"), text };
    store.addEnvironmentContexts(target, [todoContextRecord(task)]);

    const link = composerPromptLink({
      target,
      project: undefined,
      providers: [],
      threadModelSelection: null,
      threadStarted: false,
      withContext: false,
    });

    expect(link).not.toBeNull();
    const parsed = parseNewThreadLink(new URL(link!).search);
    expect(parsed).toMatchObject({
      ok: true,
      value: { prompt: { text: `Why does screenshot.png look wrong? ${text}` } },
    });
  });

  it("keeps the first line's indentation, as a sent message does", () => {
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-2"));
    useComposerDraftStore.getState().setPrompt(target, '    if ready:\n        print("go")\n');

    const link = composerPromptLink({
      target,
      project: undefined,
      providers: [],
      threadModelSelection: null,
      threadStarted: false,
      withContext: false,
    });

    expect(link).not.toBeNull();
    const parsed = parseNewThreadLink(new URL(link!).search);
    expect(parsed).toMatchObject({
      ok: true,
      value: { prompt: { text: '    if ready:\n        print("go")' } },
    });
  });
});
