import { expect, type Locator, type Page, test } from "@playwright/test";
import type { DeliveryId } from "../packages/contract/src/ids.ts";
import { paths } from "../packages/contract/src/web-api.ts";
import { e2e } from "./contract.ts";
import {
	addAgent,
	createDelivery,
	createRoomWithAgent,
	expandRunGroup,
	messageFrom,
	runGroup,
	send,
	timeline,
} from "./room.ts";

const focus = "周五中午前，发布付费功能的内测版";

const agreement = (page: Page) =>
	page.getByRole("region", { name: "共享约定" });

const disclosure = (card: Locator) =>
	card.getByRole("button", { name: /写一下|完整约定|收起/ });

const compactRow = (card: Locator) => card.locator(".context-compact");

const spokenFocus = (card: Locator) => card.locator(".context-compact-text");

const expandAgreement = async (card: Locator) => {
	const button = disclosure(card);
	await button.click();
	await expect(button).toHaveAttribute("aria-expanded", "true");
};

const boxOf = async (locator: Locator) => {
	const box = await locator.boundingBox();
	expect(box).not.toBeNull();
	if (box === null) throw new Error("missing box");
	return box;
};

const fitsOnOneLine = (locator: Locator) =>
	locator.evaluate((element) => {
		const node = element as { scrollWidth: number; clientWidth: number };
		return node.scrollWidth <= node.clientWidth + 1;
	});

const examplePatches = [
	{ op: "set", field: "goal", value: focus },
	{ op: "set", field: "focus", value: focus },
	{
		op: "set-list",
		field: "constraints",
		value: ["不能动正式环境", "文案必须是中文", "不对外公开进度"],
	},
	{
		op: "set-list",
		field: "decisions",
		value: ["只开放给内部 20 人", "入口放在设置页"],
	},
	{
		op: "set-list",
		field: "openQuestions",
		value: ["要不要给内测用户发使用说明"],
	},
];

const seedAgreement = async (
	request: Parameters<typeof createDelivery>[0],
	id: DeliveryId,
	title: string,
) => {
	const response = await request.post(paths.context(id), {
		data: {
			patches: examplePatches,
			base: {
				goal: "",
				focus: title,
				constraints: [],
				decisions: [],
				openQuestions: [],
			},
		},
	});
	expect(response.status()).toBe(204);
};

test("opening between creation and the first agreement patch does not start a blank draft", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "布展图确认");
	await page.addInitScript(`
        window.EventSource = class extends EventSource {
            constructor(...args) {
                super(...args);
                // Both events arrive live, as in a room opened while it is created.
                this.addEventListener("history", (event) => event.stopImmediatePropagation());
                const delay = (event) => {
                    if (JSON.parse(event.data).kind !== "context.patched") return;
                    event.stopImmediatePropagation();
                    this.removeEventListener("message", delay);
                    window.releaseStep = () => this.dispatchEvent(new MessageEvent("message", { data: event.data }));
                };
                this.addEventListener("message", delay);
            }
        };
    `);
	await page.goto(`/d/${delivery.id}`);
	await page.waitForFunction("typeof window.releaseStep === 'function'");
	const card = agreement(page);
	await expandAgreement(card);
	await expect(card.getByRole("textbox")).toHaveCount(0);
	await page.evaluate("window.releaseStep()");
	await expect(card.locator(".context-focus")).toHaveText(delivery.title);
	await card.getByRole("button", { name: "修改眼前这一步" }).click();
	await expect(card.getByRole("textbox")).toHaveValue(delivery.title);
});

