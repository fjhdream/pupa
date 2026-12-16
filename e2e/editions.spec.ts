import { expect, type Page, test } from "@playwright/test";
import { paths, UploadedArtifact } from "../packages/contract/src/web-api.ts";
import { artifactNameHeader } from "../packages/contract/src/workspaces.ts";
import { e2e } from "./contract.ts";
import { createDelivery, send, timeline } from "./room.ts";

function sidebarStatus(page: Page, status: "working" | "review" | "final") {
	return page
		.getByRole("navigation", { name: "交付", exact: true })
		.locator(`[data-review="${status}"] [aria-current="page"]`);
}

function headerStatus(page: Page) {
	return page.locator(".room-header .room-status");
}

function colophonToggle(page: Page) {
	return page.getByRole("button", { name: "交付印本", exact: true });
}

function colophonAside(page: Page) {
	return page.getByRole("complementary", { name: /交付印本/ });
}

async function ensureFilesPanelOpen(page: Page) {
	const files = page.getByRole("region", { name: "房间产物" });
	const toggle = files.getByRole("button", { name: /交付文件/ });
	if ((await toggle.getAttribute("aria-expanded")) !== "true") {
		await toggle.click();
	}
	return files;
}

test("register PR and check with zero files, finalize Edition 1, keep 已定稿 across follow-up chat and reload", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "版次交付联调");
	await page.goto(`/d/${delivery.id}`);
	await expect(sidebarStatus(page, "working")).toHaveText(delivery.title);

	const files = await ensureFilesPanelOpen(page);
	await files.getByRole("button", { name: "登记交付物" }).click();
	const registerDialog = page.getByRole("dialog", { name: "登记交付物" });
	await registerDialog
		.getByLabel("链接（可选）")
		.fill("https://github.com/org/pupa/pull/418");
	await expect(registerDialog.getByLabel("仓库")).toHaveValue("org/pupa");
	await expect(registerDialog.getByLabel("分支或引用")).toHaveValue("pr-418");
	await expect(registerDialog.getByLabel("PR 编号（可选）")).toHaveValue("418");
	await expect(registerDialog.getByLabel("名称")).toHaveValue(
		"PR #418 · org/pupa",
	);
	await registerDialog
		.getByRole("button", { name: "登记", exact: true })
		.click();
	await expect(registerDialog).not.toBeAttached();
	await expect(
		files.getByRole("button", { name: "预览 PR #418 · org/pupa v1" }),
	).toBeVisible();

	await files.getByRole("button", { name: "登记交付物" }).click();
	await registerDialog.getByRole("radio", { name: "验证记录" }).check();
	await registerDialog.getByLabel("验证命令").fill("pnpm test");
	const passed = registerDialog.getByRole("radio", { name: "通过" });
	await expect(passed).not.toBeChecked();
	await passed.check();
	await registerDialog.getByLabel("结果摘要").fill("128/128 passed");
	await registerDialog.getByLabel("名称").fill("单元测试");
	await registerDialog
		.getByRole("button", { name: "登记", exact: true })
		.click();
	await expect(registerDialog).not.toBeAttached();
	await expect(
		files.getByRole("button", { name: "预览 单元测试 v1" }),
	).toBeVisible();

	await expect(sidebarStatus(page, "review")).toHaveText(delivery.title);
	await expect(headerStatus(page)).toHaveText("待确认");

	await page.getByRole("button", { name: "讨论", exact: true }).click();
	const prCard = timeline(page).getByRole("article", {
		name: "产物 PR #418 · org/pupa",
	});
	await expect(prCard).toBeVisible();
	await expect(
		prCard.getByRole("link", { name: "打开 PR #418 · org/pupa" }),
	).toHaveAttribute("href", "https://github.com/org/pupa/pull/418");
	await expect(prCard.getByRole("link", { name: /下载/ })).toHaveCount(0);

	const checkCard = timeline(page).getByRole("article", {
		name: "产物 单元测试",
	});
	await expect(checkCard).toBeVisible();
	await expect(checkCard).toContainText("128/128 passed");
	await expect(checkCard.getByRole("link", { name: /下载/ })).toHaveCount(0);

	await colophonToggle(page).click();
	const colophon = colophonAside(page);
	await expect(colophon).toBeVisible();
	await expect(
		colophon.getByRole("button", { name: "查看 PR #418 · org/pupa v1" }),
	).toBeVisible();
	await expect(
		colophon.getByRole("button", { name: "查看 单元测试 v1" }),
	).toBeVisible();

	const contrib = colophon.getByRole("region", { name: "贡献溯源" });
	await expect(contrib.locator("dt")).toHaveText(["发起", "产出"]);
	await expect(contrib).toContainText(e2e.ana.displayName);
	await expect(contrib).toContainText("2 份");

	const summary = "PR #418 与单元测试已核对";
	await colophon.getByLabel("交付摘要").fill(summary);
	await colophon.getByRole("button", { name: "定稿盖章" }).click();

	await expect(headerStatus(page)).toHaveText("已定稿 · 第 1 版");
	await expect(sidebarStatus(page, "final")).toHaveText(delivery.title);
	await expect(colophon.locator(".proof-stamp")).toHaveText("定稿");
	await expect(colophon.getByRole("status")).toContainText(
		`${e2e.ana.displayName} 已定稿第 1 版`,
	);
	await expect(contrib.locator("dt")).toHaveText(["发起", "产出", "定稿"]);

	const milestone = timeline(page).getByRole("button", {
		name: /第 1 版定稿/,
	});
	await expect(milestone).toBeVisible();
	await expect(milestone).toContainText("2 项交付物");
	await expect(milestone).toContainText(summary);

	await send(page, "线上观察一小时指标平稳");
	await expect(timeline(page)).toContainText("线上观察一小时指标平稳");
	await expect(headerStatus(page)).toHaveText("已定稿 · 第 1 版");
	await expect(sidebarStatus(page, "final")).toHaveText(delivery.title);

	await page.reload();
	await expect(headerStatus(page)).toHaveText("已定稿 · 第 1 版");
	await expect(sidebarStatus(page, "final")).toHaveText(delivery.title);
	await timeline(page)
		.getByRole("button", { name: /第 1 版定稿/ })
		.click();
	await expect(colophon).toBeVisible();
	await expect(colophon.locator(".proof-stamp")).toHaveText("定稿");
	await expect(colophon.locator(".colophon-summary-text")).toHaveText(summary);
	await expect(colophon.locator(".proof-foot")).toContainText(
		"第 1 版 · 2 项交付物",
	);
	await expect(
		colophon.getByRole("region", { name: "贡献溯源" }).locator("dt"),
	).toHaveText(["发起", "产出", "定稿"]);
});

