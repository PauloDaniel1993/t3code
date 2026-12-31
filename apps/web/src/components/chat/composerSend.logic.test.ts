import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";
import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import {
  composerDraftContentChanged,
  environmentsReadingEveryThread,
  heldBackAfterWait,
  multipleModelSendBlock,
} from "./composerSend.logic";

const local = EnvironmentId.make("local");
const localThread = threadContextRecord(scopeThreadRef(local, ThreadId.make("a")), "Local");

it("detects draft edits during upload preparation without treating upload metadata as an edit", () => {
  const image = {
    type: "image" as const,
    id: "image",
    name: "a.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "blob:image",
    file: new File(["before"], "a.png", { type: "image/png" }),
  };
  const draft: ComposerThreadDraftState = {
    prompt: "before",
    images: [image],
    files: [
      {
        type: "file",
        id: "file",
        name: "a.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
        file: null,
      },
    ],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    replyTo: null,
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
  };
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      files: [{ ...draft.files[0]!, uploadedAttachmentId: "upload", uploadEnvironmentId: local }],
    }),
  ).toBe(false);
  expect(composerDraftContentChanged(draft, { ...draft, prompt: "after" })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, files: [] })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, threadContexts: [localThread] })).toBe(
    true,
  );
  expect(composerDraftContentChanged(draft, { ...draft, images: [{ ...image }] })).toBe(false);
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      images: [{ ...image, file: new File(["after"], "a.png", { type: "image/png" }) }],
    }),
  ).toBe(true);
});

it("shows a send as sending while a check is out, and holds it back if the draft changed", async () => {
  const draft = { prompt: "Do this" } as ComposerThreadDraftState;
  let now = draft;
  let onScreen = true;
  let sending = false;
  const seen: string[] = [];
  const screen = {
    onScreen: () => onScreen,
    setSending: (next: boolean) => {
      sending = next;
      seen.push(next ? "sending" : "idle");
    },
  };
  const answer = (refuses: boolean, during: () => void = () => {}) =>
    new Promise<boolean>((resolve) => {
      queueMicrotask(() => {
        seen.push(sending ? "asked while sending" : "asked while idle");
        during();
        resolve(refuses);
      });
    });
  const waited = async (...input: Parameters<typeof answer> | [boolean, () => void, true]) => {
    now = draft;
    onScreen = true;
    seen.length = 0;
    return heldBackAfterWait(answer(input[0], input[1]), () => now, screen, input[2] ?? false);
  };

  expect(await waited(false)).toBeNull();
  expect(seen).toEqual(["sending", "asked while sending", "idle"]);
  expect(await waited(true)).toBe("refused");
  expect(sending).toBe(false);
  // Typed during the wait: sending the text read before it would drop these words.
  expect(await waited(false, () => (now = { ...draft, prompt: "Do this and that" }))).toBe(
    "changed",
  );
  expect(sending).toBe(false);

  // The user opened another thread meanwhile: that composer is left alone. A message still goes
  // to its own thread, but a side chat opens beside the thread on screen, so it is dropped.
  const leave = () => (onScreen = false);
  expect(await waited(false, leave)).toBeNull();
  expect(seen).toEqual(["sending", "asked while sending"]);
  expect(await waited(false, leave, true)).toBe("left");
  expect(await waited(false, () => {}, true)).toBeNull();

  // Started from a thread that is not on screen: nothing is shown at all.
  now = draft;
  onScreen = false;
  seen.length = 0;
  expect(await heldBackAfterWait(answer(false), () => now, screen)).toBeNull();
  expect(seen).toEqual(["asked while idle"]);
});

describe("multipleModelSendBlock", () => {
  const ready = {
    selectionCount: 2,
    serverSupportsWorktreeBootstrap: true,
    isLocalDraftThread: true,
    isGitRepo: true,
    branch: "main",
  };

  it("lets a new Git draft with a branch and models start", () => {
    expect(multipleModelSendBlock(ready)).toBeNull();
  });

  it("asks for a server update before checking the draft", () => {
    expect(
      multipleModelSendBlock({
        ...ready,
        serverSupportsWorktreeBootstrap: false,
        isGitRepo: false,
      }),
    ).toBe("server-outdated");
  });

  it.each([
    { isLocalDraftThread: false },
    { isGitRepo: false },
    { branch: null },
    { selectionCount: 0 },
  ])("needs a new Git thread with a branch and models (%o)", (override) => {
    expect(multipleModelSendBlock({ ...ready, ...override })).toBe("needs-new-git-thread");
  });
});

describe("environmentsReadingEveryThread", () => {
  const remote = EnvironmentId.make("remote");
  const remoteThread = threadContextRecord(scopeThreadRef(remote, ThreadId.make("b")), "Remote");
  const readers = (
    threadContexts: ReadonlyArray<typeof localThread>,
    draftEnvironmentId: EnvironmentId,
    linked: ReadonlyArray<EnvironmentId>,
  ) =>
    environmentsReadingEveryThread({
      threadContexts,
      candidateEnvironmentIds: [local, remote],
      draftEnvironmentId,
      linkedEnvironments: new Map(linked.map((id) => [id, id])),
    });

  it("keeps only a machine holding every thread, even when the draft's machine links to it", () => {
    expect(readers([remoteThread], local, [remote])).toEqual([remote]);
  });

  it("counts the draft's machine through its links when the threads are split", () => {
    expect(readers([localThread, remoteThread], local, [remote])).toEqual([local]);
    expect(readers([localThread, remoteThread], local, [])).toEqual([]);
    expect(readers([localThread, remoteThread], remote, [])).toEqual([]);
  });
});