test("a room keeps the agreement on one compact row until it is opened", async ({
	page,
	request,
}) => {
	const title = "还没有约定";
	const brief = "先把对话留在眼前。";
	const step = `${title}。${brief}`;
	const delivery = await createDelivery(request, title, { brief });
	await page.goto(`/d/${delivery.id}`);
	const card = agreement(page);
	const row = compactRow(card);
	const toggle = disclosure(card);
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(row).toContainText("共享约定");
	await expect(spokenFocus(card)).toHaveAttribute("aria-live", "polite");
	await expect(spokenFocus(card)).toHaveText(step);
	await expect(toggle).toHaveAccessibleName("完整约定");
	await expect(toggle).toHaveAttribute("title", `完整约定 · ${step}`);
	await expect(card.getByText("还没写眼前这一步")).toHaveCount(0);
	await expect(card.getByRole("textbox")).toHaveCount(0);
	await expect(card.getByRole("heading", { name: "我们要做" })).toHaveCount(0);
	const rowBox = await boxOf(row);
	const artifactBox = await boxOf(
		page.getByRole("region", { name: "交付文件" }),
	);
	const briefBox = await boxOf(page.getByRole("region", { name: "交付说明" }));
	expect(rowBox.height).toBeLessThan(52);
	expect(artifactBox.y - (rowBox.y + rowBox.height)).toBeLessThan(24);
	expect(briefBox.y - (artifactBox.y + artifactBox.height)).toBeLessThan(40);

	await toggle.click();
	const editFocus = card.getByRole("button", { name: "修改眼前这一步" });
	await expect(editFocus).toHaveAttribute("title", "修改眼前这一步");
	await editFocus.click();
	await card.getByRole("textbox", { name: "眼前这一步" }).fill("");
	await card.getByRole("button", { name: "保存" }).click();
	await expect(spokenFocus(card)).toHaveText("还没写眼前这一步");
	await page.keyboard.press("Escape");
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(toggle).toHaveAccessibleName("写一下");
	await expect(toggle).toHaveAttribute("title", "写一下");

	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	await expect(toggle).toHaveAccessibleName("收起");
	await expect(toggle).toHaveAttribute("title", "收起");
	await expect(card.getByRole("textbox", { name: "眼前这一步" })).toBeFocused();
	await expect(card.getByRole("heading", { name: "眼前这一步" })).toBeVisible();
	await expect(card.getByRole("heading", { name: "我们要做" })).toBeVisible();
	await expect(card.getByRole("heading", { name: "不能做" })).toBeVisible();
	await expect(card.getByRole("heading", { name: "已经定了" })).toBeVisible();
	await expect(card.getByRole("heading", { name: "还没定" })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(card.getByRole("textbox", { name: "眼前这一步" })).toHaveCount(
		0,
	);
	await expect(card.getByRole("heading", { name: "我们要做" })).toBeVisible();
	await expect(
		card.getByRole("button", { name: "修改眼前这一步" }),
	).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(toggle).toBeFocused();
	await expect(card.getByRole("heading", { name: "我们要做" })).toHaveCount(0);

	const seeded = await createRoomWithAgent(request, "付费功能内测");
	await seedAgreement(request, seeded.id, "付费功能内测");
	await page.goto(`/d/${seeded.id}`);
	const agreed = agreement(page);
	const agreedToggle = disclosure(agreed);
	await expect(spokenFocus(agreed)).toHaveText(focus);
	await expect(agreedToggle).toHaveAccessibleName("完整约定");
	await expect(agreedToggle).toHaveAttribute("aria-expanded", "false");
	await expect(agreed.getByText("与此相关：不能动正式环境")).toHaveCount(0);
	await expect(agreed.getByText(/另有 \d+ 条限制/)).toHaveCount(0);
	await expect(agreed.getByRole("heading", { name: "我们要做" })).toHaveCount(
		0,
	);

	await agreedToggle.click();
	await expect(agreedToggle).toHaveAttribute("aria-expanded", "true");
	await expect(agreedToggle).toHaveAccessibleName("收起");
	await expect(agreed.getByRole("textbox", { name: "眼前这一步" })).toHaveCount(
		0,
	);
	await expect(agreed.getByRole("heading", { name: "我们要做" })).toBeVisible();
	await expect(agreed.getByRole("heading", { name: "不能做" })).toBeVisible();
	await expect(agreed.getByRole("heading", { name: "已经定了" })).toBeVisible();
	await expect(agreed.getByRole("heading", { name: "还没定" })).toBeVisible();
	await expect(agreed.getByText(`${focus}。`)).toBeVisible();
	await expect(
		agreed.getByText("不能动正式环境。文案必须是中文。不对外公开进度。"),
	).toBeVisible();
	await expect(
		agreed.getByText("只开放给内部 20 人。入口放在设置页。"),
	).toBeVisible();
	await expect(agreed.getByText("要不要给内测用户发使用说明。")).toBeVisible();

	await page.keyboard.press("Escape");
	await expect(agreedToggle).toHaveAttribute("aria-expanded", "false");
	await expect(agreedToggle).toBeFocused();
	await expect(agreedToggle).toHaveAccessibleName("完整约定");
	await expect(agreed.getByRole("heading", { name: "我们要做" })).toHaveCount(
		0,
	);

	await agreedToggle.click();
	await expect(agreedToggle).toHaveAccessibleName("收起");
	await agreedToggle.click();
	await expect(agreedToggle).toHaveAttribute("aria-expanded", "false");
});

test("escape during composition keeps the unsaved draft", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "组字时按 Esc");
	await seedAgreement(request, delivery.id, delivery.title);
	await page.goto(`/d/${delivery.id}`);
	const card = agreement(page);
	await expandAgreement(card);
	await card.getByRole("button", { name: "修改眼前这一步" }).click();
	const field = card.getByRole("textbox", { name: "眼前这一步" });
	await field.fill("组字中的草稿");

	const composingEscape = {
		key: "Escape",
		bubbles: true,
		cancelable: true,
	};
	await field.dispatchEvent("keydown", {
		...composingEscape,
		isComposing: true,
	});
	await field.dispatchEvent("keydown", {
		...composingEscape,
		keyCode: 229,
	});

	await expect(field).toHaveValue("组字中的草稿");
	await expect(field).toBeFocused();
	await expect(card.getByRole("heading", { name: "我们要做" })).toBeVisible();

	await page.keyboard.press("Escape");
	await expect(field).toHaveCount(0);
	await expect(spokenFocus(card)).toHaveText(focus);
	await expect(card.getByText("组字中的草稿")).toHaveCount(0);
});

