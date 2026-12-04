import { describe, expect, it } from "vite-plus/test";
import {
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { withAgentDeviceEnvironment } from "./mcpSession.ts";

describe("device CLI environment", () => {
  it("preserves provider credentials and commands while routing devices to the owned daemon", () => {
    const environment = withAgentDeviceEnvironment(
      { PATH: "/provider/bin:/usr/bin", PROVIDER_KEY: "fixture" },
      {
        agentDeviceEnvironment: {
          PATH: "/t3/device/bin",
          PATH_SEPARATOR: ":",
          AGENT_DEVICE_DAEMON_BASE_URL: "http://127.0.0.1:9000",
          AGENT_DEVICE_DAEMON_AUTH_TOKEN: "fixture-device",
        },
      },
    );
    expect(environment).toEqual({
      PATH: "/t3/device/bin:/provider/bin:/usr/bin",
      PROVIDER_KEY: "fixture",
      AGENT_DEVICE_DAEMON_BASE_URL: "http://127.0.0.1:9000",
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: "fixture-device",
    });
  });

  it("does not grant CLI access when device access was not supplied", () => {
    const environment = { PATH: "/usr/bin", PROVIDER_KEY: "fixture" };
    expect(withAgentDeviceEnvironment(environment, undefined)).toBe(environment);
    expect(withAgentDeviceEnvironment(environment, {})).toBe(environment);
  });
});

describe("MCP-enabled provider instructions", () => {
  it("routes task requests through the aliases while preserving isolation and model choices", () => {
    const prompt = t3OrchestrationSystemPrompt(true, false)!;
    expect(prompt).toContain("`task_create` is the task-shaped alias for `delegate_task`");
    expect(prompt).toContain(
      "call `task_models` first for a requested provider, model or reasoning level",
    );
    expect(prompt).toContain(
      "After compaction, use `task_list` to recover tasks and completed results",
    );
    expect(prompt).toContain('`isolation:"worktree"`');
    expect(prompt).toContain("worktrees start from committed state");
    expect(prompt).toContain("`target.options`");
    expect(prompt).toContain("make new top-level threads, only when the user asks");
    expect(prompt).toContain("Every new delegate review or re-check is a new `delegate_task`");
    expect(prompt).toContain("Completion wakes this thread with task IDs");
    expect(prompt).toContain("A pending question uses `t3_pending_request`");
    expect(t3OrchestrationSystemPrompt(false, false)).toBeUndefined();
  });

  it.each([true, false])(
    "fits the instruction budget with native agents available: %s",
    (native) => {
      const sections = t3CodeOrchestrationSections(native);
      for (const section of sections) {
        expect(Buffer.byteLength(section, "utf8")).toBeLessThan(4_000);
      }

      const instructions = sections.join("\n\n");
      if (native) {
        expect(instructions).toContain(
          "Background agent: `delegate_task`, never a background `Agent`.",
        );
        expect(instructions).toContain(
          "For user-requested tasks or delegation without explicitly asking for agents, prefer T3 tasks",
        );
        expect(instructions).toContain("Use native agents when explicitly requested");
        expect(instructions).toContain("`spawn_agent`");
      } else {
        expect(instructions).toContain(
          "Use `delegate_task` for subagents and all other delegation",
        );
        expect(instructions).toContain('Set `isolation:"worktree"` for a separate checkout.');
        expect(instructions).not.toContain("`spawn_agent`");
        expect(instructions).not.toContain("background `Agent`");
      }
    },
  );

  it("delivers task routing to ACP sessions without rewriting native slash commands", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    expect(t3AcpPromptWithInstructions({ prompt: "Delegate this task.", state })).toContain(
      "call `task_models` first for a requested provider, model or reasoning level",
    );
    expect(t3AcpPromptWithInstructions({ prompt: "/compact", state })).toBe("/compact");
    expect(t3AcpPromptWithInstructions({ prompt: "Continue.", state, previousState: state })).toBe(
      "Continue.",
    );
  });
});
