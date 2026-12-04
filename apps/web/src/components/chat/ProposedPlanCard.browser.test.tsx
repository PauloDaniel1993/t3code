import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";
import { ProposedPlanCard } from "./ProposedPlanCard";
import { toastManager } from "../ui/toast";

const writeFile = vi.hoisted(() =>
  vi.fn<(request: unknown) => Promise<{ _tag: "Success"; value: { relativePath: string } }>>(),
);

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (() => true) as never,
  useEnvironmentScope: (() => true) as never,
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => writeFile) as never,
}));

it("saves the plan once when Enter is pressed in the workspace path field", async () => {
  const pending = Promise.withResolvers<{
    _tag: "Success";
    value: { relativePath: string };
  }>();
  writeFile.mockReset().mockReturnValue(pending.promise);
  const environmentId = EnvironmentId.make("environment-local");

  await using screen = await render(
    <ProposedPlanCard
      planMarkdown={"# Migration Plan\n\n- Step 1\n"}
      environmentId={environmentId}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await screen.getByRole("button", { name: "Plan actions" }).click();
  await page.getByRole("menuitem", { name: "Save to workspace" }).click();
  await page.getByRole("textbox", { name: "Workspace path" }).fill("plans/migration.md");
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("{Enter}");

  expect(writeFile).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      cwd: "/workspace",
      relativePath: "plans/migration.md",
      contents: "# Migration Plan\n\n- Step 1\n",
    },
  });
  pending.resolve({ _tag: "Success", value: { relativePath: "plans/migration.md" } });
  await expect
    .element(page.getByRole("dialog", { name: "Save plan to workspace" }))
    .not.toBeInTheDocument();
});

it("saves a proposed plan in the thread's mapped primary instead of the current project root", async () => {
  using addToast = vi.spyOn(toastManager, "add");
  writeFile.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { relativePath: "plans/plan.md" },
  });
  const environmentId = EnvironmentId.make("remote-env");

  await using screen = await render(
    <ProposedPlanCard
      planMarkdown={"# Plan\n\nImplement the change."}
      environmentId={environmentId}
      cwd="/session/primary/src"
      workspaceRoot="/new-project-primary"
    />,
  );

  await screen.getByRole("button", { name: "Plan actions" }).click();
  await page.getByRole("menuitem", { name: "Save to workspace" }).click();
  await page.getByRole("textbox", { name: "Workspace path" }).fill("plans/plan.md");
  await page.getByRole("button", { name: "Save", exact: true }).click();

  expect(writeFile).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      cwd: "/session/primary/src",
      relativePath: "plans/plan.md",
      contents: "# Plan\n\nImplement the change.\n",
    },
  });
  await expect
    .element(page.getByRole("dialog", { name: "Save plan to workspace" }))
    .not.toBeInTheDocument();
  expect(addToast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Plan saved to workspace" }),
  );
});
