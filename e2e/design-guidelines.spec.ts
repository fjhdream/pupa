import { expect, type Locator } from "@playwright/test";
import { accountMenu, openAccountMenu } from "./account.ts";
import { e2e } from "./contract.ts";
import { test } from "./people.ts";
import {
	addAgent,
	composer,
	createDelivery,
	createRoomWithAgent,
	runGroup,
	send,
	timeline,
} from "./room.ts";

const phone = { width: 320, height: 640 };

async function touchTarget(control: Locator) {
	await expect(control).toBeVisible();
	// The loading page and the room each draw their own header, so the control
	// can be replaced between finding it and measuring it.
	await expect
		.poll(async () => {
			const box = await control.boundingBox();
			return Math.min(box?.width ?? 0, box?.height ?? 0);
		})
		.toBeGreaterThanOrEqual(44);
}

async function fits(control: Locator) {
	await expect(control).toBeVisible();
	expect(await control.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(
		0,
	);
}

test("icon motion follows hover, keyboard focus and reduced motion", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "图标动效");
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await page.goto(`/d/${delivery.id}`);
	const send = page.getByRole("button", { name: "发送", exact: true });
	await expect(send).toBeDisabled();
	await send.hover();
	await expect(send.locator("use")).toHaveCSS("animation-name", "none");

	await composer(page).fill("暂不发送");
	await expect(send).toBeEnabled();
	await send.hover();
	await expect(send.locator("use")).toHaveCSS("animation-name", "none");
	await page.getByRole("button", { name: "完整约定" }).click();
	const flag = page.locator(".context-focus-block .ink-flag");
	await page.locator(".context-focus-block .context-label-row svg").hover();
	await expect(flag).toHaveCSS("animation-name", "none");

	const discussion = page.getByRole("button", { name: "讨论", exact: true });
	const bubble = discussion.locator(".ink-bubble");
	await discussion.hover();
	await expect(bubble).toHaveCSS("animation-name", "ink-lift");
	await expect(bubble).toHaveCSS("animation-duration", "0.15s");
	for (const state of ["disabled", "aria-disabled", "aria-busy"]) {
		await discussion.evaluate(
			(button, name) => button.setAttribute(name, "true"),
			state,
		);
		await expect(bubble).toHaveCSS("animation-name", "none");
		await discussion.evaluate(
			(button, name) => button.removeAttribute(name),
			state,
		);
		await expect(bubble).toHaveCSS("animation-name", "ink-lift");
	}
	await page.mouse.move(0, 0);
	await expect(bubble).toHaveCSS("animation-name", "none");
	await discussion.focus();
	await page.keyboard.press("Tab");
	const files = page.getByRole("button", { name: /交付文件/ });
	await expect(files).toBeFocused();
	const fold = files.locator(".ink-draw");
	await expect(fold).toHaveCSS("animation-name", "ink-write");
	await page.emulateMedia({ reducedMotion: "reduce" });
	await expect(fold).toHaveCSS("animation-name", "none");
	await discussion.hover();
	await expect(bubble).toHaveCSS("animation-name", "none");
});