test("verification requires a result and keeps failure in the manifest and sealed edition", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "验证失败留档");
	await page.goto(`/d/${delivery.id}`);
	const files = await ensureFilesPanelOpen(page);
	await files.getByRole("button", { name: "登记交付物" }).click();
	const form = page.getByRole("dialog", { name: "登记交付物" });
	await form.getByRole("radio", { name: "验证记录" }).check();
	await form.getByLabel("验证命令").fill("pnpm test");
	await form.getByLabel("结果摘要").fill("128 项中有 1 项失败");
	await form.getByLabel("名称").fill("单元测试");
	const failed = form.getByRole("radio", { name: "失败" });
	await expect(failed).not.toBeChecked();
	const register = form.getByRole("button", { name: "登记", exact: true });
	await register.click();
	await expect(form.getByRole("radio", { name: "通过" })).toBeFocused();
	await failed.check();
	await register.click();
	const row = files.getByRole("button", { name: "预览 单元测试 v1" });
	await expect(row).toContainText("失败 · pnpm test");
	await row.click();
	const proof = page.getByRole("complementary", { name: /文件预览/ });
	await expect(proof).toContainText("验证失败");
	await proof.getByRole("button", { name: "打开交付印本" }).click();
	const colophon = colophonAside(page);
	const item = colophon.getByRole("button", { name: "查看 单元测试 v1" });
	await expect(item).toContainText("失败 · pnpm test");
	await colophon.getByRole("button", { name: "定稿盖章" }).click();
	await expect(colophon.locator(".proof-stamp")).toHaveText("定稿");
	await expect(item).toContainText("失败 · pnpm test");
	await expect(item).toContainText("128 项中有 1 项失败");
});

