import type { Page } from "@playwright/test";
import { findLeakedSecrets } from "../packages/contract/src/diagnostics/redact.ts";
import {
	traceIdHeader,
	traceIdQuery,
} from "../packages/contract/src/version.ts";
import { accountMenu, accountRegion, openAccountMenu } from "./account.ts";
import { e2e } from "./contract.ts";
import { expect, test } from "./people.ts";
import { createDelivery, createRoomWithAgent, runGroup, send } from "./room.ts";

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

const readClipboard = (page: Page) =>
	page.evaluate("navigator.clipboard.readText()") as Promise<string>;

const assertValidReport = (text: string) => {
	expect(text).toContain("=== PUPA DIAGNOSTIC REPORT v1 ===");
	expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(16_384);
	expect(findLeakedSecrets(text)).toEqual([]);
};

test("account menu hides copy diagnostics when healthy and survives async capture on silent errors", async ({
	page,
	request,
}) => {
	const healthy = await createDelivery(request, "正常状态诊断隐藏");
	await page.goto(`/d/${healthy.id}`);
	await openAccountMenu(page);
	await expect(
		accountMenu(page).locator('button[data-diag-copy="menu"]'),
	).toHaveCount(0);
	await page.keyboard.press("Escape");

	const failing = await createDelivery(request, "异步采集诊断保留");
	const asyncTrace = "trc_e2easyncmenu503";
	let failedOnce = false;
	await page.route(
		`**/api/deliveries/${failing.id}/agent-readiness`,
		async (route) => {
			if (failedOnce) {
				await route.continue();
				return;
			}
			failedOnce = true;
			await route.fulfill({
				status: 503,
				contentType: "application/json",
				headers: { [traceIdHeader]: asyncTrace },
				body: JSON.stringify({
					error: { code: "internal", message: "Delayed readiness failure" },
				}),
			});
		},
	);
	await page.goto(`/d/${failing.id}`);
	await page.evaluate(`(() => {
		window.pupaDesktopDiag = {
			getDesktopDiagnostics: async () => {
				await new Promise((resolve) => setTimeout(resolve, 150));
				return { shellEnvMode: "inherited" };
			},
		};
	})()`);

	await openAccountMenu(page);
	const copyBtn = accountMenu(page).locator('button[data-diag-copy="menu"]');
	await expect(copyBtn).toBeVisible();
	await expect(copyBtn).toHaveAttribute("data-silent-alert", "true");

	await copyBtn.click();
	await expect(copyBtn).toHaveText("已复制");
	await expect(copyBtn).not.toHaveAttribute("data-silent-alert", "true");

	const copied = await readClipboard(page);
	assertValidReport(copied);
	expect(copied).toContain(asyncTrace);

	await expect(copyBtn).toHaveCount(0, { timeout: 5000 });
});

test("silent background failure lights the account menu dot, copies redacted diagnostics, and clears the dot", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "静默诊断测试");
	const silentTrace = "trc_e2esilent5030001";
	await page.route("**/api/deliveries/*/agent-readiness", async (route) => {
		await route.fulfill({
			status: 503,
			contentType: "application/json",
			headers: { [traceIdHeader]: silentTrace },
			body: JSON.stringify({
				error: { code: "internal", message: "Readiness store unavailable" },
			}),
		});
	});

	await page.goto(`/d/${delivery.id}`);
	await openAccountMenu(page);
	const menu = accountMenu(page);
	const copyBtn = menu.locator('button[data-diag-copy="menu"]');
	await expect(copyBtn).toBeVisible();
	await expect(copyBtn).toHaveAttribute("data-silent-alert", "true");

	await copyBtn.click();
	await expect(copyBtn).toHaveText("已复制");
	await expect(copyBtn).not.toHaveAttribute("data-silent-alert", "true");

	const copied = await readClipboard(page);
	assertValidReport(copied);
	expect(copied).toContain(silentTrace);
});