for (const reducedMotion of ["reduce", "no-preference"] as const) {
	test(`only a newly confirmed edition may play the stamp once (${reducedMotion})`, async ({
		page,
		request,
	}) => {
		const delivery = await createDelivery(request, "落印时机");
		await page.emulateMedia({ reducedMotion });
		await page.addInitScript(`document.addEventListener("animationstart", (event) => {
				if (event.animationName === "imprint") {
					const { dataset } = document.documentElement;
					dataset.imprints = String(Number(dataset.imprints ?? 0) + 1);
				}
			});`);
		await page.goto(`/d/${delivery.id}`);
		await send(page, "下周二发布");
		const open = page.locator(".colophon-toggle");
		await open.click();
		const mark = page.getByRole("button", { name: "定稿盖章", exact: true });
		await mark.hover();
		for (const part of await mark.locator("use").all()) {
			await expect(part).toHaveCSS("animation-name", "none");
		}
		await mark.click();
		const dialog = page.getByRole("dialog", { name: "定稿第 1 版？" });
		await expect(dialog.getByRole("button", { name: "取消" })).toBeFocused();
		await page.keyboard.press("Escape");
		async function count() {
			return Number(await page.locator("html").getAttribute("data-imprints"));
		}
		expect(await count()).toBe(0);
		await mark.click();
		await dialog.getByRole("button", { name: "定稿第 1 版" }).click();
		const stamp = page.locator(".colophon-sheet .proof-stamp");
		await expect(stamp).toHaveText("定稿");
		const expected = reducedMotion === "reduce" ? 0 : 1;
		await expect.poll(count).toBe(expected);
		await expect(stamp).not.toHaveAttribute("data-just-finalized", "true");
		await page.emulateMedia({ reducedMotion: "no-preference" });
		await expect(stamp).toHaveCSS("animation-name", "none");
		await page.keyboard.press("Escape");
		await open.click();
		await expect(stamp).toHaveCSS("animation-name", "none");
		expect(await count()).toBe(expected);
		await page.reload();
		await open.click();
		await expect(stamp).toHaveCSS("animation-name", "none");
		expect(await count()).toBe(0);
	});
}

test("theme changes move only the selected marker and respect reduced motion", async ({
	page,
}) => {
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await page.goto("/");
	await openAccountMenu(page);
	const picker = accountMenu(page).getByRole("group", { name: "外观" });
	const thumb = picker.locator(".segmented-thumb");
	await expect(thumb).toHaveCSS("transition-duration", "0.2s, 0.2s");
	const dark = picker.getByTitle("夜间", { exact: true });
	await dark.click();
	await expect(dark.locator(".icon")).toHaveCSS("animation-name", "none");
	await expect(dark.locator(".icon")).toHaveCSS("transition-property", "color");
	await page.emulateMedia({ reducedMotion: "reduce" });
	await picker.getByTitle("日间", { exact: true }).click();
	await expect(picker.getByRole("radio", { name: "日间" })).toBeChecked();
	await expect(thumb).toHaveCSS("transition-duration", "0s, 0s");
});

test("a collapsed run keeps separate touch targets for details and stop", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "收起后停止");
	await page.setViewportSize(phone);
	await page.goto(`/d/${delivery.id}`);
	await send(page, `@claude ${e2e.holdTrigger}`);
	const group = runGroup(page);
	const toggle = group.locator(":scope > .run-header .run-toggle");
	await touchTarget(toggle);
	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	const stop = group.getByRole("button", { name: "停止", exact: true });
	await touchTarget(stop);
	await stop.click();
	await expect(group).toHaveAttribute("data-state", "cancelled");
	await expect(toggle).toBeFocused();
});

test("a small screen retains separate usable navigation and summary controls", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "按键命中区域");
	await page.setViewportSize(phone);
	await page.goto(`/d/${delivery.id}`);
	const toggle = page.locator(".nav-toggle");
	await touchTarget(toggle);
	await toggle.click();
	for (const selector of [
		".nav-close",
		".org-trigger",
		".sidebar > .nav-button",
		'.delivery-link[aria-current="page"]',
	]) {
		await touchTarget(page.locator(selector));
	}
	await expect(page.locator(".sidebar")).toHaveCSS(
		"transition-duration",
		/^0s(?:, 0s)?$/,
	);
	await page.keyboard.press("Escape");
	await expect(toggle).toBeFocused();
	await page.locator(".colophon-toggle").click();
	await touchTarget(page.getByLabel("交付摘要"));
});

