import { expect, test } from "@playwright/test";
import { e2e } from "./contract.ts";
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
	await expect(group).toContainText("3 个 Agent · 2 完成 · 8 步 · 1 已停止");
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

test("the asker's card names the run it read, and keeps that after reload", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "读进行中的运行");
	await addAgent(request, delivery.id, {
		handle: "reviewer",
		displayName: "Reviewer",
	});
	await page.goto(`/d/${delivery.id}`);
	await expect(timeline(page).getByText("Reviewer 加入了交付")).toBeVisible();

	await send(page, `@claude ${e2e.holdTrigger} 先看工作目录`);
	const claude = runCard(page, "Claude");
	await expect(claude).toHaveAttribute("data-state", "running");

	await send(page, `@reviewer ${e2e.holdTrigger} 接着看`);
	const reviewerGroup = runGroup(page).last();
	const reviewer = () => runCard(page, "Reviewer");
	await expandRunGroup(reviewerGroup);
	const watching = reviewer().getByRole("button", { name: "在看 @claude" });
	await expect(watching).toBeVisible();
	await watching.focus();
	await expect(
		reviewer().getByText("读取 @claude 进行中的步骤，不打断它"),
	).toBeVisible();

	await watching.press("Enter");
	await expect(claude).toBeFocused();
	await expect(claude).toBeInViewport();

	await page.reload();
	await expandRunGroup(runGroup(page).last());
	await expect(
		reviewer().getByRole("button", { name: "在看 @claude" }),
	).toBeVisible();

	await clickStop(
		runCard(page, "Claude").getByRole("button", { name: "停止" }),
	);
	const ended = "的这次运行已经结束，读到的是结束前记下的步骤。";
	await expandRunGroup(runGroup(page).last());
	await expect(reviewer()).toContainText(ended);
	await expect(
		reviewer().getByRole("button", { name: "在看 @claude" }),
	).toHaveCount(0);

	await page.reload();
	await expandRunGroup(runGroup(page).last());
	await expect(reviewer()).toContainText(ended);
});

test("collapsing a live group keeps each same-name agent's stop control available", async ({
	page,
	request,
}) => {
	const { id } = await createRoomWithAgent(request, "同名审阅");
	await addAgent(request, id, { handle: "reviewer", displayName: "Claude" });
	await page.goto(`/d/${id}`);
	await send(page, `@claude @reviewer ${e2e.holdTrigger}`);
	const group = runGroup(page);
	const toggle = group.getByRole("button", { name: /^2 个 Agent/ });
	await toggle.press("Enter");
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await expect(
		group.getByRole("button", { name: "停止 Claude @claude" }),
	).toBeVisible();
	await group
		.getByRole("button", { name: "停止 Claude @reviewer" })
		.press("Enter");
	await expect(group).toContainText("1 已停止");
	await expect(toggle).toBeFocused();
	await group
		.getByRole("button", { name: "停止 Claude @claude" })
		.press("Enter");
	await expect(group).toHaveAttribute("data-state", "cancelled");
	await expect(toggle).toBeFocused();
});
