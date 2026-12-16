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
