import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { resolveMarkdownMediaPreview } from "./markdownMedia";
import { resolveMarkdownLinkPresentation } from "./markdownLinks";

const input = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
  workspaceRoot: "/repo",
};

describe("resolveMarkdownMediaPreview", () => {
  it("waits for scoped folder metadata instead of reading a canonical path under cwd", () => {
    const scoped = {
      ...input,
      scope: { projectId: ProjectId.make("project-1"), threadId: input.threadId },
    };
    expect(resolveMarkdownMediaPreview("api/frame.png", scoped)).toBeNull();
    expect(resolveMarkdownMediaPreview("/tmp/frame.png", scoped)).toMatchObject({
      kind: "image",
      source: { resource: { _tag: "media-file", path: "/tmp/frame.png" } },
    });
  });
  it("keeps label-shaped work-log media relative to the primary", () => {
    const scope = { projectId: ProjectId.make("project-1"), threadId: input.threadId };
    expect(
      resolveMarkdownMediaPreview("api/clip.mp4#t=2", {
        ...input,
        scope,
        folders: [
          { folderPath: "/repo", label: "web", status: "ok" },
          { folderPath: "/api", label: "api", status: "ok" },
        ],
      }),
    ).toMatchObject({
      kind: "video",
      source: {
        srcFragment: "#t=2",
        resource: {
          _tag: "workspace-scope-file",
          scope: { ...scope, folderPath: "/repo" },
          path: "web/api/clip.mp4",
        },
        actionsSource: { resource: { _tag: "workspace-scope-file", path: "web/api/clip.mp4" } },
      },
    });
  });
  it("opens scoped document PDFs and keeps captured scoped media unavailable", () => {
    const scoped = {
      ...input,
      scope: { projectId: ProjectId.make("pdf-project"), threadId: input.threadId },
      folders: [
        { folderPath: "/repo", label: "web", status: "ok" as const },
        { folderPath: "/api", label: "api", status: "ok" as const },
      ],
      documentPath: "api/docs/readme.md",
    };
    expect(resolveMarkdownMediaPreview("../report.pdf#page=2", scoped)).toMatchObject({
      kind: "pdf",
      source: {
        resource: {
          _tag: "workspace-scope-file",
          scope: { folderPath: "/api" },
          path: "api/report.pdf",
        },
        srcFragment: "#page=2",
      },
    });
    for (const href of ["image.png", "clip.mp4", "report.pdf"]) {
      expect(resolveMarkdownMediaPreview(href, { ...scoped, captured: true })).toBeNull();
    }
  });

  it("provides extensionless image actions only for image embeds", () => {
    const href = "https://cdn.example.com/render?id=42";
    expect(resolveMarkdownMediaPreview(href, input)).toBeNull();
    expect(resolveMarkdownMediaPreview(href, { ...input, imageEmbed: true })).toMatchObject({
      kind: "image",
      source: { actionsSource: { reference: { kind: "url", url: href }, mimeType: "image/*" } },
    });
  });

  it.each(["./image.png"])("uses the draft workspace when no thread exists: %s", (href) => {
    expect(
      resolveMarkdownMediaPreview(href, { ...input, threadId: undefined })?.source,
    ).toMatchObject({
      resource: { _tag: "draft-workspace-file", cwd: "/repo", path: `/repo/${href}` },
    });
  });

  it("keeps captured host media unavailable while allowing direct media", () => {
    const captured = { ...input, captured: true };
    for (const href of ["./image.png", "./clip.mp4", "./report.pdf", "./sound.mp3"]) {
      expect(resolveMarkdownMediaPreview(href, captured)).toBeNull();
    }
    expect(resolveMarkdownMediaPreview("https://cdn.example.com/report.pdf", captured)?.kind).toBe(
      "pdf",
    );
  });

  it.each(["https://docs.example.com/guide.html"])(
    "keeps ordinary remote links in the browser: %s",
    (href) => {
      expect(resolveMarkdownMediaPreview(href, input)).toBeNull();
      expect(resolveMarkdownMediaPreview(href, { ...input, imageEmbed: true })).toMatchObject({
        kind: "image",
        source: { uri: href.startsWith("//") ? `https:${href}` : href },
      });
    },
  );

  it.each(["javascript:report.csv"])("rejects blocked document links and embeds: %s", (href) => {
    expect(resolveMarkdownMediaPreview(href, input)).toBeNull();
    expect(resolveMarkdownMediaPreview(href, { ...input, imageEmbed: true })).toBeNull();
  });

  it.each(["src/main.ts", "report.csv", "LICENSE"])(
    "routes text and table links and embeds to the file screen: %s",
    (name) => {
      for (const href of [name, "./" + name, "/tmp/" + name, "file:///tmp/" + name]) {
        for (const imageEmbed of [false, true]) {
          expect(resolveMarkdownMediaPreview(href, { ...input, imageEmbed })).toMatchObject({
            kind: "file",
            source: { name: name.split("/").at(-1) },
          });
        }
        expect(resolveMarkdownLinkPresentation(href)).toMatchObject({ kind: "file" });
      }
    },
  );

  it.each([["src/main.ts:42", "/repo/src/main.ts", 42]])(
    "keeps positioned links on the file route: %s",
    (href, path, line) => {
      expect(resolveMarkdownMediaPreview(href, input)).toBeNull();
      const presentation = resolveMarkdownLinkPresentation(href);
      expect(presentation).toMatchObject({ kind: "file", line });
      if (presentation.kind === "file") {
        expect(
          presentation.path.startsWith("/") ? presentation.path : "/repo/" + presentation.path,
        ).toBe(path);
      }
    },
  );

  it.each(["mp3"])("resolves audio embeds as audio rather than images: %s", (extension) => {
    expect(
      resolveMarkdownMediaPreview("/tmp/sound." + extension, { ...input, imageEmbed: true }),
    ).toMatchObject({
      kind: "audio",
      source: { kind: "document", resource: { _tag: "media-file" } },
    });
  });

  it("does not authorize local files without thread or draft context", () => {
    expect(
      resolveMarkdownMediaPreview("/tmp/report.pdf", {
        ...input,
        threadId: undefined,
        workspaceRoot: null,
      }),
    ).toBeNull();
    expect(resolveMarkdownMediaPreview("report.pdf", { ...input, workspaceRoot: null })).toBeNull();
  });

  it("decodes document filenames once and preserves image and video embeds", () => {
    expect(resolveMarkdownMediaPreview("/tmp/report%23one%2520.pdf", input)).toMatchObject({
      kind: "pdf",
      source: {
        name: "report#one%20.pdf",
        mimeType: "application/pdf",
        resource: { path: "/tmp/report#one%20.pdf" },
      },
    });
    expect(
      resolveMarkdownMediaPreview("/tmp/image.png", { ...input, imageEmbed: true })?.kind,
    ).toBe("image");
    expect(resolveMarkdownMediaPreview("/tmp/clip.mp4", { ...input, imageEmbed: true })?.kind).toBe(
      "video",
    );
  });
});