test("compact member actions retain permissions and return focus to the roster", async ({
	page,
	request,
	people,
}) => {
	const delivery = await createDelivery(request, "Pupa 2.0 发布说明");
	const guest = await people.join(delivery, "Ning");
	await page.goto(`/d/${delivery.id}`);
	for (const viewer of [page, guest.page]) {
		await viewer.setViewportSize(phone);
		await viewer.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
		const members = viewer.getByRole("button", { name: /^成员（2/ });
		await touchTarget(members);
		await fits(viewer.getByRole("heading", { name: delivery.title }));
		await expect(viewer.locator("header button:visible")).toHaveCount(2);
		await members.press("Enter");
		const roster = viewer.getByRole("dialog", { name: "成员", exact: true });
		await expect(roster.getByText(/表示 Agent/)).toHaveCount(0);
		await expect(roster.getByRole("button", { name: "邀请成员" })).toHaveCount(
			viewer === page ? 1 : 0,
		);
		const add = roster.getByRole("button", { name: "添加 Agent" });
		await touchTarget(add);
		await add.click();
		const dialog = viewer.getByRole("dialog", { name: "添加 Agent" });
		await touchTarget(dialog.getByLabel("模型"));
		await touchTarget(dialog.getByRole("button", { name: "取消" }));
		await viewer.keyboard.press("Escape");
		await expect(members).toBeFocused();
		await expect(roster).toBeHidden();
	}
});

test("the same person keeps their mark in the sidebar, stack and discussion", async ({
	page,
	request,
}) => {
	const first = await createDelivery(request, "核对署名");
	const second = await createDelivery(request, "下一期");
	await page.goto(`/d/${first.id}`);
	const stack = page.locator(".member-stack .avatar").first();
	const sidebar = page.locator(".account-trigger .avatar");
	await expect(sidebar.locator("svg")).toBeVisible();
	const mark = await sidebar.innerHTML();
	expect(await stack.innerHTML()).toBe(mark);
	await send(page, "请保留我的提问。");
	const author = timeline(page).locator(".message .avatar").first();
	await expect(author.locator("svg")).toBeVisible();
	expect(await author.innerHTML()).toBe(mark);
	await page.emulateMedia({ colorScheme: "dark" });
	await page.goto(`/d/${second.id}`);
	await expect(stack.locator("svg")).toBeVisible();
	expect(await stack.innerHTML()).toBe(mark);
});

test("the narrow roster keeps identities and sync controls readable", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "成员名册");
	const handle = "w".repeat(32);
	const displayName = "校对".repeat(30);
	await addAgent(request, delivery.id, { handle, displayName });
	await page.setViewportSize(phone);
	await page.goto(`/d/${delivery.id}`);
	const trigger = page.getByRole("button", { name: "成员（2）" });
	await trigger.press("Enter");
	const roster = page.getByRole("dialog", { name: "成员", exact: true });
	await fits(roster);
	await expect(roster.getByText("表示 Agent")).toBeVisible();
	await expect(roster.getByRole("heading")).toHaveCount(0);
	await expect(roster.getByRole("list")).toHaveCount(1);
	const rows = roster.getByRole("list", { name: "成员" }).getByRole("listitem");
	await expect(rows).toContainText([e2e.ana.displayName, displayName]);
	const person = rows.first();
	await expect(person.locator('.avatar[data-kind="human"] svg')).toBeVisible();
	await expect(person.getByRole("img")).toHaveCount(0);
	await expect(person.getByText("真人")).toHaveClass("sr-only");
	const agent = rows.nth(1);
	await expect(agent.locator('.avatar[data-kind="agent"] svg')).toBeVisible();
	await expect(agent).toContainText("Claude Code");
	await expect(agent.getByRole("img")).toHaveAccessibleName("Agent");
	await expect(agent.getByRole("img")).toBeVisible();
	await expect(agent).not.toContainText("Agent");
	await expect(agent.getByText(`@${handle}`, { exact: true })).toBeVisible();
	await expect(agent.getByRole("button", { name: "推送" })).toHaveCount(0);
	const toggle = agent.getByRole("button", { name: /^工作区与同步/ });
	await touchTarget(toggle);
	await toggle.press("Enter");
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	await fits(roster);
	for (const name of ["拉取", "推送", "改为手动"]) {
		await touchTarget(agent.getByRole("button", { name }));
	}
	const toManual = agent.getByRole("button", { name: "改为手动" });
	await toManual.press("Enter");
	const toAuto = agent.getByRole("button", { name: "恢复自动" });
	await expect(toAuto).toBeVisible();
	await expect(toAuto).toBeFocused();
	await toAuto.press("Enter");
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(toggle).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(roster).toBeHidden();
	await expect(trigger).toBeFocused();
});

