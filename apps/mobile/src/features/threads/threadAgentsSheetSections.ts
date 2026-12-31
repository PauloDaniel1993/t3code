import { deriveNativeAgentRollup } from "@t3tools/client-runtime/state/native-agent-rollup";
import {
  deriveThreadSubagentsOverview,
  filterNonRolledBackSubagentShells,
  partitionProjectionSubagents,
  type ThreadSubagentOverviewRow,
  type ThreadTurnSubagents,
} from "@t3tools/client-runtime/state/thread-subagents";
import type { NodeId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";

export type AgentNode = {
  readonly row: ThreadSubagentOverviewRow;
  readonly children: AgentNode[];
};

/** Rebuilds the tree from rows flattened parent-first with their depth. */
export function nestAgentRows(rows: ReadonlyArray<ThreadSubagentOverviewRow>): AgentNode[] {
  const roots: AgentNode[] = [];
  const path: AgentNode[] = [];
  for (const row of rows) {
    const node: AgentNode = { row, children: [] };
    while (path.length > 0 && path.at(-1)!.row.depth >= row.depth) path.pop();
    (path.at(-1)?.children ?? roots).push(node);
    path.push(node);
  }
  return roots;
}

export function deriveThreadAgentsSheetSections(
  input: Parameters<typeof deriveThreadSubagentsOverview>[0] & {
    readonly turn: ThreadTurnSubagents | null;
  },
) {
  const rolledBack = input.projection?.runs.filter((run) => run.status === "rolled_back") ?? [];
  const turn = rolledBack.some((run) => run.id === input.turn?.runId) ? null : input.turn;
  const overview = deriveThreadSubagentsOverview({
    ...input,
    shells:
      rolledBack.length === 0
        ? input.shells
        : filterNonRolledBackSubagentShells(
            input.shells,
            partitionProjectionSubagents(input.projection).rolledBackOnlyChildThreadIds,
          ),
  });
  const currentIds = new Set(turn?.subagents.map((agent) => agent.id));
  const currentNodes: AgentNode[] = [];
  const currentNativeAgents: OrchestrationV2Subagent[] = [];
  const historyById = new Map<NodeId, AgentNode>();
  const rollupAgents: OrchestrationV2Subagent[] = [];
  for (const node of nestAgentRows(overview.rows)) {
    const agent = node.row.subagent;
    if (agent?.origin !== "provider_native") {
      currentNodes.push(node);
      continue;
    }
    const sameRun = agent.runId === turn?.runId;
    if (sameRun || currentIds.has(agent.id) || (node.row.subtreeActive && !node.row.active)) {
      currentNodes.push(node);
      currentNativeAgents.push(agent);
      // The current run shares the settled window. Carried-over agents must
      // stay out of their earlier run's group, which may have other siblings.
      if (!sameRun) continue;
    } else {
      historyById.set(agent.id, node);
    }
    rollupAgents.push(agent);
  }

  const rollup = deriveNativeAgentRollup({ runs: [], subagents: rollupAgents });
  const nativeHistory = rollup.groups
    .filter((group) => group.runId !== turn?.runId)
    .map((group) => ({
      ...group,
      nodes: group.agents.map((agent) => historyById.get(agent.id)!),
    }));
  return {
    overview,
    currentNodes,
    currentNativeAgents,
    nativeHistory,
    hiddenHistoryCount:
      nativeHistory.length > 0
        ? historyById.size - nativeHistory.reduce((total, group) => total + group.agents.length, 0)
        : 0,
  };
}