test("denied clipboard falls back to execCommand and then to ManualCopyDialog when both fail", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "剪贴板降级诊断");
	await page.route("**/api/deliveries/*/agent-readiness", async (route) => {
		await route.fulfill({
			status: 503,
			contentType: "application/json",
			body: JSON.stringify({
				error: { code: "internal", message: "Readiness store unavailable" },
			}),
		});
	});
	await page.goto(`/d/${delivery.id}`);
	await page.evaluate(`(() => {
		navigator.clipboard.writeText = () =>
			Promise.reject(new DOMException("Write permission denied.", "NotAllowedError"));
	})()`);
	await openAccountMenu(page);
	const copyBtn = accountMenu(page).locator('button[data-diag-copy="menu"]');
	await copyBtn.click();
	await expect(copyBtn).toHaveText("已复制");
	assertValidReport(await readClipboard(page));

	await page.evaluate(`(() => {
		document.execCommand = () => false;
	})()`);
	await openAccountMenu(page);
	await copyBtn.click();
	const manualDialog = page.getByRole("dialog", { name: "手动复制诊断信息" });
	await expect(manualDialog).toBeVisible();
	const reportText = await manualDialog
		.getByRole("textbox", { name: "脱敏诊断报告" })
		.inputValue();
	assertValidReport(reportText);
	await expect(copyBtn).toBeHidden();
	await expect(manualDialog.getByRole("textbox")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(manualDialog).toBeHidden();
	await expect(page.locator(".account-trigger")).toBeFocused();
});

test("malformed SSE frame sends ?trace=, shows broken banner copy button, and copies aligned traceId", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "畸形帧诊断");
	let seenTrace = "";
	await page.route(
		`**/api/deliveries/${delivery.id}/events*`,
		async (route) => {
			const url = new URL(route.request().url());
			seenTrace = url.searchParams.get(traceIdQuery) ?? "";
			await route.fulfill({
				status: 200,
				contentType: "text/event-stream",
				body: "data: not-valid-json\n\n",
			});
		},
	);

	await page.goto(`/d/${delivery.id}`);
	const banner = page.locator('.banner[data-connection="broken"]');
	await expect(banner).toBeVisible();
	expect(seenTrace).toMatch(/^trc_[0-9A-Za-z_-]{12,32}$/);

	const copyBtn = banner.locator('button[data-diag-copy="banner"]');
	await expect(copyBtn).toBeVisible();

	await openAccountMenu(page);
	await expect(
		accountMenu(page).locator('button[data-diag-copy="menu"]'),
	).toHaveCount(0);
	await page.keyboard.press("Escape");

	await copyBtn.click();
	await expect(copyBtn).toHaveText("已复制");

	const copied = await readClipboard(page);
	assertValidReport(copied);
	expect(copied).toContain("kind=sse");
	expect(copied).toContain("code=malformed_frame");
	expect(copied).toContain("[slice:sse PRIMARY]");
	expect(copied).toContain(seenTrace);
});

test("a server that accepts a connection but never answers can be retried in place", async ({
	page,
}) => {
	await page.route("**/api/session", () => {}, { times: 1 });
	await page.goto("/");
	const error = page.getByRole("region", { name: "连不上 Pupa" });
	await expect(error).toBeVisible({ timeout: 15_000 });
	await error.getByRole("button", { name: "重试" }).click();
	await expect(accountRegion(page)).toBeVisible();
});

test("unreachable session page offers copy diagnostics with server traceId", async ({
	page,
}) => {
	const sessionTrace = "trc_e2esession503001";
	await page.route("**/api/session", async (route) => {
		await route.fulfill({
			status: 503,
			contentType: "application/json",
			headers: { [traceIdHeader]: sessionTrace },
			body: JSON.stringify({
				error: { code: "internal", message: "Database unreachable" },
			}),
		});
	});

	await page.goto("/");
	const region = page.getByRole("region", { name: "连不上 Pupa" });
	await expect(region).toBeVisible();
	const copyBtn = region.locator('button[data-diag-copy="inline"]');
	await expect(copyBtn).toBeVisible();
	await copyBtn.click();
	await expect(copyBtn).toHaveText("已复制");

	const copied = await readClipboard(page);
	assertValidReport(copied);
	expect(copied).toContain(sessionTrace);
	expect(copied).toContain("http=503");
});

test("failed run conclusion renders inline copy diagnostics with deliveryId and runId", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "失败运行诊断");
	await page.goto(`/d/${delivery.id}`);
	await send(page, `@claude ${e2e.failTrigger} 触发失败`);

	await expect(runGroup(page).first()).toHaveAttribute("data-state", "failed");
	const conclusion = page.locator(".run-conclusion").first();
	const copyBtn = conclusion.locator('button[data-diag-copy="inline"]');
	await expect(copyBtn).toBeVisible();
	await copyBtn.click();
	await expect(copyBtn).toHaveText("已复制");

	const copied = await readClipboard(page);
	assertValidReport(copied);
	expect(copied).toContain(`deliveryId=${delivery.id}`);
	expect(copied).toMatch(/runId=run_[0-9a-z]{16}/);
});

