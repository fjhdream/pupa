import { existsSync, rmSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { e2e } from "./contract.ts";
import { createRoomWithAgent, runGroup, send, timeline } from "./room.ts";

function proposal(page: Page) {
	return page.getByRole("region", { name: "验收标准" });
}

test("an agreed check runs after the turn, and a red one buys one repair", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "导出的验收");
	await page.goto(`/d/${delivery.id}`);

	await send(page, `@claude ${e2e.checkRunTrigger}`);
	await expect(runGroup(page).first()).toHaveAttribute(
		"data-state",
		"succeeded",
	);
	const card = proposal(page);
	await card
		.getByRole("button", {
			name: `采用验收标准：${e2e.checkRunTitle}`,
			exact: true,
		})
		.click();
	await expect(card.getByText("已采用")).toBeVisible();

	// The next turn makes the room run the command. It fails, which buys one
	// repair run, and the repair writes the missing file, so the same command
	// passes and the row turns green without anyone deciding again.
	await send(page, `@claude ${e2e.checkBuildTrigger}`);
	await expect(timeline(page).getByText(e2e.checkRepairReply)).toBeVisible({
		timeout: 30_000,
	});
	await expect(card.getByText(/上次运行通过/)).toBeVisible();
	await expect(card.getByText("已采用")).toBeVisible();

	// One repair, not a loop: the room ran the agent twice after the check.
	await expect(timeline(page).getByText(e2e.checkRepairReply)).toHaveCount(1);
	await page.reload();
	await expect(proposal(page).getByText(/上次运行通过/)).toBeVisible();
});

test("a check agreed on an older page does not run until it is allowed", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "旧页面采用的验收");
	await page.goto(`/d/${delivery.id}`);

	await send(page, `@claude ${e2e.checkRunTrigger}`);
	const card = proposal(page);
	await expect(card.getByText(e2e.checkRunTitle)).toBeVisible();

	// What a page that predates check running sends: it agrees, and says
	// nothing about running a command on the server.
	const checkId = await card
		.getByRole("button", { name: /^采用验收标准/ })
		.getAttribute("data-check-id");
	expect(checkId).not.toBeNull();
	const agreed = await request.post(
		`/api/deliveries/${delivery.id}/checks/${checkId}`,
		{ data: { agreed: true } },
	);
	expect(agreed.status()).toBe(204);
	await expect(card.getByText("这条还不会自动运行。")).toBeVisible();

	// The turn finishes and runs nothing, because nobody authorized the
	// command yet.
	await send(page, `@claude ${e2e.checkBuildTrigger}`);
	await expect(timeline(page).getByText(e2e.checkRunReply)).toBeVisible();
	await expect(page.getByText(/上次运行/)).toHaveCount(0);

	await card
		.getByRole("button", {
			name: `允许在服务器上运行：${e2e.checkRunTitle}`,
			exact: true,
		})
		.click();
	await expect(card.getByText("这条还不会自动运行。")).toHaveCount(0);
	// Now the same turn runs the command: it fails, the repair run writes the
	// file, and the room shows the result it reached on its own.
	await send(page, `@claude ${e2e.checkBuildTrigger}`);
	await expect(timeline(page).getByText(e2e.checkRepairReply)).toBeVisible({
		timeout: 30_000,
	});
	await expect(card.getByText(/上次运行通过/)).toBeVisible();
});

test("a check reads the deliverable before publishing moves it", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "产物的验收");
	await page.goto(`/d/${delivery.id}`);

	await send(page, `@claude ${e2e.checkOutboxTrigger}`);
	const card = proposal(page);
	await card
		.getByRole("button", {
			name: `采用验收标准：${e2e.checkOutboxTitle}`,
			exact: true,
		})
		.click();
	await expect(card.getByText("已采用")).toBeVisible();

	// The agent writes the report into the outbox. Publishing moves it out of
	// the workspace, so the check has to read it first.
	await send(page, `@claude ${e2e.checkOutboxBuildTrigger}`);
	await expect(timeline(page).getByText(e2e.checkOutboxReply)).toBeVisible();
	await expect(card.getByText(/上次运行通过/)).toBeVisible();
});

test("a check that stays red stays red, and still buys one repair", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "修不好的验收");
	await page.goto(`/d/${delivery.id}`);

	await send(page, `@claude ${e2e.checkStuckTrigger}`);
	const card = proposal(page);
	await card
		.getByRole("button", {
			name: `采用验收标准：${e2e.checkStuckTitle}`,
			exact: true,
		})
		.click();
	await expect(card.getByText("已采用")).toBeVisible();

	await send(page, `@claude ${e2e.checkStuckBuildTrigger}`);
	await expect(card.getByText(/上次运行没通过/)).toBeVisible();
	await expect(card.getByText(/不影响交付/)).toBeVisible();

	// The turn and its one repair, and nothing after: a red check never loops.
	await expect(timeline(page).getByText(e2e.checkStuckReply)).toHaveCount(2);
	await page.waitForTimeout(2_000);
	await expect(timeline(page).getByText(e2e.checkStuckReply)).toHaveCount(2);
	// The repair is spent, so the row stops promising another one.
	await expect(card.getByText("不影响交付，这次没修好")).toBeVisible();
	await expect(card.getByText(/会再修一次/)).toHaveCount(0);

	// Red blocks nothing: the room still takes the next message.
	await expect(page.getByRole("textbox", { name: "消息" })).toBeEnabled();
});

test("a check taken back during the turn does not run", async ({
	page,
	request,
}) => {
	const delivery = await createRoomWithAgent(request, "中途反悔的验收");
	await page.goto(`/d/${delivery.id}`);

	rmSync(e2e.checkWithdrawMark, { force: true });
	await send(page, `@claude ${e2e.checkWithdrawTrigger}`);
	const card = proposal(page);
	const checkId = await card
		.getByRole("button", { name: /^采用验收标准/ })
		.getAttribute("data-check-id");
	await card
		.getByRole("button", {
			name: `采用验收标准：${e2e.checkWithdrawTitle}`,
			exact: true,
		})
		.click();
	await expect(card.getByText("已采用")).toBeVisible();

	// The turn is under way when the room changes its mind, so the snapshot
	// the run started from still says the check was agreed.
	await send(page, `@claude ${e2e.checkSlowTrigger}`);
	await expect(timeline(page).getByText(e2e.checkSlowNote)).toBeVisible();
	const dropped = await request.post(
		`/api/deliveries/${delivery.id}/checks/${checkId}`,
		{ data: { agreed: false } },
	);
	expect(dropped.status()).toBe(204);

	await expect(timeline(page).getByText(e2e.checkSlowReply)).toBeVisible({
		timeout: 30_000,
	});
	await expect(card.getByText("未采用")).toBeVisible();
	await expect(page.getByText(/上次运行/)).toHaveCount(0);
	// The command writes this file when it runs, so an empty place proves it
	// never ran, not merely that the room did not record it.
	expect(existsSync(e2e.checkWithdrawMark)).toBe(false);
});
