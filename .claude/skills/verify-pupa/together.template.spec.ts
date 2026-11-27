import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const live = process.env.PUPA_VERIFY_MODE === "live";
const runTimeout = live ? 240_000 : 15_000;
const signedOut = { cookies: [], origins: [] };

const startMachine = (token: string) =>
	execFileSync(
		process.execPath,
		[
			".claude/skills/verify-pupa/scripts/pupa-verify.ts",
			"machine",
			`--run=${process.env.PUPA_VERIFY_RUN}`,
		],
		{ input: `${token}\n`, encoding: "utf8" },
	);

test("invite a second person who runs an agent on their own machine", async ({
	page,
	browser,
}, testInfo) => {
	const evidence = async (who: Page, name: string) => {
		await who.screenshot({
			path: testInfo.outputPath(`${name}.png`),
			fullPage: true,
		});
		writeFileSync(
			testInfo.outputPath(`${name}.aria.yml`),
			await who.locator("body").ariaSnapshot(),
		);
	};
	const stamp = `${testInfo.testId.slice(0, 6)} ${Date.now()}`;
	const title = `一起验证 ${stamp}`;
	const benEmail = `ben.${Date.now()}@example.com`;
	const agentName = live ? "Ben 的 Claude" : "Ben 的 Codex";
	const handle = live ? "ben-claude" : "ben-codex";

	await page.goto("/");
	await page
		.getByRole("complementary")
		.getByRole("button", { name: "新建交付" })
		.click();
	const newDelivery = page.getByRole("dialog", { name: "新建交付" });
	await newDelivery.getByLabel("标题").fill(title);
	await newDelivery.getByRole("button", { name: "创建交付" }).click();
	await expect(
		page.getByRole("heading", { level: 1, name: title }),
	).toBeVisible();

	await page.getByRole("button", { name: "邀请成员" }).click();
	const invite = page.getByRole("dialog", { name: "邀请成员" });
	await invite.getByLabel("邮箱").fill(benEmail);
	await invite.getByRole("button", { name: "生成邀请链接" }).click();
	const link = await invite
		.getByRole("textbox", { name: "邀请链接" })
		.inputValue();
	await evidence(page, "01-invite-link");
	await invite.getByRole("button", { name: "完成" }).click();

	const benContext = await browser.newContext({ storageState: signedOut });
	const ben = await benContext.newPage();
	await ben.goto(link);
	await expect(
		ben.getByRole("region", { name: `加入「${title}」` }),
	).toBeVisible();
	await ben.getByLabel("名字", { exact: true }).fill("Ben");
	await ben.getByLabel("密码", { exact: true }).fill("ben-password");
	await ben.getByRole("button", { name: "创建账号并加入" }).click();
	await expect(
		ben.getByRole("heading", { level: 1, name: title }),
	).toBeVisible();
	await expect(
		page.getByRole("log", { name: "交付动态" }).getByText("Ben 加入了交付"),
	).toBeVisible();
	await evidence(ben, "02-ben-joined");

	await ben
		.getByRole("region", { name: "当前账号" })
		.getByRole("button")
		.click();
	await ben
		.getByRole("region", { name: "当前账号" })
		.getByRole("button", { name: "我的机器" })
		.click();
	const machines = ben.getByRole("dialog", { name: "我的机器" });
	await machines.getByLabel("机器名称").fill("Ben 的笔记本");
	await machines.getByRole("button", { name: "添加机器" }).click();
	startMachine(
		await machines.getByRole("textbox", { name: "令牌" }).inputValue(),
	);
	await expect(
		machines.getByRole("listitem").filter({ hasText: "Ben 的笔记本" }),
	).toContainText("在线");
	await evidence(ben, "03-machine-online");
	await machines.getByRole("button", { name: "完成" }).click();

	await ben
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const addAgent = ben.getByRole("dialog", { name: "添加 Agent" });
	// A scripted machine's `claude` only answers the probe, so a scripted run uses Codex.
	await addAgent
		.getByRole("radio", { name: live ? "Claude Code" : "Codex", exact: true })
		.check();
	await addAgent.getByLabel("名称").fill(agentName);
	if (live) {
		await addAgent.getByLabel("模型").selectOption({ label: "Haiku 5.5" });
	}
	await addAgent.getByRole("radio", { name: "Ben 的笔记本" }).check();
	await addAgent
		.getByRole("checkbox", {
			name: "我同意交付里的所有人让它在「Ben 的笔记本」上运行命令",
		})
		.check();
	await addAgent.getByRole("button", { name: "添加 Agent" }).click();
	await expect(addAgent).toBeHidden();

	const composer = ben.getByRole("textbox", { name: "消息" });
	await composer.fill(`@${handle} 看一下项目目录`);
	await composer.press("Enter");
	for (const viewer of [ben, page]) {
		const group = viewer.getByRole("region", { name: /^\d+ 个 Agent/ });
		await expect(group).toHaveAttribute("data-state", "succeeded", {
			timeout: runTimeout,
		});
		const toggle = group.getByRole("button", { name: /^\d+ 个 Agent/ });
		if ((await toggle.getAttribute("aria-expanded")) === "false") {
			await toggle.click();
		}
		const run = viewer.getByRole("region", { name: `${agentName} 的运行` });
		await expect(run).toHaveAttribute("data-state", "succeeded");
		const replies = viewer
			.getByRole("log", { name: "交付动态" })
			.locator('article[data-author="agent"]');
		await expect(replies).toHaveCount(1);
		if (!live) {
			await expect(replies).toContainText("from-codex.md");
		}
	}
	await evidence(page, "04-operator-sees-the-reply");
	await evidence(ben, "05-ben-sees-the-reply");
	await benContext.close();
});