test("F4 workspace sync failure shows inline copy diagnostics with workspaces primary slice and echoed traceId", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "工作区同步诊断");
	const wsTrace = "trc_e2eworkspace4091";
	await page.route(
		`**/api/deliveries/${delivery.id}/workspaces/*/sync`,
		async (route) => {
			await route.fulfill({
				status: 409,
				contentType: "application/json",
				headers: { [traceIdHeader]: wsTrace },
				body: JSON.stringify({
					error: {
						code: "invalid_request",
						message: "Workspace manifest conflict",
					},
				}),
			});
		},
	);

	await page.goto(`/d/${delivery.id}`);
	const membersDialog = page.getByRole("dialog", { name: "成员" });
	if (!(await membersDialog.isVisible())) {
		await page.getByRole("button", { name: /^成员（/ }).click();
		await expect(membersDialog).toBeVisible();
	}

	const agentRow = membersDialog
		.getByRole("list", { name: "成员" })
		.getByRole("listitem")
		.filter({ hasText: "@claude" });
	await agentRow.getByRole("button", { name: /^工作区与同步/ }).click();
	await agentRow.getByRole("button", { name: "推送" }).click();

	const feedback = agentRow.locator('.workspace-feedback[data-tone="error"]');
	await expect(feedback).toBeVisible();
	const copyBtn = feedback.locator('button[data-diag-copy="inline"]');
	await expect(copyBtn).toBeVisible();
	await copyBtn.click();
	await expect(copyBtn).toHaveText("已复制");

	const copied = await readClipboard(page);
	assertValidReport(copied);
	expect(copied).toContain("[slice:workspaces PRIMARY]");
	expect(copied).toContain(wsTrace);
	expect(copied).toContain("http=409");
	expect(copied).toContain(`deliveryId=${delivery.id}`);
});

test("signing out and signing into another account without reload clears previous account diagnostics", async ({
	request,
	people,
}) => {
	const deliveryA = await createDelivery(request, "账号切换隔离A");
	const deliveryB = await createDelivery(request, "账号切换隔离B");
	const alice = await people.join(deliveryA, "Diag Alice");
	const bob = await people.join(deliveryB, "Diag Bob");
	await alice.page
		.context()
		.grantPermissions(["clipboard-read", "clipboard-write"]);

	const silentTrace = "trc_e2eacctswitch503";
	await alice.page.route(
		`**/api/deliveries/${deliveryA.id}/agent-readiness`,
		async (route) => {
			await route.fulfill({
				status: 503,
				contentType: "application/json",
				headers: { [traceIdHeader]: silentTrace },
				body: JSON.stringify({
					error: { code: "internal", message: "Alice readiness fault" },
				}),
			});
		},
	);

	await alice.page.goto(`/d/${deliveryA.id}`);
	await openAccountMenu(alice.page);
	const aliceCopy = accountMenu(alice.page).locator(
		'button[data-diag-copy="menu"]',
	);
	await expect(aliceCopy).toHaveAttribute("data-silent-alert", "true");

	await accountMenu(alice.page)
		.getByRole("button", { name: "退出登录" })
		.click();
	await expect(alice.page.getByRole("region", { name: "登录" })).toBeVisible();

	await alice.page.getByLabel("邮箱").fill(bob.email);
	await alice.page.getByLabel("密码").fill(e2e.password);
	await alice.page.getByRole("button", { name: "登录", exact: true }).click();
	await expect(
		alice.page.getByRole("region", { name: "当前账号" }),
	).toContainText(bob.name);

	await openAccountMenu(alice.page);
	const bobCopy = accountMenu(alice.page).locator(
		'button[data-diag-copy="menu"]',
	);
	await expect(bobCopy).toHaveCount(0);

	await alice.page.route(
		`**/api/deliveries/${deliveryB.id}/agent-readiness`,
		async (route) => {
			await route.fulfill({
				status: 503,
				contentType: "application/json",
				body: JSON.stringify({
					error: { code: "internal", message: "Bob readiness fault" },
				}),
			});
		},
	);
	await alice.page.goto(`/d/${deliveryB.id}`);
	await openAccountMenu(alice.page);
	await expect(bobCopy).toHaveAttribute("data-silent-alert", "true");
	await bobCopy.click();
	await expect(bobCopy).toHaveText("已复制");

	const copied = await readClipboard(alice.page);
	assertValidReport(copied);
	expect(copied).toContain("Bob readiness fault");
	expect(copied).not.toContain(silentTrace);
	expect(copied).not.toContain(deliveryA.id);
	expect(copied).not.toContain("Alice readiness fault");
});
