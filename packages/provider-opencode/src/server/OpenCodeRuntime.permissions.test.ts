import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import { openCodePermissionRules } from "./adapter.ts";
import { openCode2SessionRules } from "./v2/adapter.ts";

describe("toOpenCodePermissionReply", () => {
  it.each([
    ["accept", "once"],
    // OpenCode 1.x keeps an "always" reply for every session of the project.
    ["acceptForSession", "once"],
    ["acceptAlways", "always"],
    ["decline", "reject"],
  ] as const)("maps %s to %s", (decision, reply) => {
    NodeAssert.equal(OpenCodeRuntime.toOpenCodePermissionReply(decision), reply);
  });
});

describe("OpenCode 1 workspace permissions", () => {
  it.each(["default", "plan"] as const)(
    "keeps read-only edits and sensitive reads denied in %s mode when adding a folder",
    (interactionMode) => {
      const rules = openCodePermissionRules({
        runtimeMode: "approval-required",
        interactionMode,
        cwd: "/workspace",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
        workspace: { folders: [], extraRoots: ["/extra"] },
      });
      NodeAssert.deepEqual(
        rules.findLast((rule) => rule.permission === "edit"),
        {
          permission: "edit",
          pattern: "*",
          action: "deny",
        },
      );
      NodeAssert.deepEqual(
        rules.findLast((rule) => rule.permission === "read" && rule.pattern === "*.env"),
        { permission: "read", pattern: "*.env", action: "deny" },
      );
      NodeAssert.ok(
        rules.some(
          (rule) =>
            rule.permission === "external_directory" &&
            rule.pattern === "/extra/*" &&
            rule.action === "allow",
        ),
      );
    },
  );

  it("keeps independent writable roots after removing workspace folders", () => {
    const policy = {
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
      cwd: "/workspace",
      approvalPolicy: "never",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["C:\\attachments\\"] },
    } as const;
    const grants = (extraRoots: string[]) =>
      openCodePermissionRules({ ...policy, workspace: { folders: [], extraRoots } })
        .filter((rule) => rule.permission === "external_directory" && rule.action === "allow")
        .map((rule) => rule.pattern);
    NodeAssert.deepEqual(grants(["/extra"]), ["C:/attachments/*", "/extra/*"]);
    NodeAssert.deepEqual(grants([]), ["C:/attachments/*"]);
  });
});

describe("OpenCode 2 workspace permissions", () => {
  const userTools = {
    denyNativeBrowser: false,
    denyNativeScheduler: false,
    mcpServers: [],
    staleMcpServers: [],
    disabledSkills: [],
  };
  it.each(["approval-required", "auto-accept-edits", "full-access"] as const)(
    "keeps the %s edit policy while granting extra folders",
    (runtimeMode) => {
      const policy = {
        runtimeMode,
        interactionMode: "default" as const,
        additionalDirectories: [],
      };
      const primary = openCode2SessionRules(policy, [], [], null, userTools);
      const expanded = openCode2SessionRules(
        {
          ...policy,
          additionalDirectories: [
            "/sibling folder/",
            "D:\\Other Projects\\api\\",
            "//server/share/",
          ],
        },
        [],
        [],
        null,
        userTools,
      );
      const edit = (rules: typeof primary) => rules.findLast((entry) => entry.action === "edit");
      NodeAssert.deepEqual(edit(expanded), edit(primary));
      if (runtimeMode === "full-access") {
        NodeAssert.deepEqual(expanded, [{ action: "*", resource: "*", effect: "allow" }]);
        return;
      }
      for (const resource of ["/sibling folder/*", "D:/Other Projects/api/*", "//server/share/*"]) {
        NodeAssert.ok(
          expanded.some(
            (entry) =>
              entry.action === "external_directory" &&
              entry.resource === resource &&
              entry.effect === "allow",
          ),
        );
      }
    },
  );

  it("clears workspace grants while retaining plan paths, session grants and MCP isolation", () => {
    const policy = {
      runtimeMode: "auto-accept-edits" as const,
      interactionMode: "plan" as const,
      additionalDirectories: ["/old"],
    };
    const paths = [{ action: "edit", resource: "/plans/*", effect: "allow" as const }];
    const grants = [
      { action: "external_directory", resource: "/attachments/*", effect: "allow" as const },
    ];
    const expanded = openCode2SessionRules(policy, paths, grants, "t3-code-child", userTools);
    const cleared = openCode2SessionRules(
      { ...policy, additionalDirectories: [] },
      paths,
      grants,
      "t3-code-child",
      userTools,
    );
    NodeAssert.ok(expanded.some((entry) => entry.resource === "/old/*"));
    NodeAssert.ok(!cleared.some((entry) => entry.resource === "/old/*"));
    NodeAssert.ok(
      cleared.some(
        (entry) => entry.action === "edit" && entry.resource === "*" && entry.effect === "deny",
      ),
    );
    NodeAssert.deepEqual(cleared.slice(-5), [
      { action: "edit", resource: "*", effect: "deny" },
      ...paths,
      { action: "t3-code-*", resource: "*", effect: "deny" },
      { action: "t3-code-child_*", resource: "*", effect: "allow" },
      { action: "t3u-*", resource: "*", effect: "deny" },
    ]);
    NodeAssert.ok(cleared.some((entry) => entry.resource === "/attachments/*"));
  });
});
