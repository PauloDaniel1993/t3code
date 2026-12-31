import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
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

it("collapses a long plan whose lines end in bare carriage returns", async () => {
  const plan = ["# Plan", ...Array.from({ length: 21 }, (_, i) => `- Step ${i + 1}`)].join("\r");

  await using screen = await render(
    <ProposedPlanCard
      planMarkdown={plan}
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await expect.element(screen.getByRole("button", { name: "Expand plan" })).toBeVisible();
  await expect.element(screen.getByText("Step 21")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Expand plan" }).click();
  await expect.element(screen.getByText("Step 21")).toBeVisible();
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

it("lays out a right-to-left plan title from the right so truncation keeps its opening words", async () => {
  await using screen = await render(
    <ProposedPlanCard
      planMarkdown={"# خطة ترحيل قاعدة البيانات إلى الإصدار الجديد\n\n- الخطوة الأولى"}
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await expect.element(screen.getByRole("heading", { level: 3 })).toHaveAttribute("dir", "rtl");
});
