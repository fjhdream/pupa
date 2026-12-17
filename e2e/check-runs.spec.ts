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

	// The next turn makes the room run the command. It fails, which is red in
	// the room and blocks nothing, and it buys exactly one repair run.
	await send(page, `@claude ${e2e.checkBuildTrigger}`);
	await expect(card.getByText(/上次运行没通过/)).toBeVisible();
	await expect(card.getByText(/不影响交付/)).toBeVisible();

	// The repair run writes the missing file, so the same command passes and
	// the row turns green without anyone deciding again.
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
