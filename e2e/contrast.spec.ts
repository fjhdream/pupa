import { expect, type Page, test } from "@playwright/test";
import { z } from "zod";
import { e2e } from "./contract.ts";
import {
	composer,
	createDelivery,
	createRoomWithAgent,
	expandRunGroup,
	runCard,
	runGroup,
	send,
} from "./room.ts";

const unreadableText = `(() => {
	const parse = (value) => {
		const match = /^rgba?\\(([^)]+)\\)$/.exec(value);
		if (match === null) return null;
		const [r, g, b, a = 1] = match[1].split(/[\\s,/]+/).filter(Boolean).map(Number);
		return { r, g, b, a };
	};
	const over = (top, bottom) => ({
		r: top.r * top.a + bottom.r * (1 - top.a),
		g: top.g * top.a + bottom.g * (1 - top.a),
		b: top.b * top.a + bottom.b * (1 - top.a),
		a: 1,
	});
	const luminance = (colour) => {
		const [r, g, b] = [colour.r, colour.g, colour.b].map((channel) => {
			const share = channel / 255;
			return share <= 0.03928 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	const probe = document.createElement("span");
	document.body.append(probe);
	const textColours = ["--text", "--text-muted", "--text-faint"].map((token) => {
		probe.style.color = "var(" + token + ")";
		return getComputedStyle(probe).color;
	});
	probe.remove();
	const found = [];
	const seen = new Set();
	const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	for (let node = texts.nextNode(); node; node = texts.nextNode()) {
		const element = node.parentElement;
		if (node.textContent.trim() === "" || seen.has(element)) continue;
		seen.add(element);
		if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
		if (element.closest(":disabled, .sr-only") !== null) continue;
		const style = getComputedStyle(element);
		if (!textColours.includes(style.color)) continue;
		const text = parse(style.color);
		let opacity = 1;
		const layers = [];
		for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
			const ancestorStyle = getComputedStyle(ancestor);
			opacity *= Number(ancestorStyle.opacity);
			const background = parse(ancestorStyle.backgroundColor);
			if (background === null) {
				found.push(element.className + " has a background this check cannot read: " + ancestorStyle.backgroundColor);
				break;
			}
			if (background.a > 0) layers.push(background);
			if (background.a === 1) break;
		}
		if (text === null) {
			found.push(element.className + " has a colour this check cannot read: " + style.color);
			continue;
		}
		const behind = layers.reverse().reduce((under, layer) => over(layer, under), { r: 255, g: 255, b: 255, a: 1 });
		const shown = over({ ...text, a: text.a * opacity }, behind);
		const [lighter, darker] = [luminance(shown), luminance(behind)].sort((a, b) => b - a);
		const ratio = (lighter + 0.05) / (darker + 0.05);
		const size = Number.parseFloat(style.fontSize);
		const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
		if (ratio < (large ? 3 : 4.5)) {
			found.push(JSON.stringify(node.textContent.trim().slice(0, 16)) + " in ." + element.className + " is " + ratio.toFixed(2) + " to 1");
		}
	}
	return found;
})()`;

const expectReadable = async (page: Page, moment: string) => {
	for (const colorScheme of ["light", "dark"] as const) {
		await page.emulateMedia({ colorScheme });
		expect(
			z.array(z.string()).parse(await page.evaluate(unreadableText)),
			`${moment}, ${colorScheme} theme`,
		).toEqual([]);
	}
	await page.emulateMedia({ colorScheme: "light" });
};

test("text in the three text colours is readable in both themes, at rest and on hovered and selected rows", async ({
	page,
	request,
}) => {
	await createDelivery(request, "另一个交付");
	const delivery = await createRoomWithAgent(request, "看得清的房间");
	await page.goto(`/d/${delivery.id}`);

	await send(page, `@claude ${e2e.failTrigger} 跑一下构建`);
	const groups = runGroup(page);
	await expect(groups.nth(0)).toHaveAttribute("data-state", "failed");
	await expandRunGroup(groups.nth(0));
	await send(page, "@claude 写个文件\n第二行有 ~~删掉的字~~ 和 `代码`");
	await send(page, "@claude 排在后面的任务");
	await expect(runCard(page).nth(1)).toHaveAttribute("data-state", "running");
	await expect(runCard(page).nth(2)).toHaveAttribute("data-state", "queued");
	await expectReadable(page, "a failed, a running and a queued run");

	await groups.nth(2).getByRole("button", { name: "停止" }).click();
	await expect(groups.nth(2)).toHaveAttribute("data-state", "cancelled");
	await expect(groups.nth(1)).toHaveAttribute("data-state", "succeeded", {
		timeout: 15_000,
	});
	await expandRunGroup(groups.nth(1));
	await expandRunGroup(groups.nth(2));
	await runCard(page)
		.nth(1)
		.getByRole("button", { name: /^Claude 完成/ })
		.click();
	await page.getByRole("link", { name: /另一个交付/ }).hover();
	await expectReadable(
		page,
		"a finished run with its steps, a stopped run, a hovered delivery",
	);

	await composer(page).pressSequentially("@");
	await expect(page.getByRole("listbox", { name: "提及成员" })).toBeVisible();
	await expectReadable(page, "the @ menu");
	await composer(page).fill("");

	await page
		.getByRole("complementary")
		.getByRole("button", { name: "新建交付" })
		.click();
	const newDelivery = page.getByRole("dialog", { name: "新建交付" });
	await newDelivery.getByLabel("标题").fill("检查新建交付对比度");
	await newDelivery
		.getByLabel("交付说明")
		.fill("只需要标题和说明，无需工作目录。");
	await expect(
		newDelivery.getByText(
			"检查新建交付对比度。只需要标题和说明，无需工作目录。",
		),
	).toBeVisible();
	await expectReadable(page, "the new delivery dialog");
	await page.keyboard.press("Escape");

	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const addAgent = page.getByRole("dialog", { name: "添加 Agent" });
	await addAgent.getByRole("button", { name: "添加 Agent" }).click();
	await expect(addAgent).toContainText("已经被这个交付的成员占用了");
	await expectReadable(page, "the add agent dialog with a taken handle");
	await addAgent.getByText("高级设置").click();
	await expectReadable(page, "agent settings");
});
