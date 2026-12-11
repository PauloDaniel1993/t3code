import { describe, expect, it } from "vite-plus/test";

import { resolveMarkdownLinkPresentation } from "./markdownLinks";

describe("resolveMarkdownLinkPresentation", () => {
  it.each([
    ["file:///Users/julius/project/src/main.ts#L42C7", "/Users/julius/project/src/main.ts"],
  ])("preserves the file URL path and position for %s", (href, path) => {
    expect(resolveMarkdownLinkPresentation(href)).toEqual({
      kind: "file",
      href,
      icon: "typescript",
      label: "main.ts · L42:C7",
      path,
      line: 42,
      column: 7,
    });
  });

  it("recognizes relative source paths and bare filenames", () => {
    expect(resolveMarkdownLinkPresentation("apps/mobile/src/index.ts:10")).toEqual({
      kind: "file",
      href: "apps/mobile/src/index.ts:10",
      icon: "typescript",
      label: "index.ts · L10",
      path: "apps/mobile/src/index.ts",
      line: 10,
    });
    expect(resolveMarkdownLinkPresentation("AGENTS.md")).toEqual({
      kind: "file",
      href: "AGENTS.md",
      icon: "agents",
      label: "AGENTS.md",
      path: "AGENTS.md",
    });
    expect(resolveMarkdownLinkPresentation("package.json")).toEqual({
      kind: "file",
      href: "package.json",
      icon: "npm",
      label: "package.json",
      path: "package.json",
    });
  });
});

describe("resolveMarkdownLinkPresentation file URLs", () => {
  it.each([
    ["file:///C:/Users/dara/project/image.png", "C:/Users/dara/project/image.png"],
    ["file:///Users/dara/project/image.png", "/Users/dara/project/image.png"],
    ["file:///Users/dara/project/image%20one.png", "/Users/dara/project/image one.png"],
    ["file://server/share/image%20one.png", "\\\\server\\share\\image one.png"],
  ])("normalizes %s to %s", (href, path) => {
    expect(resolveMarkdownLinkPresentation(href)).toMatchObject({
      kind: "file",
      path,
    });
  });
});

describe("resolveMarkdownLinkPresentation blocked schemes", () => {
  it.each(["javascript:alert(1)", "content://media/image/1"])('does not open "%s"', (href) => {
    expect(resolveMarkdownLinkPresentation(href)).toEqual({
      kind: "link",
      href: null,
    });
  });
});
