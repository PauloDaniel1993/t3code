import { msg } from "gt-react";
import { Workflow } from "lucide-react";

export const FLOW_SURFACE = {
  title: msg("Flow"),
  icon: Workflow,
  emptyState: {
    label: msg({ context: "noun, the Flow panel" })`Flow`,
    description: msg("Design and monitor project flows."),
    icon: Workflow,
    shortcut: "W",
    disabledReason: msg("Available when a project is open."),
  },
  menu: {
    label: msg({ context: "noun, the Flow panel" })`Flow`,
    icon: Workflow,
    shortcut: "W",
    disabledReason: msg("Available when a project is open."),
  },
} as const;