test("cycling a long mention list keeps the selected identity and send control in view", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "多人交办");
	const handle = "x".repeat(32);
	for (let i = 0; i < 9; i++) {
		await addAgent(request, delivery.id, {
			handle: i === 0 ? handle : `writer${i}`,
			displayName: i === 0 ? "甲".repeat(60) : `撰稿人 ${i}`,
		});
	}
	await page.setViewportSize({ ...phone, height: 420 });
	await page.goto(`/d/${delivery.id}`);
	const input = composer(page);
	await input.fill("@");
	const menu = page.getByRole("listbox");
	const selected = menu.getByRole("option", { selected: true });
	await expect(menu.getByRole("option")).toHaveCount(9);
	await fits(page.locator(".mention-menu"));
	for (const [key, match] of [
		["ArrowUp", "writer8"],
		["ArrowDown", handle],
	] as const) {
		await input.press(key);
		await expect(selected).toContainText(`@${match}`);
		await expect(selected).toBeInViewport({ ratio: 1 });
	}
	await input.press("Shift+Enter");
	await expect(input).toHaveValue("@\n");
	await input.fill(
		"@writer1 @writer2 @writer3 @writer4 @writer5 @writer6 请核对 @",
	);
	await expect(selected).toBeInViewport({ ratio: 1 });
	await input.press("Escape");
	const summary = page.locator("summary").filter({ hasText: "本次 ·" });
	await expect(summary).toContainText("6 位 Agent");
	await summary.click();
	const send = page.getByRole("button", { name: "发送", exact: true });
	await touchTarget(send);
	await expect(send).toBeInViewport({ ratio: 1 });
	await expect(input).toBeInViewport({ ratio: 1 });
});

test("folding an agreement preserves work and explicit cancellation returns focus", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "Pupa 2.0 发布说明", {
		brief: "准备一个可直接发布的版本。",
	});
	await page.setViewportSize(phone);
	await page.goto(`/d/${delivery.id}`);
	const card = page.getByRole("region", { name: "共享约定" });
	const expand = card.getByRole("button", { name: "完整约定" });
	await touchTarget(expand);
	await expand.click();
	const panel = card.locator(".context-body");
	expect(await panel.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(
		0,
	);
	const fields = card.getByRole("button", { name: /^修改/ });
	await expect(fields).toHaveCount(5);
	for (const edit of await fields.all()) {
		await touchTarget(edit);
		await expect(edit).toBeInViewport({ ratio: 1 });
	}
	const edit = card.getByRole("button", { name: "修改不能做" });
	await edit.press("Enter");
	const input = card.getByRole("textbox");
	await expect(input).toBeFocused();
	await input.fill("先核对归属");
	await card.getByRole("button", { name: "收起" }).click();
	await fits(page.locator(".context-slot"));
	await touchTarget(page.getByRole("button", { name: "讨论", exact: true }));
	await card.getByRole("button", { name: "继续编辑共享约定" }).click();
	await expect(input).toHaveValue("先核对归属");
	await expect(input).toBeFocused();
	await card.getByRole("button", { name: "取消" }).click();
	await expect(edit).toBeFocused();
	await expect(card).not.toContainText("先核对归属");
});

