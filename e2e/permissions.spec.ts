import { expect, test } from "@playwright/test";
import { paths } from "../packages/contract/src/web-api.ts";
import { createDelivery } from "./room.ts";

test("adding an agent configures that program's own flags", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "配置运行权限");
	await page.setViewportSize({ width: 1280, height: 1800 });
	await page.goto(`/d/${delivery.id}`);
	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const dialog = page.getByRole("dialog", { name: "添加 Agent" });
	const permissions = dialog.getByRole("group", { name: "运行权限" });

	await expect(
		permissions.getByRole("button", { name: /--permission-mode/ }),
	).toContainText("auto");
	await expect(
		permissions.getByRole("button", { name: /--permission-prompts/ }),
	).toContainText("none");
	await expect(permissions.getByRole("radio")).toHaveCount(0);
	await dialog.screenshot({
		path: "e2e/screenshots/permissions-collapsed.png",
	});

	await permissions.getByRole("button", { name: /--permission-mode/ }).click();
	await expect(permissions.getByRole("radio", { name: /^auto/ })).toBeVisible();
	await expect(
		permissions.getByRole("radio", { name: /^plan$/ }),
	).toBeVisible();
	await expect(permissions.getByRole("radio", { name: /^none/ })).toHaveCount(
		0,
	);
	await dialog.screenshot({
		path: "e2e/screenshots/permissions-one-row.png",
	});

	await permissions
		.getByRole("button", { name: /--permission-prompts/ })
		.click();
	await permissions.getByRole("radio", { name: /^host/ }).check();
	await expect(dialog).toContainText("这是新能力，不是今天已经存在的开关");
	await expect(dialog).toContainText("群里目前没有审批入口");
	await expect(
		dialog.getByRole("button", { name: "添加 Agent" }),
	).toBeDisabled();
	await dialog.screenshot({
		path: "e2e/screenshots/permissions-new-capability.png",
	});
	await permissions.getByRole("radio", { name: /^none/ }).check();

	await permissions.getByRole("radio", { name: /bypassPermissions/ }).check();
	await expect(dialog).toContainText("这是高风险选项");
	await expect(dialog).toContainText("每次运行都关掉 Pupa 的沙箱");
	await expect(dialog).toContainText("工作目录以外的路径");
	await expect(dialog).toContainText("没有沙箱的 shell");
	await expect(dialog).toContainText("其他 Agent 的限制就不能保证");
	await expect(dialog).toContainText("整个 Pupa 数据库");
	await expect(dialog).toContainText("每一个交付");
	await expect(dialog).not.toContainText("这一次运行");
	await expect(dialog).not.toContainText("请管理员新建一个交付");
	await expect(dialog).not.toContainText("文件工具仍然只能用工作目录");
	await expect(dialog).not.toContainText("安全检查会被跳过");
	await expect(dialog).toContainText(
		"会影响到这个交付里所有能 @ 这个 Agent 的人，包括以后加入的人",
	);
	const submit = dialog.getByRole("button", { name: "添加 Agent" });
	await expect(submit).toBeDisabled();
	await dialog.screenshot({
		path: "e2e/screenshots/permissions-risk.png",
	});
	await dialog
		.getByRole("checkbox", { name: /我了解放宽或关闭这些限制/ })
		.check();
	await expect(submit).toBeEnabled();
	await permissions.getByRole("radio", { name: /^plan$/ }).check();
	await expect(
		dialog.getByRole("checkbox", { name: /我了解放宽或关闭这些限制/ }),
	).toHaveCount(0);

	await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
	await expect(
		permissions.getByRole("button", { name: /--permission-mode/ }),
	).toHaveCount(0);
	await expect(
		permissions.getByRole("button", { name: /--ask-for-approval/ }),
	).toContainText("never");
	await expect(
		permissions.getByRole("button", { name: /^--sandbox/ }),
	).toContainText("workspace-write");
	await dialog.getByRole("radio", { name: "Claude Code", exact: true }).check();
	await expect(
		permissions.getByRole("button", { name: /--permission-mode/ }),
	).toContainText("plan");

	const sent = page.waitForRequest(
		(call) => call.method() === "POST" && call.url().includes("/agents"),
	);
	await submit.click();
	const body = (await sent).postDataJSON() as {
		permissions: {
			permissionMode: string;
			permissionPrompts: string;
			allowRead: string[];
			allowDomains: string[];
			allowEnv: string[];
		};
		acceptsRisk?: boolean;
	};
	expect(body.permissions).toEqual({
		permissionMode: "plan",
		permissionPrompts: "none",
		allowRead: [],
		allowDomains: [],
		allowEnv: [],
	});
	expect(body.acceptsRisk).toBeUndefined();
	await expect(dialog).toBeHidden();

	const refused = await request.post(paths.agents(delivery.id), {
		data: {
			handle: "loose",
			displayName: "Loose",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: { permissionMode: "bypassPermissions" },
		},
	});
	expect(refused.status()).toBe(400);

	const confirmed = await request.post(paths.agents(delivery.id), {
		data: {
			handle: "loose",
			displayName: "Loose",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: { permissionMode: "bypassPermissions" },
			acceptsRisk: true,
		},
	});
	expect(confirmed.status()).toBe(201);
});
