import { expect, test } from "@playwright/test";

test("a shared expense survives deployment, approval and a declined visit", async ({ page }) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const view = page.getByLabel("View as");
  const share = async (audience: string) => {
    await button("Share").click();
    await page.getByLabel("Share with").selectOption(audience);
    await button("Save access").click();
  };

  await page.goto("/");
  await button("Try a demo").press("Enter");
  await page.getByLabel("Expense", { exact: true }).fill("Coffee");
  await page.getByLabel("Amount in dollars").fill("14.50");
  await button("Submit expense").click();
  await expect(page.getByText("localhost:3000")).toBeVisible();
  await expect(view).toHaveCount(0);
  await button("Deploy this to Patchy").press("Enter");
  const address = page.getByText("cloud.patchyhq.com/brightline/expenses");
  await expect(address).toBeVisible();
  await share("Operations");
  await view.selectOption("Sofia Alvarez");
  await expect(button("Share")).toHaveCount(0);
  await button("Approve Coffee").click();

  await view.selectOption("Marcus Chen");
  await expect(address).toBeVisible();
  await expect(page.getByText("Access denied")).toBeVisible();
  await expect(page.getByText("Coffee")).toBeHidden();
  await button("Back to your view").click();
  const expense = page.locator(".expense").filter({ hasText: "Coffee" });
  await expect(expense).toContainText("Approved");
  await share("Everyone at Brightline");
  await view.selectOption("Marcus Chen");
  await expect(expense).toBeVisible();
});

test("starting over during deployment cancels the old run", async ({ page }) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.clock.install();
  await page.goto("/");
  await button("Try a demo").click();
  await button("Deploy this to Patchy").click();
  await expect(page.getByRole("status")).toContainText("Preparing");
  await button("Start over").click();
  await expect(page.getByRole("heading", { name: "Choose a prompt" })).toBeFocused();
  await button("Build me a sales pipeline.").press("Enter");
  await page.clock.runFor(4000);
  await expect(page.getByText("localhost:3000")).toBeVisible();
  await expect(button("Deploy this to Patchy")).toBeVisible();
  await expect(page.getByLabel("View as")).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText("Build me a sales pipeline.");
});

test("replay from a denied view clears data, viewer, audience and draft sharing", async ({
  page
}) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("/");
  await button("Try a demo").click();
  await button("Reject Studio lights").click();
  await button("Deploy this to Patchy").click();
  await button("Share").click();
  await page.getByLabel("Share with").selectOption("Operations");
  await button("Save access").click();
  await page.getByLabel("View as").selectOption("Marcus Chen");
  await expect(page.getByText("Access denied")).toBeVisible();
  await button("Start over").click();
  await button("Build me an expense approval tool.").click();
  await expect(button("Reject Studio lights")).toBeVisible();
  await expect(page.getByText("Only you")).toBeVisible();
  await button("Deploy this to Patchy").click();
  await expect(page.getByLabel("View as")).toHaveValue("You");
  await button("Share").click();
  await expect(page.getByLabel("Share with")).toHaveValue("Everyone at Brightline");
  await page.getByLabel("Share with").selectOption("Design");
  await page.getByRole("dialog").getByRole("button", { name: "Start over" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await button("Build me a team kudos wall.").click();
  await expect(page.getByText("Only you")).toBeVisible();
  await expect(page.getByLabel("Message")).toBeVisible();
});

test("switching tabs preserves the run, Try another and reload start fresh", async ({
  page,
  context
}) => {
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("/");
  await button("Try a demo").click();
  await button("Build me a sales pipeline.").click();
  const stage = page.getByLabel("Stage for Harbor & Pine");
  await stage.selectOption("Won");
  await button("Deploy this to Patchy").click();
  await page.getByLabel("View as").selectOption("Jordan Lee");
  const other = await context.newPage();
  await other.goto("/");
  await other.getByRole("button", { name: "Try a demo" }).click();
  await expect(other.getByText("Only you")).toBeVisible();
  await other.close();
  await expect(stage).toHaveValue("Won");
  await expect(page.getByLabel("View as")).toHaveValue("Jordan Lee");
  await button("Try another").click();
  await button("Build me a team kudos wall.").click();
  await expect(page.getByText("Only you")).toBeVisible();
  await page.getByLabel("Message").fill("A very special thanks");
  await button("Post kudos").click();
  await expect(page.getByText("A very special thanks")).toBeVisible();
  await page.reload();
  await button("Try a demo").click();
  await button("Build me a team kudos wall.").click();
  await expect(page.getByText("A very special thanks")).toHaveCount(0);
  await button("Build me a sales pipeline.").click();
  await expect(stage).toHaveValue("Lead");
});