test("phone attachment actions have separate targets for opening, downloading and citing", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "手机附件");
	const name = "访谈原文与修改说明、审阅意见及后续补充材料.txt";
	await page.setViewportSize(phone);
	await page.goto(`/d/${delivery.id}`);
	await page.locator('.composer input[type="file"]').setInputFiles({
		name,
		mimeType: "text/plain",
		buffer: Buffer.from("保留修改来由"),
	});
	await expect(page.locator('.attach-tray [data-status="ready"]')).toHaveCount(
		1,
	);
	await send(page, "参考资料");
	const card = timeline(page).locator(".msg-file-card");
	const open = card.getByRole("link", { name: `打开 ${name}` });
	const download = card.getByRole("link", { name: `下载 ${name}` });
	const cite = card.getByRole("button", { name: "再次引用" });
	for (const width of [320, 390]) {
		await page.setViewportSize({ width, height: 740 });
		await fits(card);
		for (const control of [
			open,
			download,
			cite,
			card.getByRole("button", { name: "收录为交付文件" }),
		]) {
			await touchTarget(control);
		}
		expect(
			await card.locator("a,button").evaluateAll((controls) => {
				const boxes = controls.map((el) => el.getBoundingClientRect());
				return boxes.every((a, i) =>
					boxes
						.slice(i + 1)
						.every(
							(b) =>
								a.bottom <= b.top ||
								b.bottom <= a.top ||
								a.right <= b.left ||
								b.right <= a.left,
						),
				);
			}),
		).toBe(true);
	}
	await expect(open).toHaveAttribute("target", "_blank");
	await expect(download).toHaveAttribute(
		"href",
		(await open.getAttribute("href")) ?? "",
	);
	const saved = page.waitForEvent("download");
	await download.click();
	expect((await saved).suggestedFilename()).toBe(name);
	await cite.press("Enter");
	await expect(page.locator(".attach-tray")).toContainText(name);
});

test("an old or unavailable proof cannot silently become final", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "审阅与定稿");
	await page.setViewportSize(phone);
	await page.goto(`/d/${delivery.id}`);
	const files = page.getByRole("region", { name: "交付文件" });
	const showFiles = files.getByRole("button", { name: /交付文件/ });
	await touchTarget(showFiles);
	await showFiles.click();
	await touchTarget(files.getByRole("button", { name: "上传文件" }));
	for (const version of [1, 2]) {
		await files.locator('input[type="file"]').setInputFiles({
			name: "a.md",
			mimeType: "text/markdown",
			buffer: Buffer.from(`第 ${version} 版`),
		});
		await touchTarget(
			files.getByRole("button", { name: `预览 a.md v${version}` }),
		);
	}
	await expect(page.locator(".room-status")).toHaveText("待确认");
	await expect(page.locator(".room-status")).toBeVisible();
	const discussion = page.getByRole("button", { name: "讨论", exact: true });
	await touchTarget(discussion);
	await fits(page.locator(".context-slot"));
	await discussion.click();
	await page.route(
		"**/artifacts/*",
		(route) => route.abort("connectionfailed"),
		{ times: 1 },
	);
	const first = timeline(page).getByRole("button", { name: "预览 a.md v1" });
	await first.click();
	const proof = page.getByRole("dialog", { name: /文件预览/ });
	await touchTarget(proof.getByLabel("选择文件版本"));
	await touchTarget(proof.getByRole("button", { name: "查看最新版 v2" }));
	await touchTarget(proof.getByRole("button", { name: "关闭预览" }));
	const retry = proof.getByRole("button", { name: "重试" });
	await touchTarget(retry);
	await touchTarget(proof.getByRole("link", { name: /下载/ }));
	const accept = proof.getByRole("button", {
		name: "将 v1 设为终稿",
		exact: true,
	});
	await accept.click();
	const confirm = page.getByRole("dialog", { name: "将 v1 设为终稿？" });
	await expect(confirm).toContainText("无法预览");
	await expect(confirm).toContainText("新版 v2 仍将待确认");
	await expect(confirm.getByRole("button", { name: "取消" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(accept).toBeFocused();
	await retry.click();
	await expect(proof).toContainText("第 1 版");
	await proof.getByRole("button", { name: "查看最新版 v2" }).click();
	await expect(proof).toContainText("第 2 版");
	await proof.getByRole("button", { name: "仅采纳 v2" }).click();
	await expect(proof.getByText(/已采纳 v2/)).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(first).toBeFocused();
	await expect(page.locator(".room-status")).toHaveText("已定稿");
});

test("split review aligns with the discussion and defers to an active edit", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "标题对齐");
	await page.goto(`/d/${delivery.id}`);
	const files = page.getByRole("region", { name: "交付文件" });
	await files.getByRole("button", { name: /交付文件/ }).click();
	await files.locator('input[type="file"]').setInputFiles({
		name: "a.md",
		mimeType: "text/markdown",
		buffer: Buffer.from("# 签样"),
	});
	await composer(page).fill("还没发出的修改");
	const send = page.getByRole("button", { name: "发送", exact: true });
	function fill(button: Locator) {
		return button.evaluate(
			(el) => el.ownerDocument.defaultView.getComputedStyle(el).backgroundColor,
		);
	}
	const accent = await fill(send);
	await files
		.getByRole("button", { name: "预览 a.md v1" })
		.locator("svg")
		.click();
	const proof = page.getByRole("complementary", { name: /文件预览/ });
	const accept = proof.getByRole("button", { name: "仅采纳 v1" });
	await expect(accept).toBeEnabled();
	await expect(
		accept.locator('svg[aria-hidden="true"] use[href$="#approve-stamp"]'),
	).toBeVisible();
	expect(await fill(accept)).toBe(accent);
	expect(await fill(send)).not.toBe(accent);
	for (const width of [1100, 1280, 1920, 2560]) {
		await page.setViewportSize({ width, height: 820 });
		await fits(page.locator(".context-slot"));
		const heading = await page.locator(".room-title").boundingBox();
		const compose = await page.locator(".composer-box").boundingBox();
		expect(Math.abs((heading?.x ?? -100) - (compose?.x ?? 0))).toBeLessThan(1);
	}
	await page.getByRole("button", { name: "完整约定" }).click();
	await page.getByRole("button", { name: "修改我们要做" }).click();
	await expect(page.getByRole("textbox", { name: "我们要做" })).toBeFocused();
	expect(
		await fill(page.getByRole("button", { name: "保存", exact: true })),
	).toBe(accent);
	expect(await fill(accept)).not.toBe(accent);
	expect(await fill(send)).not.toBe(accent);
	await expect(send).toBeEnabled();
	await expect(composer(page)).toHaveValue("还没发出的修改");
});

