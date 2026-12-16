import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { idPrefix } from "../packages/contract/src/ids.ts";
import {
	composer,
	expandRunGroup,
	runCard,
	runGroup,
	timeline,
} from "./room.ts";

const live = process.env.PUPA_E2E === "live";
const runTimeout = live ? 240_000 : 15_000;
const fileName = "hello.txt";
const fileContent = "你好，Pupa";

const capture = (page: Page, name: string) =>
	page.screenshot({
		path: `e2e/screenshots/${live ? "live" : "scripted"}-${name}.png`,
		fullPage: true,
	});

test("the operator assigns work to an agent and watches it finish", async ({
	page,
}) => {
	await page.goto("/");
	await expect(
		page.getByRole("heading", { name: /^(还没有交付|选择一个交付)$/ }),
	).toBeVisible();
	await capture(page, "01-home");

	await page
		.getByRole("main")
		.getByRole("button", { name: "新建交付" })
		.click();
	const newDelivery = page.getByRole("dialog", { name: "新建交付" });
	await newDelivery.getByLabel("标题").fill("写一个问候文件");
	await newDelivery
		.getByLabel("交付说明")
		.fill(`在工作目录里放一个 ${fileName}，内容是“${fileContent}”。`);
	await capture(page, "02-new-delivery-dialog");
	await newDelivery.getByRole("button", { name: "创建交付" }).click();

	await expect(page).toHaveURL(/\/d\/dlv_[0-9a-z]{16}$/);
	await expect(
		page.getByRole("heading", { level: 1, name: "写一个问候文件" }),
	).toBeVisible();
	await expect(
		page.getByRole("link", { name: /写一个问候文件/ }),
	).toHaveAttribute("aria-current", "page");
	await expect(page.getByRole("button", { name: "添加 Agent" })).toHaveCount(1);
	await expect(composer(page)).toHaveAttribute("placeholder", "写消息…");
	await expect(page.locator(".composer-frame :is(kbd, p):visible")).toHaveCount(
		0,
	);
	await expect(composer(page)).toHaveAccessibleDescription(
		/Enter 发送，Shift\+Enter 换行，@ 提及成员/,
	);
	await capture(page, "03-room-without-agent");

	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const addAgent = page.getByRole("dialog", { name: "添加 Agent" });
	await expect(addAgent.getByLabel("名称")).toHaveValue("Claude");
	await expect(addAgent.getByLabel("提及名")).toHaveValue("claude");
	await expect(addAgent.getByRole("radio", { name: "服务器" })).toBeChecked();
	await addAgent.getByLabel("模型").selectOption({ label: "Haiku 5.5" });
	await capture(page, "04-add-agent-dialog");
	await addAgent.getByRole("button", { name: "添加 Agent" }).click();
	await expect(addAgent).toBeHidden();
	await expect(
		timeline(page).getByText("Claude 加入了交付 · Haiku 5.5 · 在服务器上运行"),
	).toBeVisible();
	await expect(composer(page)).toHaveAttribute(
		"placeholder",
		"用 @claude 交办",
	);

	await expect(page.getByRole("button", { name: "发送" })).toBeDisabled();
	await composer(page).pressSequentially("@cl");
	const menu = page.getByRole("listbox", { name: "提及成员" });
	await expect(menu.getByRole("option")).toHaveText([/Claude@claudeAgent/]);
	await capture(page, "05-mention-menu");
	await composer(page).press("Enter");
	await expect(composer(page)).toHaveValue("@claude ");
	await expect(menu).toBeHidden();

	const request = `在工作目录里创建 ${fileName}，内容恰好是“${fileContent}”，不要换行。然后告诉我它有多少字节。`;
	await composer(page).pressSequentially(request);
	await composer(page).dispatchEvent("keydown", {
		key: "Enter",
		isComposing: true,
	});
	await expect(composer(page)).toHaveValue(`@claude ${request}`);
	await composer(page).press("Enter");
	await expect(composer(page)).toHaveValue("");

	const sent = timeline(page).getByRole("article").filter({ hasText: request });
	await expect(sent.locator(".mention-agent")).toHaveText("@claude");

	const group = runGroup(page);
	await expect(group).toHaveAttribute("data-state", "running");
	await expect(
		page.locator('.run[data-state="running"]:has(.step) button', {
			hasText: "停止",
		}),
	).toBeVisible({ timeout: runTimeout });
	await capture(page, "06-running");

	await expect(group).toHaveAttribute("data-state", "succeeded", {
		timeout: runTimeout,
	});
	await expect(group).toHaveAttribute("data-expanded", "false");
	const reply = timeline(page).locator('article[data-author="agent"]');
	await expect(reply).toHaveCount(1);
	await expect(reply.locator(".author")).toHaveText("Claude");
	if (!live) await expect(reply).toContainText(`${fileName}`);
	await capture(page, "07-finished");
	await expandRunGroup(group);

	const run = runCard(page);
	await expect(run).toHaveAttribute("data-state", "succeeded");
	await expect(run.locator("article")).toHaveCount(0);
	await expect(reply).toBeVisible();

	const summary = run.getByRole("button", {
		name: /^Claude 完成 · \d+ 步 · .+$/,
	});
	await expect(summary).toHaveAttribute("aria-expanded", "false");
	await expect(run.locator(".step")).toHaveCount(0);
	await expect(reply).toBeVisible();
	await expect(run.getByRole("button", { name: "停止" })).toHaveCount(0);

	await summary.click();
	await expect(run.locator('.step[data-kind="tool"]').first()).toBeVisible();
	await expect(reply).toBeVisible();
	await capture(page, "08-finished-expanded");
	await summary.click();
	await expect(run.locator(".step")).toHaveCount(0);
	await expect(reply).toBeVisible();

	await page.mouse.move(0, 0);
	await page.emulateMedia({ colorScheme: "dark" });
	await capture(page, "09-finished-dark");
	await page.setViewportSize({ width: 390, height: 844 });
	await capture(page, "10-finished-dark-narrow");
	await page.emulateMedia({ colorScheme: "light" });
	await capture(page, "11-finished-narrow");

	if (live) {
		const dataDir = process.env.PUPA_E2E_DATA_DIR;
		expect(dataDir).toBeDefined();
		const workspacesDir = join(dataDir ?? "", "workspaces");
		const dirs = existsSync(workspacesDir)
			? readdirSync(workspacesDir).filter((entry) =>
					entry.startsWith(`${idPrefix.workspace}_`),
				)
			: [];
		const target = dirs
			.map((entry) => join(workspacesDir, entry, fileName))
			.find((candidate) => existsSync(candidate));
		expect(target).toBeDefined();
		const written = readFileSync(target ?? "", "utf8");
		expect(written.trim()).toBe(fileContent);
	}
});
