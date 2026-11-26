import { expect, test } from "@playwright/test";
import {
	addAgent,
	clickStop,
	createRoomWithAgent,
	expandRunGroup,
	runCard,
	runGroup,
	send,
	timeline,
} from "./room.ts";

test("one message groups every agent it mentions, and a finished group collapses", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "一次指派一组");
	await addAgent(request, delivery.id, {
		handle: "reviewer",
		displayName: "Reviewer",
	});
	await addAgent(request, delivery.id, {
		handle: "scribe",
		displayName: "Scribe",
	});
	await page.goto(`/d/${delivery.id}`);
	await expect(timeline(page).getByText("Scribe 加入了交付")).toBeVisible();

	await send(page, "@claude @reviewer @scribe 各自看一下工作目录");

	const group = runGroup(page);
	await expect(group).toHaveCount(1);
	await expect(group).toHaveAttribute("data-expanded", "true");
	const claude = runCard(page, "Claude");
	const reviewer = runCard(page, "Reviewer");
	const scribe = runCard(page, "Scribe");
	await expect(claude).toBeVisible();
	await expect(reviewer).toBeVisible();
	await expect(scribe).toBeVisible();
	await expect(timeline(page).locator(".mention-agent")).toHaveText([
		"@claude",
		"@reviewer",
		"@scribe",
	]);

	await clickStop(scribe.getByRole("button", { name: "停止" }));
	await expect(scribe).toHaveAttribute("data-state", "cancelled");
	await expect(scribe.locator("article")).toHaveCount(0);
	await expect(group).toHaveAttribute("data-expanded", "true");

	await expect(group).toHaveAttribute("data-expanded", "false", {
		timeout: 15_000,
	});
	await expect(group).toContainText("3 个 Agent · 2 完成 · 1 已停止");
	await expect(claude).toHaveCount(0);
	const replies = timeline(page).locator('article[data-author="agent"]');
	await expect(replies).toHaveCount(2);
	await expect(replies.first()).toContainText("共 13 个字节");
	await expect(replies.last()).toContainText("共 13 个字节");

	await expandRunGroup(group);
	await expect(claude.locator("article")).toHaveCount(0);
	await expect(reviewer.locator("article")).toHaveCount(0);
	await expect(scribe.locator("article")).toHaveCount(0);
	await expect(replies).toHaveCount(2);

	const steps = claude.getByRole("button", { name: /^Claude 完成/ });
	await expect(steps).toHaveAttribute("aria-expanded", "false");
	await expect(claude.locator(".step")).toHaveCount(0);
	await expect(replies.first()).toBeVisible();
	await steps.click();
	await expect(claude.locator('.step[data-kind="tool"]').first()).toBeVisible();
	await expect(replies.first()).toBeVisible();
	await steps.click();
	await expect(claude.locator(".step")).toHaveCount(0);
	await expect(replies.first()).toBeVisible();
});
