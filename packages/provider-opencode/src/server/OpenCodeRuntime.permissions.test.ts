import * as NodeAssert from "node:assert/strict";

import { describe, it } from "vite-plus/test";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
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

describe("OpenCode 2 workspace permissions", () => {
  it.each(["approval-required", "auto-accept-edits", "full-access"] as const)(
    "keeps the %s edit policy while granting extra folders",
    (runtimeMode) => {
      const policy = {
        runtimeMode,
        interactionMode: "default" as const,
        additionalDirectories: [],
      };
      const primary = openCode2SessionRules(policy, [], [], null);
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
    const expanded = openCode2SessionRules(policy, paths, grants, "t3-code-child");
    const cleared = openCode2SessionRules(
      { ...policy, additionalDirectories: [] },
      paths,
      grants,
      "t3-code-child",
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
