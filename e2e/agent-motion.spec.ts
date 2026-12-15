import { expect, test } from "@playwright/test";
import { createRoomWithAgent, runCard, runGroup, send } from "./room.ts";

test("中文名称可改提及名，减少动态时保留运行文字", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "校对文稿");
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await page.goto(`/d/${delivery.id}`);
	await page
		.locator(".room-header")
		.getByRole("button", { name: "添加 Agent" })
		.click();
	const dialog = page.getByRole("dialog", { name: "添加 Agent" });
	const name = dialog.getByLabel("名称");
	const handle = dialog.getByLabel("提及名");
	await name.fill("校对");
	await expect(handle).toHaveValue("agent");
	await handle.fill("editor");
	await name.fill("审稿");
	await expect(handle).toHaveValue("editor");
	await handle.clear();
	await expect(
		dialog.getByRole("button", { name: "添加 Agent" }),
	).toBeDisabled();
	await expect(handle).toHaveAccessibleDescription("请填写提及名。");
	const hint = dialog.locator(".field-error");
	await expect(hint).toHaveText("请填写提及名。");
	expect((await hint.boundingBox())?.x).toBe((await handle.boundingBox())?.x);
	await expect(dialog).not.toContainText("请检查提及名");
	await page.keyboard.press("Escape");

	await send(page, "@claude 做一件要花点时间的事");
	const run = runCard(page);
	await expect(run).toHaveAttribute("data-state", "running");
	const motion = runGroup(page).locator(".spinner, .pulse");
	await expect(motion).toHaveCount(1);
	await expect(motion).toHaveCSS("animation-name", "spin");
	await page.emulateMedia({ reducedMotion: "reduce" });
	await expect(motion).toHaveCSS("animation-name", "none");
	await expect(run).toContainText("正在工作");
	await run.getByRole("button", { name: "停止" }).click();
});
