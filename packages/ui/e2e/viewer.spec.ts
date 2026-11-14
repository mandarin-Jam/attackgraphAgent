import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

/** UI-8: end-to-end flows and WCAG A/AA checks for the task viewer. */

async function openDemoTask(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "任务控制台" })).toBeVisible();
  await page
    .getByRole("region", { name: "任务控制台" })
    .getByRole("button", { name: "演示任务" })
    .click();
  await expect(page.getByRole("heading", { name: "演示任务", level: 2 })).toBeVisible();
  await expect(page.getByRole("tab", { name: /^主画布/ })).toBeVisible();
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
  await expect(
    page.getByRole("region", { name: "任务控制台" }).getByRole("button", { name: "演示任务" }),
  ).toBeVisible();
  await expectAccessible(page, "console");

  await page.getByRole("tab", { name: "漏洞管理" }).click();
  await expect(page.getByRole("region", { name: "漏洞管理" })).toBeVisible();
  await expectAccessible(page, "vulnerabilities");
});

test("brand target and Alt+Left return to the home page", async ({ page }) => {
  await openDemoTask(page);
  await page.getByRole("button", { name: "返回主页" }).click();
  await expect(page.getByRole("heading", { name: "任务控制台" })).toBeVisible();

  await openDemoTask(page);
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(page.getByRole("heading", { name: "任务控制台" })).toBeVisible();
});

test("vulnerability board opens the task report at the selected finding", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("tab", { name: "漏洞管理" }).click();
  const board = page.getByRole("region", { name: "漏洞管理" });
  await board.getByRole("button", { name: "搜索页反射型 XSS" }).click();

  await expect(page.getByRole("heading", { name: "演示任务", level: 2 })).toBeVisible();
  await expect(page.getByRole("region", { name: "任务总结" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "搜索页反射型 XSS" })).toBeVisible();
});

test("task tabs switch a single canvas with type filtering", async ({ page }) => {
  await openDemoTask(page);

  const pane = page.locator(".canvas-tabpanel");
  await expect(pane).toBeVisible();
  const observationNode = pane.locator(".graph-node").filter({ hasText: "发现登录接口" });
  await expect(observationNode).toBeVisible();
  await expect(observationNode.locator(".graph-node-type")).toHaveText("探索");
  await expect(
    pane.locator('select[name="node-type-filter"] option[value="observation"]'),
  ).toHaveText("◉ 探索");
  await expect(
    pane.locator('select[name="node-type-filter"] option[value="suspicion"]'),
  ).toHaveText("? 疑点");
  await expect(pane.locator(".graph-node-dimmed")).toHaveCount(0);

  await pane.locator('select[name="node-type-filter"]').selectOption("observation");
  await expect(pane.locator(".graph-node-dimmed")).toHaveCount(2);
  await expect(observationNode).not.toHaveClass(/graph-node-dimmed/);
  await pane.locator('select[name="node-type-filter"]').selectOption("all");
  await expect(pane.locator(".graph-node-dimmed")).toHaveCount(0);

  await expectAccessible(page, "canvas");

  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const node = pane.locator(".graph-node").filter({ hasText: "发现登录接口" });
  await node.getByRole("button", { name: "复制节点内容" }).click();
  await expect(node.getByRole("button", { name: "复制节点内容" })).toHaveText("已复制");
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain("发现登录接口");

  await page.getByRole("tab", { name: /^子任务 A/ }).click();
  await expect(page.getByRole("tab", { name: /^子任务 A/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.locator(".canvas-tabpanel")).toHaveCount(1);
});

test("canvas fullscreen toggles with the button and Alt+F shortcut", async ({ page }) => {
  await openDemoTask(page);
  const pane = page.locator(".canvas-tabpanel");
  const isFullscreen = (): Promise<boolean> =>
    page.evaluate(
      () => document.fullscreenElement?.classList.contains("canvas-pane-canvas") === true,
    );

  await pane.getByRole("button", { name: "全屏", exact: true }).click();
  await expect.poll(isFullscreen).toBe(true);
  await expect(page.getByRole("button", { name: "退出全屏" })).toBeVisible();

  await page.keyboard.press("Alt+f");
  await expect.poll(isFullscreen).toBe(false);
  await expect(page.getByRole("button", { name: "全屏", exact: true })).toBeVisible();
});

test("cross-chain refs switch tabs and highlight the target node", async ({ page }) => {
  await openDemoTask(page);

  await page.getByRole("button", { name: "↗ sub-1/N1" }).click();

  await expect(page.getByRole("tab", { name: /^子任务 A/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const pane = page.locator(".canvas-tabpanel");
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
