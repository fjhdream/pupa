import { expect, test } from "@playwright/test";
import { paths } from "../packages/contract/src/web-api.ts";
import { createDelivery } from "./room.ts";

test("adding an agent configures that program's own flags", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "配置运行权限");
	const machine = await request.post(paths.machines, {
		data: { name: "权限测试电脑" },
	});
	expect(machine.status()).toBe(201);
	await page.setViewportSize({ width: 1280, height: 1800 });
	await page.goto(`/d/${delivery.id}`);
	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const dialog = page.getByRole("dialog", { name: "添加 Agent" });
	const permissions = dialog.getByRole("group", { name: "运行权限" });
	const settings = dialog.locator("summary", { hasText: "高级设置" });
	await expect(permissions).toBeHidden();
	await expect(settings).toContainText("远程工作桌 · 自动同步");
	await page.setViewportSize({ width: 320, height: 640 });
	await dialog.getByRole("button", { name: "管理我的机器" }).focus();
	await page.keyboard.press("Tab");
	await expect(settings).toBeFocused();
	await expect(settings).toBeInViewport();
	await expect(settings).toHaveCSS("outline-style", "solid");
	await settings.press("Enter");
	await expect(permissions).toBeVisible();
	await expect
		.poll(() =>
			dialog
				.locator(".add-agent-scroll")
				.evaluate((el) => el.scrollWidth - el.clientWidth),
		)
		.toBe(0);
	await page.setViewportSize({ width: 1280, height: 1800 });
	await expect(
		permissions.getByRole("button", { name: /权限模式/ }),
	).toHaveAccessibleDescription("--permission-mode");

	await expect(
		permissions.getByRole("button", { name: /权限模式/ }),
	).toContainText("auto");
	await expect(
		permissions.getByRole("button", { name: /权限询问/ }),
	).toContainText("none");
	await expect(permissions.getByRole("radio")).toHaveCount(0);
	await dialog.screenshot({
		path: "e2e/screenshots/permissions-collapsed.png",
	});

	const extra = permissions.getByRole("button", { name: "额外授权" });
	await extra.click();
	const domains = permissions.getByRole("textbox", { name: /--allow-domain/ });
	await domains.fill("https://example.com");
	await expect(domains).toHaveAccessibleDescription(
		/registry\.example\.com 或 \*\.example\.com/,
	);
	await expect(
		dialog.getByRole("button", { name: "添加 Agent" }),
	).toBeDisabled();
	await domains.clear();
	await expect(domains).toHaveAccessibleDescription(
		"主机名，每行一个，可用通配符。",
	);
	await extra.click();

	await permissions.getByRole("button", { name: /权限模式/ }).click();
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

	await permissions.getByRole("button", { name: /权限询问/ }).click();
	await permissions.getByRole("radio", { name: /^host/ }).check();
	await expect(dialog).toContainText("暂不可用");
	await expect(dialog).toContainText("房间暂不支持审批");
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
		"放宽的权限适用于所有成员，包括以后加入的人",
	);
	const submit = dialog.getByRole("button", { name: "添加 Agent" });
	await expect(submit).toBeDisabled();
	await settings.press("Space");
	await expect(permissions).toBeHidden();
	await expect(settings.getByText("高风险")).toBeVisible();
	await expect(
		dialog.getByText("关闭沙箱，对当前及后续成员生效"),
	).toBeVisible();
	await expect(submit).toBeDisabled();
	await page.setViewportSize({ width: 320, height: 640 });
	const review = dialog.getByRole("button", { name: "核对权限" });
	await review.press("Enter");
	const warning = permissions.getByRole("alert");
	await expect(warning).toBeFocused();
	await expect(warning).toBeInViewport();
	await expect(review).toBeHidden();
	await expect(submit).toBeDisabled();
	await page.setViewportSize({ width: 1280, height: 1800 });
	await dialog.screenshot({
		path: "e2e/screenshots/permissions-risk.png",
	});
	const risk = dialog.getByRole("checkbox", {
		name: /我了解放宽或关闭这些限制/,
	});
	await page.keyboard.press("Tab");
	await expect(risk).toBeFocused();
	await expect(risk).not.toBeChecked();
	await dialog.getByRole("radio", { name: "权限测试电脑" }).check();
	await expect(dialog.getByText(/整个 Pupa 数据库/)).toHaveCount(0);
	await risk.check();
	await settings.click();
	await dialog.getByRole("radio", { name: "服务器", exact: true }).check();
	await expect(submit).toBeDisabled();
	await settings.click();
	await expect(risk).not.toBeChecked();
	await expect(dialog.getByText(/整个 Pupa 数据库/)).toBeVisible();
	await risk.check();
	await expect(submit).toBeEnabled();
	await extra.click();
	await domains.fill("registry.example.com");
	await expect(risk).not.toBeChecked();
	await expect(submit).toBeDisabled();
	await domains.clear();
	await extra.click();
	await permissions.getByRole("radio", { name: /^plan$/ }).check();
	await expect(
		dialog.getByRole("checkbox", { name: /我了解放宽或关闭这些限制/ }),
	).toHaveCount(0);

	await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
	await expect(
		permissions.getByRole("button", { name: /权限模式/ }),
	).toHaveCount(0);
	await expect(
		permissions.getByRole("button", { name: /何时要求批准/ }),
	).toContainText("never");
	await expect(
		permissions.getByRole("button", { name: /沙箱范围/ }),
	).toContainText("workspace-write");
	await permissions.getByRole("button", { name: /沙箱范围/ }).click();
	const readOnly = permissions.getByRole("radio", { name: "read-only" });
	await readOnly.check();
	await dialog.getByRole("radio", { name: "Grok CLI", exact: true }).check();
	await expect(
		permissions.getByRole("button", { name: /是否启用沙箱/ }),
	).toHaveAttribute("aria-expanded", "false");
	await permissions.getByRole("button", { name: /跳过确认/ }).click();
	await permissions.getByRole("checkbox", { name: /--force/ }).check();
	await expect(risk).not.toBeChecked();
	await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
	await expect(readOnly).toBeChecked();
	await expect(risk).toHaveCount(0);
	await dialog.getByRole("radio", { name: "Claude Code", exact: true }).check();
	await expect(
		permissions.getByRole("button", { name: /权限模式/ }),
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
