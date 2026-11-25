import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const live = process.env.PUPA_VERIFY_MODE === "live";
const runTimeout = live ? 240_000 : 15_000;

test("assign work to an agent and read its reply", async ({
	page,
}, testInfo) => {
	const evidence = async (name: string) => {
		await page.screenshot({
			path: testInfo.outputPath(`${name}.png`),
			fullPage: true,
		});
		writeFileSync(
			testInfo.outputPath(`${name}.aria.yml`),
			await page.locator("body").ariaSnapshot(),
		);
	};
	const title = `验证 ${testInfo.testId.slice(0, 6)} ${Date.now()}`;

	await page.goto("/");
	await page
		.getByRole("complementary")
		.getByRole("button", { name: "新建交付" })
		.click();
	const newDelivery = page.getByRole("dialog", { name: "新建交付" });
	await newDelivery.getByLabel("标题").fill(title);
	await newDelivery.getByRole("button", { name: "创建交付" }).click();
	await expect(page).toHaveURL(/\/d\/dlv_[0-9a-z]{16}$/);
	await expect(
		page.getByRole("heading", { level: 1, name: title }),
	).toBeVisible();
	await evidence("01-room-created");

	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const addAgent = page.getByRole("dialog", { name: "添加 Agent" });
	await addAgent.getByLabel("模型").selectOption({ label: "Haiku 5.5" });
	await addAgent.getByRole("button", { name: "添加 Agent" }).click();
	const timeline = page.getByRole("log", { name: "交付动态" });
	await expect(timeline.getByText("Claude 加入了交付")).toBeVisible();

	const composer = page.getByRole("textbox", { name: "消息" });
	await composer.fill(
		"@claude 在工作目录里创建 hello.txt，内容是“你好，Pupa”。然后告诉我它有多少字节。",
	);
	await composer.press("Enter");
	await expect(composer).toHaveValue("");

	const run = page.getByRole("region", { name: /^Claude 的运行/ });
	const group = page.getByRole("region", { name: /^\d+ 个 Agent/ });
	await expect(run).toHaveAttribute("data-state", "running", {
		timeout: runTimeout,
	});
	await evidence("02-run-in-progress");

	await expect(group).toHaveAttribute("data-state", "succeeded", {
		timeout: runTimeout,
	});
	const toggle = group.getByRole("button", { name: /^\d+ 个 Agent/ });
	if ((await toggle.getAttribute("aria-expanded")) === "false") {
		await toggle.click();
	}
	await expect(run).toHaveAttribute("data-state", "succeeded");
	await expect(timeline.locator('article[data-author="agent"]')).toHaveCount(1);
	await evidence("03-reply-posted");
});