test("the file list remembers a failed preview until recovery and retains focus on acceptance", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "列表核对");
	await page.goto(`/d/${delivery.id}`);
	const files = page.getByRole("region", { name: "交付文件" });
	await files.getByRole("button", { name: /交付文件/ }).click();
	await files.locator('input[type="file"]').setInputFiles({
		name: "a.md",
		mimeType: "text/markdown",
		buffer: Buffer.from("# 签样"),
	});
	const file = files.getByRole("button", { name: "预览 a.md v1" });
	await expect(file).toBeVisible();
	await page.route(
		"**/artifacts/*",
		(route) => route.abort("connectionfailed"),
		{ times: 1 },
	);
	const proof = page.getByRole("complementary", { name: /文件预览/ });
	await file.click();
	await expect(proof.getByRole("button", { name: "重试" })).toBeVisible();
	await proof.getByRole("button", { name: "关闭预览" }).click();
	await files.getByRole("button", { name: "将 v1 设为终稿" }).click();
	const confirm = page.getByRole("dialog", { name: "将 v1 设为终稿？" });
	await expect(confirm).toContainText("无法预览");
	await expect(confirm.getByRole("button", { name: "取消" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(page.locator(".room-status")).toHaveText("待确认");
	await file.click();
	await expect(proof).toContainText("签样");
	await proof.getByRole("button", { name: "关闭预览" }).click();
	await files.getByRole("button", { name: "采纳为终稿" }).click();
	await expect(file).toHaveAccessibleDescription(/已采纳为终稿/);
	await expect(file).toBeFocused();

	await files.locator('input[type="file"]').setInputFiles({
		name: "超长.txt",
		mimeType: "text/plain",
		buffer: Buffer.alloc(128 * 1024 + 1, "x"),
	});
	await files.getByRole("button", { name: "将 v1 设为终稿" }).click();
	await expect(confirm).toContainText("超长.txt");
	await expect(confirm).toContainText("无法预览");
});