test("escape closes the member rail before the agreement", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "成员栏和约定");
	await seedAgreement(request, delivery.id, delivery.title);
	await page.goto(`/d/${delivery.id}`);
	const card = agreement(page);
	await expandAgreement(card);
	await page.getByRole("button", { name: /成员（/ }).click();
	const rail = page.getByRole("dialog", { name: "成员" });
	await expect(rail).toBeVisible();

	await page.keyboard.press("Escape");
	await expect(rail).toBeHidden();
	await expect(disclosure(card)).toHaveAttribute("aria-expanded", "true");
	await expect(card.getByRole("heading", { name: "我们要做" })).toBeVisible();

	await page.keyboard.press("Escape");
	await expect(disclosure(card)).toHaveAttribute("aria-expanded", "false");
	await expect(card.getByRole("heading", { name: "我们要做" })).toHaveCount(0);
});

test("the compact row stays under the room title at a narrow width", async ({
	page,
	request,
}) => {
	const titleText = "窄屏里的约定";
	const brief = "标题留在顶栏。";
	const step = `${titleText}。${brief}`;
	const delivery = await createDelivery(request, titleText, { brief });
	await page.setViewportSize({ width: 390, height: 800 });
	await page.goto(`/d/${delivery.id}`);
	const title = page.getByRole("heading", {
		level: 1,
		name: titleText,
	});
	const row = compactRow(agreement(page));
	await expect(title).toBeVisible();
	await expect(row).toContainText("共享约定");
	await expect(spokenFocus(agreement(page))).toHaveText(step);
	await expect(disclosure(agreement(page))).toHaveAccessibleName("完整约定");
	const titleBox = await boxOf(title);
	const rowBox = await boxOf(row);
	expect(rowBox.y).toBeGreaterThan(titleBox.y + titleBox.height - 1);
	expect(rowBox.height).toBeLessThan(52);
	expect(rowBox.x).toBeGreaterThanOrEqual(0);
	expect(rowBox.x + rowBox.width).toBeLessThanOrEqual(390);
	expect(await fitsOnOneLine(row)).toBe(true);
	const briefBox = await boxOf(page.getByRole("region", { name: "交付说明" }));
	expect(briefBox.y).toBeGreaterThan(rowBox.y + rowBox.height - 1);

	const longFocus = "先把顶栏和侧栏的暗色对比做完，并且不要把房间标题挤出顶栏";
	const written = await request.post(paths.context(delivery.id), {
		data: {
			patches: [{ op: "set", field: "focus", value: longFocus }],
			base: { focus: step },
		},
	});
	expect(written.status()).toBe(204);
	await expect(disclosure(agreement(page))).toHaveAccessibleName("完整约定");
	await expect(spokenFocus(agreement(page))).toHaveText(longFocus);
	const writtenBox = await boxOf(row);
	expect(writtenBox.height).toBeLessThan(52);
	expect(writtenBox.x + writtenBox.width).toBeLessThanOrEqual(390);
	expect(writtenBox.y).toBeGreaterThan(titleBox.y + titleBox.height - 1);
	expect(await fitsOnOneLine(row)).toBe(true);
});