test("edition v1 to v2 revision lifecycle and read-only historical edition switcher", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "版次修订回看");
	await page.goto(`/d/${delivery.id}`);

	const files = await ensureFilesPanelOpen(page);
	await files.getByRole("button", { name: "登记交付物" }).click();
	const registerDialog = page.getByRole("dialog", { name: "登记交付物" });
	await registerDialog.getByRole("radio", { name: "外部链接" }).check();
	await registerDialog
		.getByLabel("链接地址")
		.fill("https://staging.pupa.app/pr-418");
	await expect(registerDialog.getByLabel("类别")).toHaveValue("deploy");
	await expect(registerDialog.getByLabel("名称")).toHaveValue(
		"staging.pupa.app · pr-418",
	);
	await registerDialog
		.getByRole("button", { name: "登记", exact: true })
		.click();
	await expect(registerDialog).not.toBeAttached();

	await page.getByRole("button", { name: "讨论", exact: true }).click();
	await colophonToggle(page).click();
	const colophon = colophonAside(page);
	await colophon.getByLabel("交付摘要").fill("初版预发环境");
	await colophon.getByRole("button", { name: "定稿盖章" }).click();
	await expect(headerStatus(page)).toHaveText("已定稿 · 第 1 版");
	await expect(colophon.locator(".proof-stamp")).toHaveText("定稿");
	await colophon.getByRole("button", { name: "关闭印本" }).click();
	await expect(colophon).not.toBeAttached();

	await ensureFilesPanelOpen(page);
	await files.getByRole("button", { name: "登记交付物" }).click();
	await registerDialog.getByRole("radio", { name: "决策结论" }).check();
	await registerDialog
		.getByLabel("结论内容")
		.fill("灰度 10% 观察 24 小时后全量发布");
	await registerDialog.getByLabel("名称").fill("灰度放量结论");
	await registerDialog
		.getByRole("button", { name: "登记", exact: true })
		.click();
	await expect(registerDialog).not.toBeAttached();

	await expect(sidebarStatus(page, "review")).toHaveText(delivery.title);
	await expect(headerStatus(page)).toHaveText("待确认");

	await page.getByRole("button", { name: "讨论", exact: true }).click();
	await colophonToggle(page).click();
	await expect(colophon).toBeVisible();
	await expect(colophon.locator(".colophon-manifest-item")).toHaveCount(2);

	const editionSelect = colophon.getByLabel("选择定稿版次");
	await expect(editionSelect).toHaveValue("");
	await expect(editionSelect.locator("option").first()).toHaveText(
		"当前草稿（第 2 版）",
	);

	await editionSelect.selectOption({ index: 1 });
	await expect(colophon.locator(".proof-stamp")).toHaveText("定稿");
	await expect(colophon.locator(".colophon-manifest-item")).toHaveCount(1);
	await expect(
		colophon.getByRole("button", {
			name: "查看 staging.pupa.app · pr-418 v1",
		}),
	).toBeVisible();
	await expect(
		colophon.getByRole("button", { name: "查看 灰度放量结论 v1" }),
	).toHaveCount(0);
	await expect(colophon.locator(".colophon-summary-text")).toHaveText(
		"初版预发环境",
	);
	await expect(colophon.getByRole("button", { name: "定稿盖章" })).toHaveCount(
		0,
	);
	await expect(colophon.locator('input[type="checkbox"]')).toHaveCount(0);

	await editionSelect.selectOption("");
	await expect(colophon.locator(".colophon-manifest-item")).toHaveCount(2);
	await colophon.getByLabel("交付摘要").fill("补充灰度放量结论");
	await colophon.getByRole("button", { name: "定稿盖章" }).click();

	const finalizeConfirm = page.getByRole("dialog", { name: "定稿第 2 版？" });
	await expect(finalizeConfirm).toContainText("第 1 版");
	await expect(finalizeConfirm).toContainText("第 2 版");
	await expect(finalizeConfirm).toContainText("将锁定 2 项交付物快照");
	await expect(
		finalizeConfirm.getByRole("button", { name: "取消" }),
	).toBeFocused();
	await finalizeConfirm.getByRole("button", { name: "取消" }).click();
	await expect(finalizeConfirm).not.toBeAttached();
	await expect(headerStatus(page)).toHaveText("待确认");

	await colophon.getByRole("button", { name: "定稿盖章" }).click();
	await finalizeConfirm.getByRole("button", { name: "定稿第 2 版" }).click();
	await expect(headerStatus(page)).toHaveText("已定稿 · 第 2 版");
	await expect(sidebarStatus(page, "final")).toHaveText(delivery.title);
	await expect(colophon.locator(".proof-stamp")).toHaveText("定稿");
	await expect(colophon.locator(".proof-foot")).toContainText(
		"第 2 版 · 2 项交付物",
	);
	await expect(colophon.locator(".proof-foot")).toContainText("基于第 1 版");

	await colophon.getByRole("button", { name: "发起修订" }).click();
	const reopenDialog = page.getByRole("dialog", { name: "发起新一轮修订？" });
	await expect(reopenDialog).toContainText("第 2 版印本将永久保留");
	await reopenDialog.getByLabel("修订说明（可选）").fill("补充回滚预案");
	await reopenDialog.getByRole("button", { name: "确认发起修订" }).click();
	await expect(reopenDialog).not.toBeAttached();

	await expect(sidebarStatus(page, "review")).toHaveText(delivery.title);
	await expect(headerStatus(page)).toHaveText("待确认");
	await expect(timeline(page)).toContainText(
		"基于第 2 版发起了修订：补充回滚预案",
	);
	await expect(editionSelect.locator("option").first()).toHaveText(
		"当前草稿（第 3 版）",
	);
	await editionSelect.selectOption({ index: 1 });
	await expect(colophon.locator(".proof-stamp")).toHaveText("定稿");
	await expect(colophon.locator(".proof-foot")).toContainText("基于第 1 版");
});

