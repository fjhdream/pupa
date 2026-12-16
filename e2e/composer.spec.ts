import { expect, test } from "@playwright/test";
import { z } from "zod";
import { PostMessageRequest, paths } from "../packages/contract/src/web-api.ts";
import {
	addAgent,
	composer,
	createDelivery,
	createRoomWithAgent,
	timeline,
} from "./room.ts";

test("a long handle stays complete in the menu and out of the placeholder", async ({
	page,
	request,
}) => {
	const delivery = await createDelivery(request, "长提及名");
	const handle = "editor-for-long-form-publication";
	await addAgent(request, delivery.id, { handle, displayName: "Editor" });
	await page.goto(`/d/${delivery.id}`);
	await expect(composer(page)).toHaveAttribute("placeholder", "用 @ 交办");
	await composer(page).fill("@");
	await expect(page.getByRole("listbox", { name: "提及成员" })).toContainText(
		`@${handle}`,
	);
});

test("the @ menu lists agents first and works from the keyboard", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "键盘提及");
	await addAgent(request, delivery.id, {
		handle: "reviewer",
		displayName: "Reviewer",
		model: "claude-sonnet-5-5",
	});
	await page.goto(`/d/${delivery.id}`);
	await expect(timeline(page).getByText("Reviewer 加入了交付")).toBeVisible();

	const menu = page.getByRole("listbox", { name: "提及成员" });
	await composer(page).pressSequentially("请 @");
	await expect(menu.getByRole("option")).toHaveText([
		/Claude@claude/,
		/Reviewer@reviewer/,
	]);
	await expect(menu.getByRole("option", { selected: true })).toHaveText(
		/Claude@claude/,
	);
	await composer(page).press("ArrowDown");
	await expect(menu.getByRole("option", { selected: true })).toHaveText(
		/Reviewer@reviewer/,
	);
	await composer(page).press("Tab");
	await expect(composer(page)).toHaveValue("请 @reviewer ");

	await composer(page).pressSequentially("和 @zz");
	await expect(menu).toBeHidden();
	await composer(page).pressSequentially(" 还有 @c");
	await expect(menu.getByRole("option")).toHaveText([/Claude@claude/]);
	await composer(page).press("Escape");
	await expect(menu).toBeHidden();

	await composer(page).press("Shift+Enter");
	await composer(page).pressSequentially("第二行");
	await expect(composer(page)).toHaveValue(
		"请 @reviewer 和 @zz 还有 @c\n第二行",
	);
	await composer(page).press("Enter");
	await expect(composer(page)).toHaveValue("");
	await expect(timeline(page).getByText("第二行")).toBeVisible();
});

test("a failed send keeps the text and says why", async ({ page, request }) => {
	const delivery = await createRoomWithAgent(request, "发送失败");
	await page.goto(`/d/${delivery.id}`);
	await expect(timeline(page).getByText("Claude 加入了交付")).toBeVisible();

	await page.route(`**${paths.messages(delivery.id)}`, (route) =>
		route.abort("connectionrefused"),
	);
	await composer(page).fill("这条消息第一次发不出去");
	await composer(page).press("Enter");
	await expect(page.getByRole("alert")).toHaveText(
		"没有发出去：连不上 Pupa 服务。请确认它正在运行，然后重试。",
	);
	await expect(composer(page)).toHaveValue("这条消息第一次发不出去");

	await page.unroute(`**${paths.messages(delivery.id)}`);
	await composer(page).press("Enter");
	await expect(composer(page)).toHaveValue("");
	await expect(page.getByRole("alert")).toBeHidden();
	await expect(
		timeline(page).getByText("这条消息第一次发不出去"),
	).toBeVisible();
});

test("a send whose answer was lost is stored once when sent again", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "回复丢了");
	await page.goto(`/d/${delivery.id}`);
	await expect(timeline(page).getByText("Claude 加入了交付")).toBeVisible();

	const sentIds: (string | undefined)[] = [];
	await page.route(`**${paths.messages(delivery.id)}`, async (route) => {
		sentIds.push(
			PostMessageRequest.parse(route.request().postDataJSON()).clientMessageId,
		);
		if (sentIds.length > 1) {
			await route.continue();
			return;
		}
		await route.fetch();
		await route.abort("connectionreset");
	});
	const text = "这条消息存下了，回复却丢了";
	await composer(page).fill(text);
	await composer(page).press("Enter");
	await expect(page.getByRole("alert")).toHaveText(
		"没有发出去：连不上 Pupa 服务。请确认它正在运行，然后重试。",
	);
	await expect(composer(page)).toHaveValue(text);

	await composer(page).press("Enter");
	await expect(composer(page)).toHaveValue("");
	await expect(page.getByRole("alert")).toBeHidden();
	await expect(timeline(page).getByText(text)).toHaveCount(1);
	expect(sentIds).toHaveLength(2);
	expect(sentIds[0]).toMatch(/^cmsg_/);
	expect(sentIds[1]).toBe(sentIds[0]);

	await composer(page).fill(text);
	await composer(page).press("Enter");
	await expect(composer(page)).toHaveValue("");
	await expect(timeline(page).getByText(text)).toHaveCount(2);
	expect(sentIds).toHaveLength(3);
	expect(sentIds[2]).toMatch(/^cmsg_/);
	expect(sentIds[2]).not.toBe(sentIds[0]);
});

test("the @ menu opens again for a mention typed after Escape closed it", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "关掉菜单以后");
	await page.goto(`/d/${delivery.id}`);
	await expect(timeline(page).getByText("Claude 加入了交付")).toBeVisible();
	const menu = page.getByRole("listbox", { name: "提及成员" });

	await composer(page).pressSequentially("@cl");
	await expect(menu).toBeVisible();
	await composer(page).press("Escape");
	await expect(menu).toBeHidden();
	await composer(page).pressSequentially("a");
	await expect(composer(page)).toHaveValue("@cla");
	await expect(menu).toBeHidden();

	await composer(page).fill("");
	await composer(page).pressSequentially("@");
	await expect(menu.getByRole("option")).toHaveText([/Claude@claude/]);

	await composer(page).fill("");
	await composer(page).pressSequentially("问 @cl");
	await composer(page).press("Escape");
	await expect(menu).toBeHidden();
	for (const _ of "@cl") await composer(page).press("Shift+ArrowLeft");
	await composer(page).pressSequentially("@");
	await expect(composer(page)).toHaveValue("问 @");
	await expect(menu.getByRole("option")).toHaveText([/Claude@claude/]);
});

test("a message shows the line breaks it was typed with", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "两行的消息");
	await page.goto(`/d/${delivery.id}`);
	await expect(timeline(page).getByText("Claude 加入了交付")).toBeVisible();

	await composer(page).pressSequentially("第一行");
	await composer(page).press("Shift+Enter");
	await composer(page).pressSequentially("第二行");
	await composer(page).press("Enter");

	const paragraph = timeline(page).getByRole("article").locator("p");
	await expect(paragraph).toContainText("第二行");
	const lines = z.number().parse(
		await page.evaluate(`(() => {
			const range = document.createRange();
			range.selectNodeContents(document.querySelector('[role="log"] article p'));
			const tops = [...range.getClientRects()].map((rect) => Math.round(rect.top));
			return new Set(tops).size;
		})()`),
	);
	expect(lines).toBe(2);
});