test("creating a delivery shows the current step from the title and the brief", async ({
	page,
}) => {
	const title = "给 pupa 增加日间夜间模式";
	const brief = "默认随 system 切换，设置里可以改回手动。";
	const step = `${title}。${brief}`;
	await page.goto("/");
	await page
		.getByRole("complementary")
		.getByRole("button", { name: "新建交付" })
		.click();
	const dialog = page.getByRole("dialog", { name: "新建交付" });
	await expect(dialog.getByLabel("工作目录")).toHaveCount(0);
	await dialog.getByLabel("标题").fill(title);
	await expect(dialog.getByText(title, { exact: true })).toBeVisible();
	await dialog.getByLabel("交付说明").fill(brief);
	await expect(dialog.getByText(step)).toBeVisible();
	await dialog.getByRole("button", { name: "创建交付" }).click();
	await expect(dialog).toBeHidden();
	await expect(
		page.getByRole("heading", { level: 1, name: title }),
	).toBeVisible();
	const card = agreement(page);
	await expect(card.getByText(step, { exact: true })).toBeVisible();
	await expect(card.getByText("还没写眼前这一步")).toHaveCount(0);
});

test("a person can edit a field on the card, and another page sees the patch", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "在卡片上改约定");
	await seedAgreement(request, delivery.id, delivery.title);
	await page.goto(`/d/${delivery.id}`);
	const other = await page.context().newPage();
	await other.goto(page.url());
	const card = agreement(page);
	await expandAgreement(card);

	await card.getByRole("button", { name: "修改眼前这一步" }).click();
	await card.getByRole("textbox", { name: "眼前这一步" }).fill("先写内测公告");
	await card.getByRole("button", { name: "保存" }).click();
	await expect(spokenFocus(card)).toHaveText("先写内测公告");
	await expect(spokenFocus(agreement(other))).toHaveText("先写内测公告");

	await card.getByRole("button", { name: "修改不能做" }).click();
	await card
		.getByRole("textbox", { name: "不能做，第 2 条" })
		.fill("文案必须是中文，而且要短");
	await card.getByRole("button", { name: "保存" }).click();
	await expect(card.getByText("文案必须是中文，而且要短。")).toBeVisible();
	await expandAgreement(agreement(other));
	await expect(
		agreement(other).getByText("文案必须是中文，而且要短。"),
	).toBeVisible();
	await other.close();
});