test("zero-file pure discussion delivery can request review and finalize directly", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "纯讨论拍板");
	await page.goto(`/d/${delivery.id}`);
	await expect(sidebarStatus(page, "working")).toHaveText(delivery.title);

	await send(page, "确认下周二停窗维护，无需额外代码变更。");
	await expect(timeline(page)).toContainText(
		"确认下周二停窗维护，无需额外代码变更。",
	);
	await expect(sidebarStatus(page, "working")).toHaveText(delivery.title);

	await colophonToggle(page).click();
	const colophon = colophonAside(page);
	await expect(colophon.locator(".colophon-empty")).toHaveText(
		"无文件直接定稿",
	);
	const contrib = colophon.getByRole("region", { name: "贡献溯源" });
	await expect(contrib.locator("dt")).toHaveText(["发起", "讨论"]);
	await expect(contrib).toContainText("1 条");

	await colophon.getByRole("button", { name: "提交确认" }).click();
	await expect(sidebarStatus(page, "review")).toHaveText(delivery.title);
	await expect(headerStatus(page)).toHaveText("待确认");
	await expect(colophon.getByRole("button", { name: "提交确认" })).toHaveCount(
		0,
	);

	await colophon.getByLabel("交付摘要").fill("确认下周二停窗方案");
	await colophon.getByRole("button", { name: "定稿盖章" }).click();

	const confirm = page.getByRole("dialog", { name: "定稿第 1 版？" });
	await expect(confirm).toContainText("无文件直接定稿");
	await confirm.getByRole("button", { name: "定稿第 1 版" }).click();

	await expect(headerStatus(page)).toHaveText("已定稿 · 第 1 版");
	await expect(sidebarStatus(page, "final")).toHaveText(delivery.title);
	await expect(colophon.locator(".proof-stamp")).toHaveText("定稿");
	await expect(colophon.locator(".proof-foot")).toContainText(
		"第 1 版 · 0 项交付物",
	);
	await expect(contrib.locator("dt")).toHaveText(["发起", "讨论", "定稿"]);
	await expect(
		timeline(page).getByRole("button", { name: /第 1 版定稿/ }),
	).toContainText("0 项交付物");
	await send(page, "这是定稿后补充的消息");
	await expect(timeline(page)).toContainText("这是定稿后补充的消息");
	const speaker = contrib
		.locator("summary")
		.filter({ hasText: e2e.ana.displayName });
	await speaker.press("Enter");
	await expect(contrib.locator(".colophon-quotes p")).toHaveText([
		"确认下周二停窗维护，无需额外代码变更。",
	]);
	await speaker.press("Space");
	await expect(contrib.locator(".colophon-quotes")).not.toBeVisible();
	await expect(colophon.locator(".proof-foot")).toContainText("第 1 版");
});

