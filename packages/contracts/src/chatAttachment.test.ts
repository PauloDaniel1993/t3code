import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ChatAttachment,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "./chatAttachment.ts";
import { AssetResource, AttachmentCreateUploadUrlInput } from "./assets.ts";

const decodeAttachment = Schema.decodeUnknownEffect(ChatAttachment);
const encodeAttachment = Schema.encodeEffect(ChatAttachment);

it.effect("tolerates attachment types from newer builds", () =>
  Effect.gen(function* () {
    const attachment = yield* decodeAttachment({
      type: "somethingnew",
      id: "thread-1-00000000-0000-4000-8000-000000000003-glb",
      name: "scene.glb",
      mimeType: "model/gltf-binary",
      sizeBytes: 12,
    });
    assert.strictEqual(attachment.type, "somethingnew");
  }),
);

it.effect("writes a file past the usual cap in a form older readers accept", () =>
  Effect.gen(function* () {
    const sizeBytes = 300 * 1024 * 1024;
    const file = {
      type: "file" as const,
      id: "thread-1-00000000-0000-4000-8000-000000000004-mp4",
      name: "recording.mp4",
      mimeType: "video/mp4",
      sizeBytes,
    };
    const wire = yield* encodeAttachment(file);
    // Older readers reject the whole thread when `sizeBytes` is past the cap they know.
    assert.deepStrictEqual(wire, {
      ...file,
      sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      fullSizeBytes: sizeBytes,
    });
    assert.deepStrictEqual(yield* decodeAttachment(wire), file);
  }),
);

const isUploadInput = Schema.is(AttachmentCreateUploadUrlInput);
const isAssetResource = Schema.is(AssetResource);

describe("AssetResource", () => {
  it("keys a canonical-path workspace file by its folder identity", () => {
    const resource = {
      _tag: "workspace-scope-file",
      scope: { projectId: "project-1", threadId: "thread-1", folderPath: "/srv/api" },
      path: "api/assets/chart.png",
    };
    expect(isAssetResource(resource)).toBe(true);
    expect(
      isAssetResource({ ...resource, scope: { projectId: "project-1", threadId: "thread-1" } }),
    ).toBe(false);
  });
});

const uploadInput = {
  name: "screenshot.png",
  mimeType: "image/png",
  sizeBytes: 3,
} as const;

describe("AttachmentCreateUploadUrlInput", () => {
  it("accepts supported image attachments", () => {
    expect(isUploadInput(uploadInput)).toBe(true);
  });

  it("rejects image types that providers do not support", () => {
    expect(isUploadInput({ ...uploadInput, mimeType: "image/svg+xml" })).toBe(false);
  });

  it("accepts generic files without treating them as provider images", () => {
    expect(
      isUploadInput({
        type: "file",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1,
      }),
    ).toBe(true);
    expect(
      isUploadInput({
        type: "file",
        name: "diagram.svg",
        mimeType: "image/svg+xml",
        sizeBytes: 3,
      }),
    ).toBe(true);
  });

  it("rejects empty and oversized uploads", () => {
    expect(isUploadInput({ ...uploadInput, sizeBytes: 0 })).toBe(false);
    expect(
      isUploadInput({ ...uploadInput, sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1 }),
    ).toBe(false);
    expect(
      isUploadInput({
        type: "file",
        name: "archive.zip",
        mimeType: "application/zip",
        sizeBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES + 1,
      }),
    ).toBe(false);
  });
});

it("counts only inline images toward the 80 MiB image limit", () => {
  const attachments = (type: "file" | "image", count: number, sizeBytes: number) =>
    Array.from({ length: count }, () => ({ type, mimeType: "image/png", sizeBytes }));
  const inlineImages = attachments("image", 8, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES);

  assert.isUndefined(
    getProviderAttachmentLimitError([...inlineImages, ...attachments("file", 2, 45 * 1024 * 1024)]),
  );
  assert.isDefined(
    getProviderAttachmentLimitError([...inlineImages, ...attachments("image", 1, 1)]),
  );
});