test("saying the next step in chat updates the focus and keeps the old one", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "在聊天里说下一步");
	await seedAgreement(request, delivery.id, delivery.title);
	await page.goto(`/d/${delivery.id}`);
	const card = agreement(page);

	await send(page, "下一步：核对内测名单");

	await expect(timeline(page).getByRole("article")).toContainText(
		"下一步：核对内测名单",
	);
	await expect(spokenFocus(card)).toHaveText("核对内测名单");
	await expandAgreement(card);
	await expect(
		card.getByText(`只开放给内部 20 人。入口放在设置页。${focus}。`),
	).toBeVisible();
});

test("a bot reads the shared focus and a field patch reaches the other bot", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "约定同步给 Agent");
	await seedAgreement(request, delivery.id, delivery.title);
	await page.goto(`/d/${delivery.id}`);
	const card = agreement(page);
	const other = await page.context().newPage();
	await other.goto(page.url());
	await expandAgreement(card);

	await card.getByRole("button", { name: "修改眼前这一步" }).click();
	await card.getByRole("textbox", { name: "眼前这一步" }).fill("先写内测公告");
	await card.getByRole("button", { name: "保存" }).click();
	await expect(spokenFocus(card)).toHaveText("先写内测公告");

	await send(page, `@claude ${e2e.contextReadTrigger}`);
	const read = runGroup(page);
	await expect(read).toHaveAttribute("data-state", "succeeded");
	await expandRunGroup(read);
	await expect(
		messageFrom(page, "我看到的眼前这一步：先写内测公告"),
	).toBeVisible();

	await send(page, `@claude ${e2e.contextWriteTrigger}`);
	const wrote = runGroup(page).nth(1);
	await expect(wrote).toHaveAttribute("data-state", "succeeded");
	await expandRunGroup(wrote);
	await expect(messageFrom(page, "我把眼前这一步往后移了。")).toBeVisible();
	await expect(messageFrom(page, "pupa-context")).toHaveCount(0);
	await expect(spokenFocus(card)).toHaveText(e2e.contextWriteFocus);
	await expect(spokenFocus(agreement(other))).toHaveText(e2e.contextWriteFocus);
	await expect(card.getByText(/先写内测公告。/)).toBeVisible();

	await addAgent(request, delivery.id, {
		handle: "reviewer",
		displayName: "Reviewer",
	});
	await expect(timeline(page).getByText("Reviewer 加入了交付")).toBeVisible();
	await send(page, `@reviewer ${e2e.contextReadTrigger}`);
	const reviewer = runGroup(page).nth(2);
	await expect(reviewer).toHaveAttribute("data-state", "succeeded");
	await expandRunGroup(reviewer);
	await expect(
		messageFrom(page, `我看到的眼前这一步：${e2e.contextWriteFocus}`),
	).toBeVisible();
	await other.close();
});

test("a save keeps the card from closing the field being edited", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "保存时不收起");
	await seedAgreement(request, delivery.id, delivery.title);
	await page.goto(`/d/${delivery.id}`);
	const card = agreement(page);
	await expandAgreement(card);
	await card.getByRole("button", { name: "修改眼前这一步" }).click();
	await card.getByRole("textbox", { name: "眼前这一步" }).fill("新的一步");

	let release = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	let arrived = () => {};
	const held = new Promise<void>((resolve) => {
		arrived = resolve;
	});
	let finished = () => {};
	const done = new Promise<void>((resolve) => {
		finished = resolve;
	});
	let status = 0;
	await page.route("**/api/deliveries/*/context", async (route) => {
		if (route.request().method() !== "POST") {
			await route.continue();
			return;
		}
		arrived();
		await hold;
		const response = await route.fetch();
		status = response.status();
		await route.fulfill({ response });
		finished();
	});

	const saving = card.getByRole("button", { name: "保存" }).click();
	await held;
	await expect(disclosure(card)).toBeDisabled();
	await page.keyboard.press("Escape");
	await expect(card.getByRole("textbox", { name: "眼前这一步" })).toHaveValue(
		"新的一步",
	);
	await expect(
		card.getByRole("textbox", { name: "眼前这一步" }),
	).toBeDisabled();
	release();
	await done;
	await saving;

	expect(status).toBe(204);
	await expect(card.getByRole("textbox", { name: "眼前这一步" })).toHaveCount(
		0,
	);
	await expect(card.getByText("新的一步", { exact: true })).toHaveCount(2);
});