test("concurrent finalization rejects stale edition via CAS without overwriting winner", async ({
	page,
	context,
	request,
}) => {
	const delivery = await createDelivery(request, "并发定稿冲突");
	await page.goto(`/d/${delivery.id}`);
	await colophonToggle(page).click();
	const colophon = colophonAside(page);
	await expect(
		colophon.getByRole("button", { name: "定稿盖章" }),
	).toBeVisible();
	await colophon.getByLabel("交付摘要").fill("迟到的版本");
	await colophon.getByRole("button", { name: "定稿盖章" }).click();
	const pageConfirm = page.getByRole("dialog", { name: "定稿第 1 版？" });
	await expect(pageConfirm).toBeVisible();

	const peer = await context.newPage();
	try {
		await peer.goto(`/d/${delivery.id}`);
		await colophonToggle(peer).click();
		const peerColophon = colophonAside(peer);
		await expect(
			peerColophon.getByRole("button", { name: "定稿盖章" }),
		).toBeVisible();
		await peerColophon.getByLabel("交付摘要").fill("先落印的版本");
		await peerColophon.getByRole("button", { name: "定稿盖章" }).click();
		const peerConfirm = peer.getByRole("dialog", { name: "定稿第 1 版？" });
		await expect(peerConfirm).toBeVisible();

		const gate = Promise.withResolvers<void>();
		let released = false;
		function releaseGate() {
			if (!released) {
				released = true;
				gate.resolve();
			}
		}

		await page.route("**/editions", async (route) => {
			if (route.request().method() === "POST") {
				await gate.promise;
			}
			await route.continue();
		});

		const pendingRequest = page.waitForRequest(
			(req) => req.method() === "POST" && req.url().endsWith("/editions"),
		);
		await pageConfirm.getByRole("button", { name: "定稿第 1 版" }).click();
		await pendingRequest;

		try {
			await peerConfirm.getByRole("button", { name: "定稿第 1 版" }).click();
			await expect(timeline(page)).toContainText("先落印的版本");
			await expect(headerStatus(page)).toHaveText("已定稿 · 第 1 版");
		} catch (error) {
			releaseGate();
			throw error;
		}

		const staleResponsePromise = page.waitForResponse(
			(res) =>
				res.request().method() === "POST" && res.url().endsWith("/editions"),
		);
		releaseGate();
		const staleResponse = await staleResponsePromise;
		expect(staleResponse.status()).toBe(409);

		await expect(colophon.getByRole("alert")).toContainText(
			"交付物或定稿版次已变更",
		);
		await colophon.getByRole("button", { name: "查看第 1 版" }).click();
		await expect(colophon.locator(".colophon-summary-text")).toHaveText(
			"先落印的版本",
		);
		await expect(headerStatus(page)).toHaveText("已定稿 · 第 1 版");
		await expect(timeline(page)).not.toContainText("迟到的版本");
		await expect(timeline(page)).not.toContainText("第 2 版定稿");
	} finally {
		await page.unroute("**/editions");
		await peer.close();
	}
});

test("colophon sheet handles 320px narrow modal, dark mode, and Escape focus restore", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "窄屏与暗色印本");
	const prRes = await request.post(paths.createDeliverable(delivery.id), {
		data: {
			lineageKey: "code/pr-418",
			name: "PR #418 · org/pupa",
			source: {
				kind: "code-ref",
				provider: "github",
				repo: "org/pupa",
				ref: "pr-418",
				prNumber: 418,
				url: "https://github.com/org/pupa/pull/418",
			},
		},
	});
	expect(prRes.status()).toBe(201);
	const prArtifact = UploadedArtifact.parse(await prRes.json()).artifact;

	const checkRes = await request.post(paths.createDeliverable(delivery.id), {
		data: {
			lineageKey: "check/pnpm-test",
			name: "单元测试",
			source: {
				kind: "check",
				command: "pnpm test",
				status: "passed",
				summary: "128/128 passed",
			},
		},
	});
	expect(checkRes.status()).toBe(201);
	const checkArtifact = UploadedArtifact.parse(await checkRes.json()).artifact;

	const finalizeRes = await request.post(paths.finalizeEdition(delivery.id), {
		data: {
			summary: "多形态交付物已核对落印",
			artifactIds: [prArtifact.id, checkArtifact.id],
			expectedEditionNumber: 0,
			expectedLatestArtifactIds: [prArtifact.id, checkArtifact.id],
		},
	});
	expect(finalizeRes.status()).toBe(201);

	await page.goto(`/d/${delivery.id}`);
	await expect(headerStatus(page)).toHaveText("已定稿 · 第 1 版");

	const toggle = colophonToggle(page);
	await toggle.click();
	const aside = colophonAside(page);
	await expect(aside.locator(".proof-stamp")).toHaveText("定稿");
	await page.screenshot({ path: "e2e/screenshots/editions-desktop.png" });
	await page.keyboard.press("Escape");
	await expect(aside).not.toBeAttached();
	await expect(toggle).toBeFocused();

	await page.setViewportSize({ width: 320, height: 640 });
	await toggle.click();
	const modal = page.getByRole("dialog", { name: /交付印本/ });
	await expect(modal).toBeVisible();
	await expect(modal.locator(".proof-stamp")).toHaveText("定稿");
	await expect
		.poll(() => modal.evaluate((el) => el.scrollWidth - el.clientWidth))
		.toBe(0);
	await page.screenshot({ path: "e2e/screenshots/editions-phone.png" });

	await page.emulateMedia({ colorScheme: "dark" });
	await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
	await expect(modal).toBeVisible();
	await expect
		.poll(() => modal.evaluate((el) => el.scrollWidth - el.clientWidth))
		.toBe(0);
	await page.screenshot({ path: "e2e/screenshots/editions-dark.png" });

	await page.keyboard.press("Escape");
	await expect(modal).not.toBeAttached();
	await expect(toggle).toBeFocused();
	await expect(timeline(page)).toBeVisible();
});

