import { createFileRoute } from "@tanstack/react-router";
import { ToolsSettingsPanel } from "../components/settings/ToolsSettingsPanel";

function SettingsToolsRoute() {
  const { server } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <ToolsSettingsPanel
      linkedServer={server}
      onLinkedServerClose={() =>
        void navigate({
          search: (previous) => ({ ...previous, server: undefined }),
          replace: true,
          resetScroll: false,
        })
      }
    />
  );
}

export const Route = createFileRoute("/_chat/settings/tools")({
  // An explicit undefined stops an invalid raw name from surviving the router's search merge.
  validateSearch: (raw: Record<string, unknown>): { server?: string | undefined } => ({
    server: typeof raw.server === "string" && raw.server !== "" ? raw.server : undefined,
  }),
  component: SettingsToolsRoute,
});