test("a slow save locks the list editor", async ({ page, request }) => {
	const delivery = await createRoomWithAgent(request, "保存时锁住列表");
	await seedAgreement(request, delivery.id, delivery.title);
	await page.goto(`/d/${delivery.id}`);
	const card = agreement(page);
	await expandAgreement(card);
	await card.getByRole("button", { name: "修改不能做" }).click();
	await card
		.getByRole("textbox", { name: "不能做，第 2 条" })
		.fill("改掉第二条");

	let release = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	let arrived = () => {};
	const held = new Promise<void>((resolve) => {
		arrived = resolve;
	});
	let finished = () => {};
	const done = new Promise<void>((resolve) => {
		finished = resolve;
	});
	await page.route("**/api/deliveries/*/context", async (route) => {
		if (route.request().method() !== "POST") {
			await route.continue();
			return;
		}
		arrived();
		await hold;
		const response = await route.fetch();
		await route.fulfill({ response });
		finished();
	});

	const saving = card.getByRole("button", { name: "保存" }).click();
	await held;
	await expect(
		card.getByRole("textbox", { name: "不能做，第 2 条" }),
	).toBeDisabled();
	await expect(
		card.getByRole("button", { name: "删除不能做第 1 条" }),
	).toBeDisabled();
	await expect(card.getByRole("button", { name: "再加一条" })).toBeDisabled();
	await expect(disclosure(card)).toBeDisabled();
	release();
	await done;
	await saving;

	await expect(
		card.getByRole("textbox", { name: "不能做，第 2 条" }),
	).toHaveCount(0);
	await expect(card.getByText("改掉第二条。")).toBeVisible();
});

test("a stale edit keeps the draft until the latest revision is reviewed or explicitly discarded", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "过期的修改");
	await seedAgreement(request, delivery.id, delivery.title);
	await page.goto(`/d/${delivery.id}`);
	const card = agreement(page);
	await expandAgreement(card);

	await card.getByRole("button", { name: "修改眼前这一步" }).click();
	await card
		.getByRole("textbox", { name: "眼前这一步" })
		.fill("我这边写的标题");
	const focusUpdate = await request.post(paths.context(delivery.id), {
		data: {
			patches: [{ op: "set", field: "focus", value: "别人先改了焦点" }],
			base: { focus },
		},
	});
	expect(focusUpdate.status()).toBe(204);
	await expect(card.getByRole("alert")).toContainText("约定已更新");
	const compare = card.getByRole("button", { name: "对照最新内容" });
	const save = card.getByRole("button", { name: "保存修改" });
	await expect(
		card.getByRole("button", { name: "保存", exact: true }),
	).toHaveCount(0);
	await compare.click();
	await expect(card.locator(".context-latest")).toBeFocused();
	await expect(card.locator(".context-latest")).toContainText("别人先改了焦点");
	await page.keyboard.press("Escape");
	await card.getByRole("button", { name: "继续编辑共享约定" }).click();
	await expect(card.getByRole("textbox", { name: "眼前这一步" })).toHaveValue(
		"我这边写的标题",
	);
	await expect(save).toBeEnabled();
	const changedAgain = await request.post(paths.context(delivery.id), {
		data: {
			patches: [{ op: "set", field: "focus", value: "又有新内容" }],
			base: { focus: "别人先改了焦点" },
		},
	});
	expect(changedAgain.status()).toBe(204);
	await compare.click();
	await expect(card.locator(".context-latest")).toContainText("又有新内容");
	await save.click();
	await expect(card.getByRole("textbox", { name: "眼前这一步" })).toHaveCount(
		0,
	);
	await expect(spokenFocus(card)).toHaveText("我这边写的标题");
	await expect(card.getByRole("heading", { name: "不能做" })).toBeVisible();

	await card.getByRole("button", { name: "修改不能做" }).click();
	await card
		.getByRole("textbox", { name: "不能做，第 2 条" })
		.fill("改掉第二条");
	const appended = await request.post(paths.context(delivery.id), {
		data: {
			patches: [
				{ op: "append", field: "constraints", value: "临时新增的限制" },
			],
			base: {
				constraints: ["不能动正式环境", "文案必须是中文", "不对外公开进度"],
			},
		},
	});
	expect(appended.status()).toBe(204);
	await expect(card.getByRole("alert")).toContainText("约定已更新");
	await compare.click();
	await expect(card.locator(".context-latest")).toContainText("临时新增的限制");
	await expect(
		card.getByRole("textbox", { name: "不能做，第 2 条" }),
	).toHaveValue("改掉第二条");
	await card.getByRole("button", { name: "放弃修改" }).click();
	await expect(card.getByText("临时新增的限制。")).toBeVisible();
	await expect(card.getByText("改掉第二条")).toHaveCount(0);
	await expect(card.getByText("文案必须是中文。")).toBeVisible();
});