test("single-file shortcut clamps >400-char focus, confirms replacement/new edition, and updates accepted version", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "单文件定稿确认");
	async function upload(body: string) {
		const res = await request.post(paths.uploadArtifact(delivery.id), {
			headers: {
				[artifactNameHeader]: "spec.md",
				"content-type": "text/markdown",
			},
			data: body,
		});
		expect(res.status()).toBe(201);
		return UploadedArtifact.parse(await res.json()).artifact;
	}

	const longFocus = `${"核对单文件交付说明".repeat(50)}末尾`;
	expect([...longFocus].length).toBeGreaterThan(400);
	const patchRes = await request.post(paths.context(delivery.id), {
		data: {
			patches: [{ op: "set", field: "focus", value: longFocus }],
			base: { focus: delivery.title },
		},
	});
	expect(patchRes.status()).toBe(204);

	const v1 = await upload("# 初稿\n");
	await expect(
		await request.post(paths.acceptArtifact(delivery.id, v1.id), { data: {} }),
	).toBeOK();
	await upload("# 二稿\n");

	await page.goto(`/d/${delivery.id}`);
	const files = await ensureFilesPanelOpen(page);
	await files.getByRole("button", { name: "预览 spec.md v2" }).click();
	const proof = page.getByRole("complementary", {
		name: /文件预览 · spec\.md/,
	});
	await expect(
		proof.getByRole("button", { name: "采纳 v2 并定稿交付" }),
	).toBeVisible();

	await proof.getByRole("button", { name: "采纳 v2 并定稿交付" }).click();
	const confirm1 = page.getByRole("dialog", { name: "定稿第 1 版？" });
	await expect(confirm1).toContainText(/当前终稿 v1.*新终稿 v2/);
	await expect(confirm1.getByRole("button", { name: "取消" })).toBeFocused();
	await confirm1.getByRole("button", { name: "取消" }).click();
	await expect(confirm1).not.toBeAttached();
	await expect(headerStatus(page)).toHaveText("待确认");

	await proof.getByRole("button", { name: "采纳 v2 并定稿交付" }).click();
	await confirm1.getByRole("button", { name: "定稿第 1 版" }).click();
	await expect(headerStatus(page)).toHaveText("已定稿 · 第 1 版");
	await expect(colophonAside(page).locator(".proof-stamp")).toHaveText("定稿");
	await expect(
		colophonAside(page).getByRole("button", { name: "发起修订" }),
	).toBeVisible();
	await expect(
		colophonAside(page).getByRole("button", { name: "定稿盖章" }),
	).toHaveCount(0);
	await expect(timeline(page)).toContainText("从 v1 改为 v2");
	await expect(
		timeline(page).getByRole("button", { name: /第 1 版定稿/ }),
	).toBeVisible();

	await upload("# 三稿\n");
	await expect(headerStatus(page)).toHaveText("待确认");
	await colophonAside(page).getByRole("button", { name: "关闭印本" }).click();
	await ensureFilesPanelOpen(page);
	await files.getByRole("button", { name: "预览 spec.md v3" }).click();
	await expect(
		proof.getByRole("button", { name: "采纳 v3 并定稿交付" }),
	).toBeVisible();

	await proof.getByRole("button", { name: "采纳 v3 并定稿交付" }).click();
	const confirm2 = page.getByRole("dialog", { name: "定稿第 2 版？" });
	await expect(confirm2).toContainText(/当前版次 第 1 版.*新版次 第 2 版/);
	await expect(confirm2).toContainText(/当前终稿 v2.*新终稿 v3/);
	await expect(confirm2).toContainText("历史印本和原文件版本均可回看");
	const arrows = await confirm2
		.getByText("→", { exact: true })
		.evaluateAll((items) => items.map((el) => el.getBoundingClientRect().x));
	expect(arrows).toHaveLength(2);
	expect(arrows[0]).toBe(arrows[1]);
	await expect(confirm2.getByRole("button", { name: "取消" })).toBeFocused();
	await confirm2.getByRole("button", { name: "取消" }).click();
	await expect(confirm2).not.toBeAttached();
	await expect(headerStatus(page)).toHaveText("待确认");

	await proof.getByRole("button", { name: "采纳 v3 并定稿交付" }).click();
	await confirm2.getByRole("button", { name: "定稿第 2 版" }).click();
	await expect(headerStatus(page)).toHaveText("已定稿 · 第 2 版");
	await expect(colophonAside(page).getByRole("status")).toContainText(
		"已定稿第 2 版",
	);
	await expect(
		colophonAside(page).getByRole("button", { name: "定稿盖章" }),
	).toHaveCount(0);
	await expect(
		colophonAside(page).getByRole("button", { name: "发起修订" }),
	).toBeVisible();
	await expect(timeline(page)).toContainText("从 v2 改为 v3");
	await expect(
		timeline(page).getByRole("button", { name: /第 2 版定稿/ }),
	).toBeVisible();
});

