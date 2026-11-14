import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

/** UI-8: end-to-end flows and WCAG A/AA checks for the task viewer. */

async function openDemoTask(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "任务控制台" })).toBeVisible();
  await page.getByRole("button", { name: "演示任务" }).click();
  await expect(page.getByRole("heading", { name: "演示任务", level: 2 })).toBeVisible();
  await expect(page.getByRole("button", { name: /^主画布/ })).toBeVisible();
}

async function expectAccessible(page: Page, view: string): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const serious = results.violations.filter(
    (violation) => violation.impact === "serious" || violation.impact === "critical",
  );
  expect(serious, `${view}: ${JSON.stringify(serious, null, 2)}`).toEqual([]);
}

test("task console passes accessibility checks", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "任务控制台" })).toBeVisible();
  await expect(page.getByRole("button", { name: "演示任务" })).toBeVisible();
  await expectAccessible(page, "console");
});

test("task console opens the multi-canvas detail with live graph data", async ({ page }) => {
  await openDemoTask(page);

  await page.getByRole("button", { name: /^主画布/ }).click();
  const pane = page.locator(".canvas-pane").filter({ hasText: "主画布" });
  await expect(pane).toBeVisible();
  await expect(pane.locator(".graph-node").filter({ hasText: "发现登录接口" })).toBeVisible();
  await expect(page.locator(".canvas-count")).toContainText("3 / 3 节点");

  const search = pane.getByPlaceholder("标题 / 明细 / ID");
  await search.fill("SQL");
  await expect(page.locator(".canvas-count")).toContainText("1 / 3 节点");
  await pane.getByRole("button", { name: "清除筛选" }).click();
  await expect(page.locator(".canvas-count")).toContainText("3 / 3 节点");

  await expectAccessible(page, "canvas");

  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const node = pane.locator(".graph-node").filter({ hasText: "发现登录接口" });
  await node.getByRole("button", { name: "复制节点内容" }).click();
  await expect(node.getByRole("button", { name: "复制节点内容" })).toHaveText("已复制");
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain("发现登录接口");
});

test("overview follows cross-chain refs and highlights the target node", async ({ page }) => {
  await openDemoTask(page);

  await page.getByRole("button", { name: "总览" }).click();
  await expect(page.getByRole("region", { name: "任务总览" })).toBeVisible();
  await expectAccessible(page, "overview");

  await page.getByRole("button", { name: "↗ sub-1/N1" }).click();

  const pane = page.locator(".canvas-pane").filter({ hasText: "子任务 A" });
  await expect(pane).toBeVisible();
  const highlighted = pane.locator(".graph-node-highlighted");
  await expect(highlighted).toBeVisible();
  await expect(highlighted).toContainText("子任务发现");
});

test("report view renders the summary, vulnerability detail, and artifacts", async ({ page }) => {
  await openDemoTask(page);

  await page.getByRole("button", { name: "报告" }).click();
  await expect(page.getByRole("region", { name: "任务总结" })).toContainText("关键发现");
  await expect(page.getByRole("button", { name: /登录接口 SQL 注入/ })).toBeVisible();
  await expect(page.getByText("src/auth.ts:42")).toBeVisible();

  await page.getByRole("button", { name: /搜索页反射型 XSS/ }).click();
  await expect(page.getByRole("heading", { name: "搜索页反射型 XSS" })).toBeVisible();

  const artifacts = page.getByRole("region", { name: "产出物" });
  await expect(artifacts).toContainText("task_summary.md");
  await expect(artifacts).toContainText("vulnerabilities.csv");
  await expect(artifacts).toContainText("report.sarif");

  await expectAccessible(page, "reports");
});
