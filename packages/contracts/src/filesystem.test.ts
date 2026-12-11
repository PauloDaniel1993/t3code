import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemGetMetadataInput,
} from "./filesystem.ts";

const decodeBrowseInput = Schema.decodeUnknownSync(FilesystemBrowseInput);
const decodeBrowseResult = Schema.decodeUnknownSync(FilesystemBrowseResult);
const decodeGetMetadataInput = Schema.decodeUnknownSync(FilesystemGetMetadataInput);

describe("workspace file browse compatibility", () => {
  it("decodes older directory-only peers and opt-in file entries", () => {
    const decode = decodeBrowseResult;
    expect(
      decode({ parentPath: "/", entries: [{ name: "repo", fullPath: "/repo" }] }).entries[0]?.kind,
    ).toBeUndefined();
    expect(
      decode({
        parentPath: "/",
        entries: [
          { name: "team.code-workspace", fullPath: "/team.code-workspace", kind: "workspace-file" },
        ],
      }).entries[0]?.kind,
    ).toBe("workspace-file");
    expect(
      decodeBrowseInput({
        partialPath: "/",
        includeWorkspaceFiles: true,
      }).includeWorkspaceFiles,
    ).toBe(true);
  });
});

describe("FilesystemGetMetadataInput", () => {
  it("bounds request batch size", () => {
    expect(() => decodeGetMetadataInput({ paths: [] })).toThrow();
    expect(() =>
      decodeGetMetadataInput({ paths: Array.from({ length: 65 }, () => "/file") }),
    ).toThrow();
    expect(
      decodeGetMetadataInput({ paths: Array.from({ length: 64 }, () => "/file") }).paths,
    ).toHaveLength(64);
  });
});
