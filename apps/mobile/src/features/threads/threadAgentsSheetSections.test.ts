import { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { deriveNativeAgentRollup } from "@t3tools/client-runtime/state/native-agent-rollup";
import {
  isActiveSubagentStatus,
  isTerminalSubagentStatus,
} from "@t3tools/client-runtime/state/subagentRuntime";
import {
  resolveSubagentPillSegment,
  type ThreadTurnSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeRawThreadShell } from "../../test-fixtures";
import { deriveThreadAgentsSheetSections } from "./threadAgentsSheetSections";

const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
function agent(
  id: string,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent {
  return {
    id: NodeId.make(id),
    threadId: ThreadId.make("parent"),
    runId: RunId.make("current"),
    parentNodeId: NodeId.make("parent-node"),
    origin: "provider_native",
    createdBy: "agent",
    driver: ProviderDriverKind.make("antigravity"),
    providerInstanceId: ProviderInstanceId.make("antigravity"),
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    title: id,
    prompt: "Inspect the module",
    model: null,
    status: "completed",
    result: "Done",
    startedAt: at(1),
    completedAt: at(2),
    updatedAt: at(2),
    ...overrides,
  };
}

function turn(
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
  turnActive = false,
): ThreadTurnSubagents {
  return {
    runId: subagents[0]?.runId ?? null,
    latestTurn: true,
    subagents,
    turnActive,
    liveCount: subagents.filter((entry) => isActiveSubagentStatus(entry.status)).length,
    settledCount: subagents.filter((entry) => isTerminalSubagentStatus(entry.status)).length,
  };
}

const currentThreadId = ThreadId.make("parent");
const shell = (id: string, parentThreadId = currentThreadId) =>
  makeRawThreadShell({
    id: ThreadId.make(id),
    lineage: { rootThreadId: currentThreadId, parentThreadId, relationshipToParent: "subagent" },
    activityRunStatus: "running",
    activityRunStartedAt: at(10),
  });

describe("thread agents sheet sections", () => {
  it("keeps the complete current roster in order without duplicating it in history", () => {
    const task = agent("task", { origin: "app_owned", status: "waiting" });
    const native = agent("native");
    const child = shell("old-child");
    const nested = shell("nested", child.id);
    const old = agent("old", { runId: RunId.make("earlier"), childThreadId: child.id });
    const carried = agent("carried", { runId: old.runId, status: "running" });
    const current = [task, native, carried];
    const sections = deriveThreadAgentsSheetSections({
      currentThreadId,
      turn: turn(current, true),
      projection: { runs: [], subagents: [...current, old] },
      shells: [child, nested],
    });
    expect(sections.currentNodes.map((node) => node.row.subagent)).toEqual([carried, task, native]);
    expect(sections.currentNativeAgents).toEqual([carried, native]);
    expect(sections.overview.liveCount).toBe(4);
    expect(sections.nativeHistory).toHaveLength(1);
    const [group] = sections.nativeHistory;
    expect(group?.summary.runningCount).toBe(1);
    expect(group?.agents).toMatchObject([{ id: old.id, status: "running" }]);
    expect(group?.nodes).toMatchObject([
      {
        row: { childShell: child, rawSubagent: old, stopTarget: null },
        children: [{ row: { childShell: nested } }],
      },
    ]);
  });

  it("hides a rolled-back roster and its live state while keeping valid older history", () => {
    const child = shell("removed-child");
    const current = [
      agent("removed", { status: "running", childThreadId: child.id }),
      agent("task", { origin: "app_owned" }),
    ];
    const old = agent("old", { runId: RunId.make("earlier") });
    const sections = deriveThreadAgentsSheetSections({
      currentThreadId,
      turn: turn(current),
      projection: {
        runs: [{ id: RunId.make("current"), status: "rolled_back" } as OrchestrationV2Run],
        subagents: [...current, old],
      },
      shells: [child, shell("nested", child.id)],
    });
    expect(sections.currentNodes).toEqual([]);
    expect(sections.currentNativeAgents).toEqual([]);
    expect(sections.overview.liveCount).toBe(0);
    expect(sections.nativeHistory.flatMap((group) => group.agents)).toEqual([old]);
  });

  it("does not duplicate unattributed agents and tolerates a missing run record", () => {
    const current = [agent("one", { runId: null }), agent("two", { runId: null })];
    const sections = deriveThreadAgentsSheetSections({
      currentThreadId,
      turn: turn(current),
      projection: { runs: [], subagents: current },
      shells: [],
    });
    expect(sections.currentNativeAgents).toEqual(current);
    expect(sections.nativeHistory).toEqual([]);
  });

  it("shows history without a current roster and leaves imported threads empty", () => {
    const old = agent("history");
    const history = deriveThreadAgentsSheetSections({
      currentThreadId,
      turn: null,
      projection: { runs: [], subagents: [old] },
      shells: [],
    });
    expect(history.nativeHistory.flatMap((group) => group.agents)).toEqual([old]);
    const empty = deriveThreadAgentsSheetSections({
      currentThreadId,
      turn: null,
      projection: null,
      shells: [],
    });
    expect(empty.currentNodes).toEqual([]);
    expect(empty.nativeHistory).toEqual([]);
    expect(empty.hiddenHistoryCount).toBe(0);
  });

  it("does not show an older-history notice when only the full current roster is displayed", () => {
    const current = Array.from({ length: 20 }, (_, index) =>
      agent(`current-${index}`, { status: "idle", updatedAt: at(index + 10) }),
    );
    const rollup = deriveNativeAgentRollup({ runs: [], subagents: current });
    expect(rollup.hiddenSettledCount).toBe(8);
    const sections = deriveThreadAgentsSheetSections({
      currentThreadId,
      turn: turn(current),
      projection: { runs: [], subagents: current },
      shells: [],
    });
    expect(sections.currentNodes).toHaveLength(20);
    expect(sections.nativeHistory).toEqual([]);
    expect(sections.hiddenHistoryCount).toBe(0);
  });

  it("reports omitted older idle agents only beside the bounded history section", () => {
    const old = Array.from({ length: 20 }, (_, index) =>
      agent(`old-${index}`, {
        runId: RunId.make("earlier"),
        status: "idle",
        updatedAt: at(index + 10),
      }),
    );
    const current = [agent("current", { updatedAt: at(100) })];
    const sections = deriveThreadAgentsSheetSections({
      currentThreadId,
      turn: turn(current),
      projection: { runs: [], subagents: [...old, ...current] },
      shells: [],
    });
    expect(new Set(sections.nativeHistory.flatMap((group) => group.agents))).toEqual(
      new Set(old.slice(9)),
    );
    expect(sections.hiddenHistoryCount).toBe(9);
  });

  it("does not count agents already visible in the complete current roster as hidden history", () => {
    const current = Array.from({ length: 13 }, (_, index) =>
      agent(`current-${index}`, { updatedAt: at(index + 10) }),
    );
    const old = agent("old", { runId: RunId.make("earlier"), updatedAt: at(100) });
    const sections = deriveThreadAgentsSheetSections({
      currentThreadId,
      turn: turn(current),
      projection: { runs: [], subagents: [...current, old] },
      shells: [],
    });
    expect(sections.currentNodes).toHaveLength(13);
    expect(sections.nativeHistory.flatMap((group) => group.agents)).toEqual([old]);
    expect(sections.hiddenHistoryCount).toBe(0);
  });
});

describe("V2 mobile agents pill", () => {
  it.each([
    { status: "completed", label: "1 done" },
    { status: "idle", label: "0 done" },
  ] as const)(
    "keeps the latest $status agents reachable until a later turn",
    ({ status, label }) => {
      const current = [agent(status, { status })];
      expect(deriveNativeAgentRollup({ runs: [], subagents: current }).agentCount).toBe(1);
      expect(resolveSubagentPillSegment(turn(current))?.label).toBe(label);
      expect(resolveSubagentPillSegment({ ...turn(current), latestTurn: false })).toBeNull();
    },
  );

  it("keeps the active-turn and outstanding-work meanings of V2's pill", () => {
    expect(resolveSubagentPillSegment(turn([agent("done")], true))?.label).toBe("1 done");
    const current = [
      agent("pending", { status: "pending" }),
      agent("waiting", { status: "waiting" }),
      agent("done"),
    ];
    expect(resolveSubagentPillSegment(turn(current))?.label).toBe("2/3");
  });
});