test("a save held after the client check loses to a remote update", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "保存途中的更新");
	await seedAgreement(request, delivery.id, delivery.title);
	await page.goto(`/d/${delivery.id}`);
	const card = agreement(page);
	await expandAgreement(card);
	await card.getByRole("button", { name: "修改不能做" }).click();
	await card
		.getByRole("textbox", { name: "不能做，第 2 条" })
		.fill("改掉第二条");

	let release = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	let arrived = () => {};
	const held = new Promise<void>((resolve) => {
		arrived = resolve;
	});
	let finished = () => {};
	const done = new Promise<void>((resolve) => {
		finished = resolve;
	});
	let status = 0;
	await page.route("**/api/deliveries/*/context", async (route) => {
		if (route.request().method() !== "POST") {
			await route.continue();
			return;
		}
		arrived();
		await hold;
		const response = await route.fetch();
		status = response.status();
		await route.fulfill({ response });
		finished();
	});

	const saving = card.getByRole("button", { name: "保存" }).click();
	await held;
	const remote = await request.post(paths.context(delivery.id), {
		data: {
			patches: [
				{ op: "append", field: "constraints", value: "临时新增的限制" },
			],
			base: {
				constraints: ["不能动正式环境", "文案必须是中文", "不对外公开进度"],
			},
		},
	});
	expect(remote.status()).toBe(204);
	release();
	await done;
	await saving;

	expect(status).toBe(409);
	await expect(card.getByRole("alert")).toContainText("约定已更新");
	await card.getByRole("button", { name: "对照最新内容" }).click();
	await expect(card.locator(".context-latest")).toContainText("临时新增的限制");
	await expect(
		card.getByRole("textbox", { name: "不能做，第 2 条" }),
	).toHaveValue("改掉第二条");
	await card.getByRole("button", { name: "再加一条" }).click();
	await card
		.getByRole("textbox", { name: "不能做，第 4 条" })
		.fill("临时新增的限制");
	await card.getByRole("button", { name: "保存修改" }).click();
	await expect(card.getByText("临时新增的限制。")).toBeVisible();
	await expect(card.getByText("文案必须是中文。")).toHaveCount(0);
	await expect(card.getByText("改掉第二条。")).toBeVisible();
});

