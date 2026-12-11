import { expect, type Page, test } from "@playwright/test";
import { findLeakedSecrets } from "../packages/contract/src/diagnostics/redact.ts";
import {
	traceIdHeader,
	traceIdQuery,
} from "../packages/contract/src/version.ts";
import { accountMenu, openAccountMenu } from "./account.ts";
import { e2e } from "./contract.ts";
import { createDelivery, createRoomWithAgent, runGroup, send } from "./room.ts";

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

const readClipboard = (page: Page) =>
	page.evaluate("navigator.clipboard.readText()") as Promise<string>;

const assertValidReport = (text: string) => {
	expect(text).toContain("=== PUPA DIAGNOSTIC REPORT v1 ===");
	expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(16_384);
	expect(findLeakedSecrets(text)).toEqual([]);
};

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
}) => {
	await page.goto("/");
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
	await manualDialog.getByRole("button", { name: "关闭" }).click();
	await expect(manualDialog).toBeHidden();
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
	await copyBtn.click();
	await expect(copyBtn).toHaveText("已复制");

	const copied = await readClipboard(page);
	assertValidReport(copied);
	expect(copied).toContain("kind=sse");
	expect(copied).toContain("code=malformed_frame");
	expect(copied).toContain("[slice:sse PRIMARY]");
	expect(copied).toContain(seenTrace);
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