test("a confirmed edition stays read-only until its room events arrive", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "编辑部 · 本周要闻");
	await expect(
		await request.post(paths.uploadArtifact(delivery.id), {
			headers: {
				[artifactNameHeader]: encodeURIComponent("要闻.md"),
				"content-type": "text/markdown",
			},
			data: "# 本周要闻\n",
		}),
	).toBeOK();
	await page.addInitScript(`
		window.EventSource = class extends EventSource {
			constructor(...args) {
				super(...args);
				const delayed = [];
				const hold = event => {
					const { kind } = JSON.parse(event.data);
					if (kind !== "artifact.accepted" && kind !== "edition.finalized") return;
					event.stopImmediatePropagation();
					delayed.push(event.data);
					if (kind === "edition.finalized") window.releaseEdition = () => {
						this.removeEventListener("message", hold);
						for (const data of delayed) this.dispatchEvent(new MessageEvent("message", { data }));
					};
				};
				this.addEventListener("message", hold);
			}
		};
	`);
	await page.goto(`/d/${delivery.id}`);
	const files = await ensureFilesPanelOpen(page);
	const file = files.getByRole("button", { name: "预览 要闻.md v1" });
	await file.click();
	await page.getByRole("button", { name: "采纳 v1 并定稿交付" }).click();
	const sheet = colophonAside(page);
	await expect(sheet.getByRole("status")).toContainText("正在同步印本");
	const overflow = await sheet.evaluate(
		(el) => el.scrollHeight - el.clientHeight,
	);
	expect(overflow).toBe(0);
	await expect(sheet.getByRole("button")).toHaveCount(1);
	await expect(sheet.getByRole("button", { name: "关闭印本" })).toBeFocused();
	await expect(sheet.locator("input")).toHaveCount(0);
	await expect(
		files.getByRole("button", { name: "采纳为终稿" }),
	).toBeDisabled();
	await expect(files.getByRole("button", { name: "上传文件" })).toBeDisabled();
	await expect(
		files.getByRole("button", { name: "登记交付物" }),
	).toBeDisabled();
	await page.keyboard.press("Escape");
	await expect(file).toBeFocused();
	await colophonToggle(page).click();
	await expect(sheet.getByRole("status")).toContainText("正在同步印本");
	await expect(sheet.getByRole("button", { name: "定稿盖章" })).toHaveCount(0);
	await page.waitForFunction("typeof window.releaseEdition === 'function'");
	await page.evaluate("window.releaseEdition()");
	await expect(sheet.getByRole("status")).toContainText("已定稿第 1 版");
	await expect(sheet.getByRole("status")).toBeFocused();
	await expect(files.getByRole("button", { name: "上传文件" })).toBeEnabled();
	await page.keyboard.press("Escape");
	await expect(colophonToggle(page)).toBeFocused();
});

test("stale single-file shortcut confirmation rejects without accepting superseded version", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "单文件过期确认原子性");
	async function upload(body: string) {
		const res = await request.post(paths.uploadArtifact(delivery.id), {
			headers: {
				[artifactNameHeader]: "spec.md",
				"content-type": "text/markdown",
			},
			data: body,
		});
		expect(res.status()).toBe(201);
		return UploadedArtifact.parse(await res.json()).artifact;
	}

	const v1 = await upload("# v1\n");
	await expect(
		await request.post(paths.acceptArtifact(delivery.id, v1.id), { data: {} }),
	).toBeOK();
	await upload("# v2\n");

	await page.goto(`/d/${delivery.id}`);
	const files = await ensureFilesPanelOpen(page);
	await files.getByRole("button", { name: "预览 spec.md v2" }).click();
	const proof = page.getByRole("complementary", {
		name: /文件预览 · spec\.md/,
	});
	await proof.getByRole("button", { name: "采纳 v2 并定稿交付" }).click();
	const confirm = page.getByRole("dialog", { name: "定稿第 1 版？" });
	await expect(confirm).toBeVisible();

	await page.route(
		`**/api/deliveries/${delivery.id}/editions`,
		async (route) => {
			await upload("# v3\n");
			await route.continue();
		},
	);
	await confirm.getByRole("button", { name: "定稿第 1 版" }).click();
	await expect(proof.getByRole("alert")).toContainText(
		"交付物或定稿版次已变更",
	);
	await expect(headerStatus(page)).toHaveText("待确认");
	await expect(proof).toContainText("当前终稿 v1");
	await expect(
		proof.getByRole("button", { name: "查看最新版 v3" }),
	).toBeVisible();
	await expect(timeline(page)).not.toContainText("从 v1 改为 v2");
});