test("Escape in chat and switching rooms preserve the list draft and its base", async ({
	page,
	request,
}) => {
	const one = await createDelivery(request, "保留约定");
	const two = await createDelivery(request, "另一份约定");
	await page.goto(`/d/${one.id}`);
	const card = agreement(page);
	await expandAgreement(card);
	await card.getByRole("button", { name: "修改不能做" }).click();
	await card.getByRole("textbox").fill("保留原稿");
	await card.getByRole("button", { name: "再加一条" }).press("Enter");
	await expect(card.getByRole("textbox").last()).toBeFocused();
	await card.getByRole("button", { name: "删除不能做第 2 条" }).press("Enter");
	await expect(card.getByRole("textbox")).toBeFocused();
	const message = page.getByRole("textbox", { name: "消息" });
	await message.fill("还有一处");
	await message.press("Escape");
	await expect(message).toBeFocused();
	const resume = card.getByRole("button", { name: "继续编辑共享约定" });
	await expect(resume).toBeVisible();
	await page.locator(`a[href="/d/${two.id}"]`).click();
	await expect(disclosure(card)).toBeVisible();
	await expect(resume).toHaveCount(0);
	await page.locator(`a[href="/d/${one.id}"]`).click();
	await resume.click();
	await expect(card.getByRole("textbox")).toHaveValue("保留原稿");
});

for (const revert of [false, true]) {
	test(`agreement event before its save response (reverted: ${revert})`, async ({
		page,
		request,
	}) => {
		const { id } = await createDelivery(request, "本人先到的约定");
		await page.goto(`/d/${id}`);
		const card = agreement(page);
		await expandAgreement(card);
		await card.getByRole("button", { name: "修改眼前这一步" }).click();
		await card.getByRole("textbox").fill("先核对初稿");
		const gate = Promise.withResolvers<void>();
		await page.route(`**${paths.context(id)}`, async (route) => {
			const response = await route.fetch();
			await gate.promise;
			await route.fulfill({ response });
		});
		await card.getByRole("button", { name: "保存" }).click();
		await expect(spokenFocus(card)).toHaveText("先核对初稿");
		await expect(card.getByRole("alert")).toHaveCount(0);
		await expect(card.getByRole("status")).toHaveText("保存中…");
		if (revert) {
			const response = await request.post(paths.context(id), {
				data: {
					base: { focus: "先核对初稿" },
					patches: [{ op: "set", field: "focus", value: "本人先到的约定" }],
				},
			});
			expect(response.status()).toBe(204);
			await expect(spokenFocus(card)).toHaveText("本人先到的约定");
		}
		gate.resolve();
		if (revert) {
			await expect(card.getByRole("alert")).toContainText("约定已更新");
			await expect(card.getByRole("textbox")).toHaveValue("先核对初稿");
			await expect(
				card.getByRole("button", { name: "对照最新内容" }),
			).toBeEnabled();
			return;
		}
		await expect(card.getByRole("textbox")).toHaveCount(0);
		await expect(
			card.getByRole("button", { name: "修改眼前这一步" }),
		).toBeFocused();
	});
}

test("the editor waits for context sync after the HTTP response", async ({
	page,
	request,
}) => {
	const { id } = await createDelivery(request, "暂缓约定同步");
	await page.addInitScript(`
		window.EventSource = class extends EventSource {
			constructor(...args) {
				super(...args);
				this.addEventListener("message", event => {
					if (!window.pauseContext || JSON.parse(event.data).kind !== "context.patched") return;
					event.stopImmediatePropagation();
					window.resumeContext = () => {
						window.pauseContext = false;
						this.dispatchEvent(new MessageEvent("message",{data:event.data}));
					};
				});
			}
		};
	`);
	await page.goto(`/d/${id}`);
	const card = agreement(page);
	await expect(spokenFocus(card)).toHaveText("暂缓约定同步");
	await expandAgreement(card);
	await card.getByRole("button", { name: "修改不能做" }).click();
	await card.getByRole("textbox").fill("保留版本记录");
	await page.evaluate("window.pauseContext = true");
	await card.getByRole("button", { name: "保存" }).click();
	await expect(card.getByRole("button", { name: "等待同步…" })).toBeDisabled();
	await expect(card.getByRole("textbox")).toHaveValue("保留版本记录");
	await page.waitForFunction("typeof window.resumeContext === 'function'");
	await page.evaluate("window.resumeContext()");
	await expect(card.getByRole("textbox")).toHaveCount(0);
	await expect(card).toContainText("保留版本记录");
});