test("colophon preserves draft across artifact preview and distinguishes same PR numbers across repos", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "印本草稿与多仓 PR 隔离");
	await page.goto(`/d/${delivery.id}`);

	const files = await ensureFilesPanelOpen(page);
	for (const url of [
		"https://github.com/org/repo-a/pull/1",
		"https://github.com/org/repo-b/pull/1",
	]) {
		await files.getByRole("button", { name: "登记交付物" }).click();
		const dialog = page.getByRole("dialog", { name: "登记交付物" });
		await dialog.getByLabel("链接（可选）").fill(url);
		await dialog.getByRole("button", { name: "登记", exact: true }).click();
		await expect(dialog).not.toBeAttached();
	}

	await colophonToggle(page).click();
	const colophon = colophonAside(page);
	await expect(colophon.getByLabel("印本交付物")).toContainText("org/repo-a");
	await expect(colophon.getByLabel("印本交付物")).toContainText("org/repo-b");

	const customSummary = "仅纳入 repo-a PR #1，repo-b 留待下版";
	await colophon.getByLabel("交付摘要").fill(customSummary);
	await colophon
		.getByRole("checkbox", { name: /包含 PR #1 · org\/repo-b/ })
		.uncheck();

	await colophon
		.getByRole("button", { name: /查看 PR #1 · org\/repo-a v1/ })
		.click();
	const proof = page.getByRole("complementary", {
		name: /文件预览 · PR #1 · org\/repo-a/,
	});
	await expect(proof).toBeVisible();
	await proof.getByRole("button", { name: "返回印本" }).click();

	await expect(colophon.getByLabel("交付摘要")).toHaveValue(customSummary);
	await expect(
		colophon.getByRole("checkbox", { name: /包含 PR #1 · org\/repo-b/ }),
	).not.toBeChecked();
	await expect(
		colophon.getByRole("checkbox", { name: /包含 PR #1 · org\/repo-a/ }),
	).toBeChecked();

	await colophon.getByRole("button", { name: "定稿盖章" }).click();
	await expect(headerStatus(page)).toHaveText("已定稿 · 第 1 版");
	await expect(colophon).toContainText(customSummary);
	await expect(colophon.getByLabel("印本交付物")).toContainText("org/repo-a");
	await expect(colophon.getByLabel("印本交付物")).not.toContainText(
		"org/repo-b",
	);

	let failOnce = true;
	await page.route(`**/api/deliveries/${delivery.id}/reopen`, async (route) => {
		if (failOnce) {
			failOnce = false;
			await route.fulfill({
				status: 500,
				contentType: "application/json",
				body: JSON.stringify({ error: "internal", message: "临时错误" }),
			});
			return;
		}
		await route.continue();
	});
	await colophon.getByRole("button", { name: "发起修订" }).click();
	const reopenDialog = page.getByRole("dialog", { name: "发起新一轮修订？" });
	await reopenDialog.getByLabel("修订说明（可选）").fill("补充两份文档链接");
	await reopenDialog.getByRole("button", { name: "确认发起修订" }).click();
	await expect(reopenDialog.getByRole("alert")).toBeVisible();
	await expect(reopenDialog.getByLabel("修订说明（可选）")).toHaveValue(
		"补充两份文档链接",
	);
	await reopenDialog.getByRole("button", { name: "确认发起修订" }).click();
	await expect(reopenDialog).not.toBeAttached();
	await expect(headerStatus(page)).toHaveText("待确认");

	await colophon.getByRole("button", { name: "关闭印本" }).click();
	await ensureFilesPanelOpen(page);
	for (const [label, url] of [
		["文档 A 概览", "https://docs.example.com/product-a/overview"],
		["文档 B 概览", "https://docs.example.com/product-b/overview"],
	] as const) {
		await files.getByRole("button", { name: "登记交付物" }).click();
		const dialog = page.getByRole("dialog", { name: "登记交付物" });
		await dialog.getByRole("radio", { name: "外部链接" }).check();
		await dialog.getByLabel("链接地址").fill(url);
		await dialog.getByLabel("名称").fill(label);
		await dialog.getByRole("button", { name: "登记", exact: true }).click();
		await expect(dialog).not.toBeAttached();
	}
	await colophonToggle(page).click();
	await expect(colophon.getByLabel("印本交付物")).toContainText("文档 A 概览");
	await expect(colophon.getByLabel("印本交付物")).toContainText("文档 B 概览");
});
